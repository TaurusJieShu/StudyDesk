import crypto from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

export interface McpContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpLogEntry {
  at: string;
  direction: 'c2s' | 's2c';
  message: unknown;
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function summarizeMessage(message: unknown): unknown {
  if (!message || typeof message !== 'object') return message;
  const record = message as { result?: { content?: unknown }; [key: string]: unknown };
  const content = record.result?.content;
  if (!Array.isArray(content)) return message;
  return {
    ...record,
    result: {
      ...record.result,
      content: content.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const block = item as {
          type?: unknown;
          data?: unknown;
          mimeType?: unknown;
          text?: unknown;
        };
        if (block.type === 'image' && typeof block.data === 'string') {
          const buffer = Buffer.from(block.data, 'base64');
          return {
            type: 'image',
            mimeType: block.mimeType,
            base64Chars: block.data.length,
            bytes: buffer.length,
            sha256: sha256Hex(buffer),
            firstBytesHex: buffer.subarray(0, 4).toString('hex')
          };
        }
        return item;
      })
    }
  };
}

export class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly rawResponses = new Map<number, unknown>();
  private readonly log: McpLogEntry[] = [];
  private nextId = 1;
  private stderr = '';
  private exited: Error | null = null;

  constructor(scriptPath: string, env: Record<string, string>) {
    this.child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    this.child.on('exit', (code) => {
      this.exited = new Error(`MCP server exited early (code=${code}): ${this.stderr.slice(-500)}`);
      for (const pending of this.pending.values()) pending.reject(this.exited);
      this.pending.clear();
    });
    const lines = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message: unknown;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }
      const record = message as { id?: unknown };
      this.log.push({
        at: new Date().toISOString(),
        direction: 's2c',
        message: summarizeMessage(message)
      });
      if (typeof record.id === 'number') {
        this.rawResponses.set(record.id, message);
        const waiter = this.pending.get(record.id);
        if (waiter) {
          this.pending.delete(record.id);
          waiter.resolve(message);
        }
      }
    });
  }

  async rawRequest(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.exited) throw this.exited;
    const id = this.nextId;
    this.nextId += 1;
    const request = { jsonrpc: '2.0', id, method, params };
    this.log.push({ at: new Date().toISOString(), direction: 'c2s', message: request });
    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.child.stdin.write(`${JSON.stringify(request)}\n`);
    });
    const record = response as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (record.error) {
      throw new Error(`MCP error ${record.error.code}: ${record.error.message}`);
    }
    return response;
  }

  async requestResult<T = unknown>(method: string, params: unknown): Promise<T> {
    const response = (await this.rawRequest(method, params)) as { result: T };
    return response.result;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    return this.requestResult<McpToolResult>('tools/call', { name, arguments: args });
  }

  getRawResponse(id: number): unknown {
    return this.rawResponses.get(id) ?? null;
  }

  getLastResponseId(): number {
    return this.nextId - 1;
  }

  getLog(): McpLogEntry[] {
    return this.log;
  }

  getStderr(): string {
    return this.stderr;
  }

  close(): void {
    try {
      this.child.stdin.end();
      this.child.kill();
    } catch {
      // ignore
    }
  }
}

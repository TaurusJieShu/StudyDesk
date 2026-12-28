import type http from 'node:http';
import type { PluginKernelContext, VaultMcpPlugin } from '../../core/contracts';
import { NotesVault } from '../../entities/notes/notesVault';
import { canonicalizeLessonUrl } from '../../shared/url';

function packKey(day: string, course: string, courseUrl: string): string {
  const canonicalUrl = courseUrl.trim() ? canonicalizeLessonUrl(courseUrl) : courseUrl;
  return `${day}\u0000${course}\u0000${canonicalUrl}`;
}

function sendJson(res: http.ServerResponse, status: number, body: object): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

/**
 * Frozen plugin entrypoint for `vault-mcp`.
 *
 * Owns the read-side bridge between the private material store, the finished
 * Obsidian vault and the MCP surface:
 *   - `getPackSummaryCount()`: number of VPM-compatible packs (distinct
 *     `(day, course, courseUrl)` groups — the same grouping `buildPacks` uses),
 *     now including packs materialized by distill tasks (local video / web
 *     distill / manual sessions).
 *   - `GET /api/vault/summary`: lightweight local summary for the UI.
 *
 * The VPM contract routes (`/api/vpm/*`, `/api/notes/*`) and pack internals
 * stay in `src/entities/vpm` + `src/entities/notes`; this plugin never writes
 * material into the vault.
 */
export function createVaultMcpPlugin(): VaultMcpPlugin {
  let ctx: PluginKernelContext | null = null;

  const countPacks = (): number => {
    if (!ctx) return 0;
    try {
      const keys = new Set<string>();
      for (const card of ctx.store.listAllWithMeta()) {
        keys.add(packKey(card.day, card.course, card.courseUrl));
      }
      return keys.size;
    } catch {
      return 0;
    }
  };

  const countNotes = (): number => {
    if (!ctx) return 0;
    try {
      return new NotesVault(ctx.vaultRoot).listNotes().length;
    } catch {
      return 0;
    }
  };

  const summary = (): {
    ok: true;
    packs: number;
    notes: number;
    pendingTasks: number;
    readyTasks: number;
    vaultRoot: string;
  } => {
    const tasks = ctx ? ctx.tasks.listTasks() : [];
    return {
      ok: true,
      packs: countPacks(),
      notes: countNotes(),
      pendingTasks: tasks.filter((task) => task.status === 'queued' || task.status === 'preparing')
        .length,
      readyTasks: tasks.filter((task) => task.status === 'ready_for_agent').length,
      vaultRoot: ctx?.vaultRoot ?? ''
    };
  };

  return {
    manifest: {
      id: 'vault-mcp',
      name: 'Vault 成品笔记与 VPM MCP 桥接',
      version: '0.4.0',
      description: '暴露 VPM 契约兼容 pack provider、待蒸馏任务检索与 Obsidian Vault 成品笔记写回',
      optional: false,
      capabilities: ['vpm-packs', 'vault-notes', 'review-bundle', 'mcp-tools']
    },
    getPackSummaryCount: countPacks,
    init(kernelCtx) {
      ctx = kernelCtx;
      kernelCtx.routes.registerRoute('vault-mcp', (req, res, url) => {
        if (req.method === 'GET' && url.pathname === '/api/vault/summary') {
          sendJson(res, 200, summary());
          return true;
        }
        return false;
      });
      kernelCtx.log('plugin-init', {
        id: 'vault-mcp',
        packs: countPacks(),
        notes: countNotes()
      });
    },
    dispose() {
      ctx = null;
    }
  };
}

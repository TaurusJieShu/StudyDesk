import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import {
  launchApp,
  readStoredCards,
  REPO_ROOT,
  snapshot,
  storeFile,
  vaultLedgerLeftovers,
  waitForSnapshot
} from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
const FIXTURE_VIDEO = path.join(REPO_ROOT, 'tests', 'fixtures', 'course-fixture.mp4');
const LOG_PREFIX = '[live-agent-distill]';
const SUBJECT = '数据结构';
const COURSE = '数据结构（第 3 版）';
const LESSON = '12.2 二叉树的中序遍历';
const VIDEO_TITLE = '本地视频真实拆分验证';
const PDF_TITLE = '中序遍历讲义';
const ASSET_PATH = '中序遍历示例/树形结构.png';
const ASSET_REL = `notes/${SUBJECT}/${COURSE}/assets/${ASSET_PATH}`;
const ASSET_LINK = `assets/${ASSET_PATH}`;
const NOTE_REL = `notes/${SUBJECT}/${COURSE}/${LESSON}.md`;
const ASR_TIMEOUT_MS = 58_000;

const logs: string[] = [];
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;
let videoPath: string;
let pdfPath: string;
let exportZipPath: string;
let knowledgePng: Buffer;

function log(message: string): void {
  const line = `${LOG_PREFIX} ${message}`;
  logs.push(line);
  console.log(line);
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function toolData(result: McpToolResult): Record<string, unknown> {
  if (result.isError) {
    const message =
      result.content.find((item) => item.type === 'text')?.text ?? JSON.stringify(result);
    throw new Error(`MCP tool returned isError: ${message}`);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result has no text content');
  return JSON.parse(text) as Record<string, unknown>;
}

function toolErrorText(result: McpToolResult): string {
  return result.content.find((item) => item.type === 'text')?.text ?? '';
}

function findSignatureBackwards(buffer: Buffer, signature: number): number {
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === signature) return index;
  }
  return -1;
}

function listZipEntries(zip: Buffer): string[] {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let index = 0; index < total; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory');
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

function readZipEntry(zip: Buffer, wanted: string): Buffer {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === wanted) {
      const size = zip.readUInt32LE(offset + 24);
      const localOffset = zip.readUInt32LE(offset + 42);
      const localNameLength = zip.readUInt16LE(localOffset + 26);
      const localExtraLength = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      return zip.subarray(dataStart, dataStart + size);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`ZIP entry not found: ${wanted}`);
}

function listVaultFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else files.push(next);
    }
  };
  walk(root, '');
  return files.sort();
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function createTenSecondClip(
  source: string,
  target: string
): { duration: number; hasAudio: boolean; bytes: number } {
  const cut = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      source,
      '-t',
      '10',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      target
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (cut.error || cut.status !== 0) {
    throw new Error(
      `ffmpeg 截取 10s 片段失败: ${cut.error?.message ?? String(cut.stderr).slice(0, 300)}`
    );
  }
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', target],
    { encoding: 'utf8', timeout: 15_000 }
  );
  if (probe.error || probe.status !== 0) {
    throw new Error(
      `ffprobe 探测失败: ${probe.error?.message ?? String(probe.stderr).slice(0, 300)}`
    );
  }
  const parsed = JSON.parse(probe.stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string }>;
  };
  return {
    duration: Number(parsed.format?.duration ?? 0),
    hasAudio: (parsed.streams ?? []).some((stream) => stream.codec_type === 'audio'),
    bytes: fs.statSync(target).size
  };
}

function createTwoPagePdf(targetPath: string): void {
  const script = [
    'import sys',
    'import fitz',
    'out_path = sys.argv[1]',
    'doc = fitz.open()',
    'page1 = doc.new_page(width=595, height=842)',
    'page1.draw_rect(fitz.Rect(0, 0, 595, 96), color=(0.12, 0.44, 0.36), fill=(0.12, 0.44, 0.36))',
    'page1.insert_textbox(fitz.Rect(48, 24, 547, 78), "数据结构 · 第 12 章", fontsize=24, fontname="china-s", color=(1, 1, 1))',
    'page1.insert_textbox(fitz.Rect(72, 150, 523, 420), "二叉树的中序遍历\\nBinary Tree Traversal in order\\n\\n左子树 → 根节点 → 右子树\\n先访问左子树，再访问根，最后访问右子树。", fontsize=20, fontname="china-s", lineheight=1.4)',
    'page2 = doc.new_page(width=595, height=842)',
    'page2.insert_textbox(fitz.Rect(72, 100, 523, 420), "第 2 页 · 递归与栈\\nRecursion and Stack\\n\\ninorder(root) = inorder(left) + root + inorder(right)", fontsize=20, fontname="china-s", lineheight=1.4)',
    'doc.save(out_path)',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, targetPath], {
    encoding: 'utf8',
    timeout: 20_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `python3 + fitz 生成 PDF 失败: ${result.error?.message ?? String(result.stderr).slice(0, 300)}`
    );
  }
  expect(fs.statSync(targetPath).size).toBeGreaterThan(1_000);
}

function createKnowledgePng(): Buffer {
  const png = new PNG({ width: 480, height: 260 });
  const fill = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgba: [number, number, number, number]
  ): void => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        if (x < 0 || y < 0 || x >= png.width || y >= png.height) continue;
        const offset = (png.width * y + x) * 4;
        png.data[offset] = rgba[0];
        png.data[offset + 1] = rgba[1];
        png.data[offset + 2] = rgba[2];
        png.data[offset + 3] = rgba[3];
      }
    }
  };
  fill(0, 0, png.width, png.height, [250, 246, 239, 255]);
  fill(212, 24, 268, 64, [31, 111, 92, 255]);
  fill(112, 104, 168, 144, [232, 180, 92, 255]);
  fill(312, 104, 368, 144, [232, 180, 92, 255]);
  fill(62, 184, 118, 224, [168, 59, 14, 255]);
  fill(162, 184, 218, 224, [168, 59, 14, 255]);
  fill(262, 184, 318, 224, [168, 59, 14, 255]);
  fill(362, 184, 418, 224, [168, 59, 14, 255]);
  return PNG.sync.write(png);
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-live-agent-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  videoPath = path.join(tmpRoot, 'media', 'course-clip-10s.mp4');
  pdfPath = path.join(tmpRoot, 'pdfs', 'inorder-handout.pdf');
  exportZipPath = path.join(tmpRoot, 'review-saved', 'live-review-bundle.zip');
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  const clip = createTenSecondClip(FIXTURE_VIDEO, videoPath);
  expect(clip.duration).toBeGreaterThan(9.5);
  expect(clip.duration).toBeLessThan(10.6);
  expect(clip.hasAudio).toBe(true);
  createTwoPagePdf(pdfPath);
  knowledgePng = createKnowledgePng();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('真实外部 stdio MCP Agent ↔ 真实 StudyDesk v0.4 全四刀蒸馏写回闭环', () => {
  test('本地视频真实 whisper-cli ASR + PDF 摘录入池 → MCP 46 核心工具全流程 → Vault 成品笔记写回', async () => {
    logs.length = 0;
    const pageErrors: string[] = [];
    const { app, page } = await launchApp({ vaultDir, userDataDir });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let mcp: McpStdioClient | null = null;
    try {
      const ready = await waitForSnapshot(app, (snap) => snap.diagnostics.receiver !== null, {
        timeoutMs: 20_000,
        label: 'StudyDesk receiver ready'
      });
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      expect(ready.state.audio.transcriber).toBe('whisper-cli');
      expect(ready.state.audio.transcriberDetail).toContain('ggml');
      expect(ready.state.notes).toEqual([]);
      expect(listVaultFiles(vaultDir)).toEqual([]);
      // 只用于“不泄露”负向断言：绝不打日志，也绝不传给 MCP 进程。
      const config = JSON.parse(fs.readFileSync(path.join(userDataDir, 'config.json'), 'utf8')) as {
        receiverToken?: string;
      };
      const receiverToken = typeof config.receiverToken === 'string' ? config.receiverToken : '';
      expect(receiverToken.length).toBeGreaterThan(16);
      log(
        `StudyDesk 真机启动: receiver=${receiver.url} transcriber=${ready.state.audio.transcriber} (${ready.state.audio.transcriberDetail}) vault=${vaultDir}`
      );

      // 1) 本地视频真实拆分 + 真实 whisper-cli ASR（硬等待 ≤ 58s）
      const submitted = (await page.evaluate((input) => window.studydesk.submitLocalVideo(input), {
        filePath: videoPath,
        title: VIDEO_TITLE,
        subject: SUBJECT,
        runAsr: true,
        intervalSeconds: 4
      })) as {
        ok: boolean;
        task?: { id: string; kind: string; status: string; title: string };
        error?: string;
      };
      expect(submitted.ok).toBe(true);
      const localTaskId = submitted.task?.id ?? '';
      expect(submitted.task).toMatchObject({
        kind: 'local_video',
        status: 'preparing',
        title: VIDEO_TITLE
      });
      log(`submitLocalVideo 已登记: taskId=${localTaskId} intervalSeconds=4 runAsr=true`);
      const asrStartedAt = Date.now();
      const withVideoReady = await waitForSnapshot(
        app,
        (snap) => {
          const task = snap.state.tasks.find((item) => item.id === localTaskId);
          return Boolean(task) && (task?.status === 'ready_for_agent' || task?.status === 'failed');
        },
        { timeoutMs: ASR_TIMEOUT_MS, intervalMs: 250, label: 'local video split + whisper-cli ASR' }
      );
      const localTask = withVideoReady.state.tasks.find((item) => item.id === localTaskId);
      if (!localTask) throw new Error('local video task missing');
      if (localTask.status !== 'ready_for_agent') {
        throw new Error(`local video task did not reach ready_for_agent: ${localTask.error ?? ''}`);
      }
      const asrElapsedMs = Date.now() - asrStartedAt;
      expect(localTask.error).toBeNull();
      expect(localTask.packId).toMatch(/^[0-9a-f]{32}$/);
      expect(localTask.frameCount).toBeGreaterThanOrEqual(2);
      expect(localTask.segmentCount).toBeGreaterThan(0);
      expect(localTask.durationSeconds ?? 0).toBeGreaterThan(9.5);
      expect(localTask.durationSeconds ?? 0).toBeLessThan(10.6);
      expect(localTask.coverageNote).toContain('16kHz');
      expect(localTask.coverageNote).toMatch(/转写 \d+ 段/);
      const localPackId = String(localTask.packId);
      log(
        `本地视频真实拆分完成（含 whisper-cli）: ${asrElapsedMs}ms frames=${localTask.frameCount} segments=${localTask.segmentCount} duration=${localTask.durationSeconds}s packId=${localPackId}`
      );

      const videoCards = readStoredCards(userDataDir);
      expect(videoCards).toHaveLength(localTask.frameCount);
      for (const card of videoCards) expect(card.note).toContain('本地视频采样帧');
      const transcribedCard = videoCards.find((card) => card.transcript.length > 0);
      if (!transcribedCard) throw new Error('no whisper transcript found on local video cards');
      // v0.7 A08: transcriptSource is the canonical provider label
      // (`local-whisper` / `macos-speech` / `openai-api:<model>`); the detailed
      // engine string (whisper-cli · ggml-…) stays on audio.transcriberDetail.
      expect(transcribedCard.transcriptSource).toBe('local-whisper');
      expect(transcribedCard.transcript.length).toBe(localTask.segmentCount);
      for (const segment of transcribedCard.transcript) {
        expect(segment.text.trim().length).toBeGreaterThan(0);
      }
      const transcriptText = transcribedCard.transcript.map((segment) => segment.text).join('');
      expect(transcriptText).toMatch(/[\u4e00-\u9fff]/);
      if (!transcribedCard.audio) throw new Error('local video audio WAV missing');
      const wavAbs = storeFile(userDataDir, transcribedCard.audio);
      const wav = fs.readFileSync(wavAbs);
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(16_000);
      const wavSeconds = (wav.length - 44) / (16_000 * 2);
      expect(wavSeconds).toBeGreaterThan(9);
      expect(wavSeconds).toBeLessThan(10.6);
      log(
        `真实 16k 单声道 WAV: ${wav.length} B ≈ ${wavSeconds.toFixed(2)}s；whisper 来源=${transcribedCard.transcriptSource}；${transcribedCard.transcript.length} 段；节选=${JSON.stringify(transcriptText.slice(0, 36))}`
      );

      // 2) PDF 真实摘录入池
      const imported = (await page.evaluate(
        (input) =>
          window.studydesk.pdf.importDocument({
            filePath: input.filePath,
            subject: input.subject,
            title: input.title
          }),
        { filePath: pdfPath, subject: SUBJECT, title: PDF_TITLE }
      )) as {
        ok: boolean;
        document?: { id: string; pageCount: number; kind: string };
        error?: string;
      };
      expect(imported.ok).toBe(true);
      expect(imported.document).toMatchObject({ kind: 'pdf', pageCount: 2 });
      const docId = imported.document?.id ?? '';
      const rendered = (await page.evaluate(
        (id) => window.studydesk.pdf.renderPage(id, 1),
        docId
      )) as {
        ok: boolean;
        imageUrl: string;
        pageText: string;
        width: number;
        height: number;
        pageCount: number;
      };
      expect(rendered.ok).toBe(true);
      expect(rendered.imageUrl.startsWith('studydesk-asset://vault/')).toBe(true);
      expect(rendered.pageText).toContain('中序遍历');
      expect(rendered.pageCount).toBe(2);
      const excerpt = (await page.evaluate(
        (id) =>
          window.studydesk.pdf.saveExcerpt({
            docId: id,
            page: 1,
            bbox: { x: 0.12, y: 0.14, width: 0.76, height: 0.42 },
            note: '二叉树的遍历顺序：左子树 → 根节点 → 右子树',
            quoteText: '二叉树的中序遍历',
            tags: ['重点', '中序遍历']
          }),
        docId
      )) as {
        ok: boolean;
        excerpt?: { id: string; imageRelPath: string };
        error?: string;
      };
      expect(excerpt.ok).toBe(true);
      expect(excerpt.excerpt?.imageRelPath.startsWith(`assets/docs/${docId}/`)).toBe(true);
      const promoted = (await page.evaluate(
        (id) => window.studydesk.pdf.promoteToDistillTask(id),
        docId
      )) as { ok: boolean; taskId?: string; error?: string };
      expect(promoted.ok).toBe(true);
      const pdfTaskId = promoted.taskId ?? '';
      expect(pdfTaskId).toBeTruthy();
      const withBothTasks = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.length === 2 &&
          snap.state.tasks.some(
            (item) => item.id === pdfTaskId && item.status === 'ready_for_agent'
          ),
        { timeoutMs: 15_000, label: 'second ready_for_agent task from PDF' }
      );
      const pdfTask = withBothTasks.state.tasks.find((item) => item.id === pdfTaskId);
      if (!pdfTask) throw new Error('pdf task missing');
      expect(pdfTask).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: `${PDF_TITLE} · 文档摘录`
      });
      expect(pdfTask.packId).toMatch(/^[0-9a-f]{32}$/);
      expect(pdfTask.packId).not.toBe(localPackId);
      const pdfPackId = String(pdfTask.packId);
      expect(pdfTask.coverageNote).toContain('PDF/PPT 文档摘录');
      log(
        `PDF 真实摘录入池: docId=${docId} pages=${imported.document?.pageCount} renderPx=${rendered.width}x${rendered.height} excerpt=${excerpt.excerpt?.id} taskId=${pdfTaskId} packId=${pdfPackId}`
      );

      // 3) 真实外部 stdio MCP（只注入 STUDYDESK_USER_DATA，自动读 config.json，绝不传 token）
      mcp = new McpStdioClient(MCP_SCRIPT, { STUDYDESK_USER_DATA: userDataDir });
      const init = await mcp.requestResult<{
        serverInfo?: { name?: string; version?: string };
        instructions?: string;
      }>('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'w7-live-e2e-agent', version: '0.4.0' }
      });
      expect(init.serverInfo).toMatchObject({ name: 'studydesk-notes' });
      expect(String(init.instructions)).toContain('不提供');
      log(`stdio MCP initialize: ${JSON.stringify(init.serverInfo)}（仅注入 STUDYDESK_USER_DATA）`);

      const toolList = await mcp.requestResult<{ tools: Array<{ name: string }> }>(
        'tools/list',
        {}
      );
      const toolNames = toolList.tools.map((tool) => tool.name);
      expect(toolNames).toHaveLength(46);
      for (const required of [
        'list_distill_tasks',
        'mark_task_distilled',
        'list_packs',
        'get_manifest',
        'list_scenes',
        'get_transcript',
        'get_frame_at',
        'get_frame_region',
        'record_evidence',
        'report_issue',
        'export_review_bundle',
        'write_note_asset',
        'write_note',
        'list_notes'
      ]) {
        expect(toolNames).toContain(required);
      }
      log(`tools/list: ${toolNames.length} 个工具，含 list_distill_tasks / mark_task_distilled`);

      // 4) list_distill_tasks：同时列出 local_video 与 PDF manual_notes
      const tasksData = toolData(await mcp.callTool('list_distill_tasks', {}));
      const listedTasks = (tasksData.tasks as Array<Record<string, unknown>>) ?? [];
      expect(listedTasks).toHaveLength(2);
      const listedLocal = listedTasks.find((item) => item.id === localTaskId);
      const listedPdf = listedTasks.find((item) => item.id === pdfTaskId);
      expect(listedLocal).toMatchObject({
        kind: 'local_video',
        status: 'ready_for_agent',
        packId: localPackId
      });
      expect(listedPdf).toMatchObject({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        packId: pdfPackId
      });
      const filtered = toolData(
        await mcp.callTool('list_distill_tasks', { status: 'ready_for_agent', kind: 'local_video' })
      );
      expect((filtered.tasks as Array<Record<string, unknown>>).map((item) => item.id)).toEqual([
        localTaskId
      ]);
      log(
        `list_distill_tasks: 2 条 ready_for_agent（local_video + manual_notes）；按 kind 过滤生效`
      );

      // 5) list_packs → get_manifest → list_scenes → get_transcript 全量分页
      const packsData = toolData(await mcp.callTool('list_packs', {}));
      const packs = (packsData.packs as Array<Record<string, unknown>>) ?? [];
      expect(packs).toHaveLength(2);
      expect(packs.some((item) => item.pack === localPackId)).toBe(true);
      expect(packs.some((item) => item.pack === pdfPackId)).toBe(true);

      const manifest = toolData(await mcp.callTool('get_manifest', { pack: localPackId }));
      expect(manifest.pack).toBe(localPackId);
      const asr = asRecord(manifest.asr);
      expect(asr.source).toBe('local');
      expect(asr.ok).toBe(true);
      // v0.7 A08: manifest.asr.engine carries the canonical transcript source
      // label (`local-whisper`), never a masqueraded local/remote string.
      expect(asr.engine).toBe('local-whisper');
      expect(String(asr.source_note ?? '')).toContain('本机 whisper.cpp');
      const durationSeconds = asNumber(manifest.duration_s);
      expect(durationSeconds).toBeGreaterThan(9.5);
      expect(durationSeconds).toBeLessThan(10.6);
      const coverage = asRecord(manifest.coverage);
      const framesCoverage = asRecord(coverage.frames);
      const transcriptCoverage = asRecord(coverage.transcript);
      expect(framesCoverage).toMatchObject({ mode: 'sampled', continuous: false });
      expect(framesCoverage.count).toBe(localTask.frameCount);
      expect(transcriptCoverage.full).toBe(true);
      expect(transcriptCoverage.covered_ranges).toEqual([
        [0, Math.round(durationSeconds * 1000) / 1000]
      ]);
      expect(transcriptCoverage.missing_ranges).toEqual([]);
      expect((manifest.limitations as string[]).join('\n')).toContain('帧是采样');
      expect(manifest.counts).toMatchObject({
        scenes: localTask.frameCount,
        segments: localTask.segmentCount
      });
      log(
        `get_manifest(local): asr.source=${String(asr.source)} engine=${String(asr.engine)} duration=${durationSeconds}s frames=${String(framesCoverage.count)} full_transcript=${String(asr.full_transcript)} covered=${JSON.stringify(transcriptCoverage.covered_ranges)} missing=${JSON.stringify(transcriptCoverage.missing_ranges)}`
      );

      const pdfManifest = toolData(await mcp.callTool('get_manifest', { pack: pdfPackId }));
      const pdfAsr = asRecord(pdfManifest.asr);
      expect(pdfAsr).toMatchObject({ source: 'none', ok: false });
      expect(asRecord(pdfManifest.coverage).transcript).toMatchObject({
        covered_ranges: [],
        full: false
      });
      log(
        `get_manifest(pdf): asr.source=${String(pdfAsr.source)} ok=${String(pdfAsr.ok)}（如实披露无语音转录）`
      );

      const scenesData = toolData(await mcp.callTool('list_scenes', { pack: localPackId }));
      const scenes = (scenesData.scenes as Array<Record<string, unknown>>) ?? [];
      expect(scenes).toHaveLength(localTask.frameCount);
      for (const scene of scenes) {
        expect(scene.sampled).toBe(true);
        expect(String(scene.card_id).length).toBeGreaterThan(0);
        expect(asNumber(scene.sampled_at)).toBeGreaterThanOrEqual(0);
      }
      const sampledAt = scenes.map((scene) => asNumber(scene.sampled_at));
      log(`list_scenes: ${scenes.length} 张采样帧 sampled_at=${JSON.stringify(sampledAt)}`);

      const segments: Array<Record<string, unknown>> = [];
      const refs: Array<Record<string, unknown>> = [];
      let offset = 0;
      let pageCount = 0;
      let total = 0;
      let transcriptStatus = '';
      for (let guard = 0; guard < 100; guard += 1) {
        const page = toolData(
          await mcp.callTool('get_transcript', { pack: localPackId, offset, limit: 3 })
        );
        pageCount += 1;
        total = asNumber(page.total);
        transcriptStatus = String(page.transcript_status);
        const pageSegments = (page.segments as Array<Record<string, unknown>>) ?? [];
        const pageRefs = (page.segment_refs as Array<Record<string, unknown>>) ?? [];
        expect(pageSegments).toHaveLength(pageRefs.length);
        for (const segment of pageSegments) expect(segment.timing).toBe('chunk');
        segments.push(...pageSegments);
        refs.push(...pageRefs);
        if (page.next_offset === null) break;
        if (typeof page.next_offset !== 'number' || page.next_offset <= offset) {
          throw new Error(`get_transcript 分页未前进：${String(page.next_offset)}`);
        }
        offset = page.next_offset;
      }
      expect(segments).toHaveLength(total);
      expect(total).toBe(localTask.segmentCount);
      expect(refs.map((ref) => asNumber(ref.index, -1))).toEqual(
        Array.from({ length: total }, (_, index) => index)
      );
      expect(transcriptStatus).toBe('complete');
      log(
        `get_transcript: ${pageCount} 页（limit=3）→ next_offset=null，共 ${total} 段（${transcriptStatus}）`
      );

      // 6) get_frame_at：原生 image/jpeg 内容块 + sha256 一致性
      const firstSceneT = sampledAt[0] ?? 0;
      const frameResult = await mcp.callTool('get_frame_at', {
        pack: localPackId,
        t: firstSceneT,
        resolution: 'mid'
      });
      const frameMeta = toolData(frameResult);
      const frameImage = frameResult.content.find((item) => item.type === 'image');
      if (!frameImage?.data) throw new Error('get_frame_at 没有返回原生图片内容');
      expect(frameImage.mimeType).toBe('image/jpeg');
      const frameBuffer = Buffer.from(frameImage.data, 'base64');
      expect(frameBuffer.subarray(0, 2).toString('hex')).toBe('ffd8');
      expect(frameBuffer.subarray(-2).toString('hex')).toBe('ffd9');
      const frameArtifact = asRecord(frameMeta.artifact);
      expect(frameArtifact.kind).toBe('frame');
      expect(sha256Hex(frameBuffer)).toBe(String(frameArtifact.sha256));
      expect(asNumber(frameMeta.width)).toBeGreaterThan(0);
      expect(asNumber(frameMeta.sampled_t)).toBe(firstSceneT);
      const frameArtifactId = String(frameArtifact.id);
      log(
        `get_frame_at: t=${firstSceneT} → ${frameImage.mimeType} ${String(frameMeta.width)}×${String(frameMeta.height)} ${frameBuffer.length} B sha256=${String(frameArtifact.sha256).slice(0, 12)}…（原生图片块）`
      );

      // 7) get_frame_region：0–1 裁切返回真实 PNG
      const regionResult = await mcp.callTool('get_frame_region', {
        pack: localPackId,
        t: firstSceneT,
        x: 0.05,
        y: 0.1,
        width: 0.5,
        height: 0.5,
        max_width: 800
      });
      const regionMeta = toolData(regionResult);
      const regionImage = regionResult.content.find((item) => item.type === 'image');
      if (!regionImage?.data) throw new Error('get_frame_region 没有返回原生图片内容');
      expect(regionImage.mimeType).toBe('image/png');
      const regionBuffer = Buffer.from(regionImage.data, 'base64');
      expect(regionBuffer.subarray(0, 4).toString('hex')).toBe('89504e47');
      const regionArtifact = asRecord(regionMeta.artifact);
      expect(regionArtifact.kind).toBe('region');
      expect(sha256Hex(regionBuffer)).toBe(String(regionArtifact.sha256));
      const outputSize = asRecord(regionArtifact.output_size);
      expect(asNumber(outputSize.width)).toBeGreaterThan(0);
      expect(asNumber(outputSize.width)).toBeLessThanOrEqual(800);
      const regionArtifactId = String(regionArtifact.id);
      log(
        `get_frame_region: t=${firstSceneT} 0–1 裁切 → ${regionImage.mimeType} ${String(outputSize.width)}×${String(outputSize.height)} ${regionBuffer.length} B（真实 PNG）`
      );

      // 8) record_evidence（图片 + 转录引用）与重复回放去重
      const anchorSegmentIndex = Math.max(
        0,
        segments.findIndex(
          (segment) =>
            asNumber(segment.start) <= firstSceneT + 1e-6 &&
            firstSceneT < asNumber(segment.end) - 1e-6
        )
      );
      const anchorSegment = segments[anchorSegmentIndex] ?? segments[0];
      const anchorRef = refs[anchorSegmentIndex] ?? refs[0];
      if (!anchorSegment || !anchorRef) throw new Error('transcript anchor missing');
      const evidenceStart = Math.max(0, Math.min(firstSceneT, asNumber(anchorSegment.start)));
      let evidenceEnd = Math.min(
        durationSeconds,
        Math.max(firstSceneT, asNumber(anchorSegment.end))
      );
      if (evidenceEnd - evidenceStart < 0.5) {
        evidenceEnd = Math.min(durationSeconds, evidenceStart + 0.5);
      }
      const evidenceParams = {
        pack: localPackId,
        claim:
          '本地视频第一张采样帧与 whisper-cli 首段转录相互印证，可用于整理中序遍历的课堂笔记。',
        start: evidenceStart,
        end: evidenceEnd,
        assessment: 'visual_supported',
        artifact_ids: [frameArtifactId, regionArtifactId],
        transcript_indices: [asNumber(anchorRef.index)],
        reasoning:
          '已用 get_frame_at 和 get_frame_region 查看真实采样帧，并分页读完 get_transcript 后引用对应片段；保存只代表引用已校验，不代表语义认证。',
        idempotency_key: 'w7-live-e2e-evidence'
      };
      const evidence = toolData(await mcp.callTool('record_evidence', evidenceParams));
      expect(String(evidence.id)).toMatch(/^ev_[0-9a-f]{24}$/);
      expect(evidence).toMatchObject({ kind: 'evidence', status: 'active', duplicate: false });
      const evidenceData = asRecord(evidence.data);
      expect(evidenceData).toMatchObject({
        assessment: 'visual_supported',
        assessment_origin: 'agent_reported',
        references_verified: true
      });
      const replay = toolData(
        await mcp.callTool('record_evidence', {
          ...evidenceParams,
          idempotency_key: undefined
        })
      );
      expect(replay).toMatchObject({ id: evidence.id, duplicate: true });
      log(
        `record_evidence: id=${String(evidence.id)} range=[${evidenceStart.toFixed(2)}, ${evidenceEnd.toFixed(2)}] artifacts=2 transcript_index=${asNumber(anchorRef.index)}；重复回放去重成功`
      );

      // 9) report_issue：非法 gap 引用必须给出可操作报错；再写一条合法 missing_context issue
      const firstRef = refs[0];
      const lastRef = refs[refs.length - 1];
      const firstSegment = segments[0];
      const lastSegment = segments[segments.length - 1];
      if (!firstRef || !lastRef || !firstSegment || !lastSegment) {
        throw new Error('transcript refs missing');
      }
      let invalidGap: { start: number; end: number; index: number } | null = null;
      if (asNumber(lastSegment.start) > 0.2) {
        invalidGap = {
          start: 0,
          end: Math.min(0.2, durationSeconds),
          index: asNumber(lastRef.index)
        };
      } else if (asNumber(firstSegment.end) < durationSeconds - 0.2) {
        invalidGap = {
          start: Math.max(0, durationSeconds - 0.2),
          end: durationSeconds,
          index: asNumber(firstRef.index)
        };
      }
      if (!invalidGap) throw new Error('找不到可用于非法 gap 引用校验的不相交转录段');
      const badGap = await mcp.callTool('report_issue', {
        pack: localPackId,
        start: invalidGap.start,
        end: invalidGap.end,
        category: 'missing_context',
        summary: '非法缺口引用（应被拒绝）',
        details: '此引用片段与声明区间不相交，应被服务端拒绝。',
        transcript_indices: [invalidGap.index]
      });
      expect(badGap.isError).toBe(true);
      const badGapText = toolErrorText(badGap);
      expect(badGapText).toContain('若为记录未捕获缺口');
      expect(badGapText).toContain('details');
      log(`非法 gap 引用被拒绝并给出可操作报错: ${badGapText.replace(/\s+/g, ' ').slice(0, 140)}…`);

      const issueStart = Math.max(0, Math.min(asNumber(lastSegment.start), durationSeconds - 0.5));
      const issue = toolData(
        await mcp.callTool('report_issue', {
          pack: localPackId,
          start: issueStart,
          end: durationSeconds,
          category: 'missing_context',
          summary: '采样帧不连续：末段只有转录，没有对应画面采样',
          details: `本 pack 只有 ${scenes.length} 张采样帧（sampled_at=${sampledAt.join('、')}s），${issueStart.toFixed(2)}–${durationSeconds.toFixed(2)}s 没有新的采样画面；coverage.frames.mode=sampled。`,
          attempted:
            '已读 get_manifest 的 coverage/limitations，并分页读完 get_transcript（next_offset=null）。',
          unresolved_reason: '本地视频拆分按 intervalSeconds=4 抽帧，未采样画面不可恢复。',
          transcript_indices: [asNumber(lastRef.index)],
          idempotency_key: 'w7-live-e2e-issue-sampled-frames'
        })
      );
      expect(String(issue.id)).toMatch(/^iss_[0-9a-f]{24}$/);
      expect(issue).toMatchObject({ kind: 'issue', status: 'open', duplicate: false });
      const issues = toolData(
        await mcp.callTool('list_issues', {
          pack: localPackId,
          status: 'open',
          offset: 0,
          limit: 50
        })
      );
      expect(asNumber(issues.total)).toBeGreaterThanOrEqual(1);
      log(
        `report_issue（missing_context）: id=${String(issue.id)} status=${String(issue.status)}；list_issues open=${asNumber(issues.total)}`
      );

      // 10) export_review_bundle(save_path)：服务端直接落盘 ZIP，无需令牌
      const bundle = toolData(
        await mcp.callTool('export_review_bundle', {
          pack: localPackId,
          save_path: exportZipPath
        })
      );
      expect(bundle.missing).toEqual([]);
      const saved = asRecord(bundle.saved);
      expect(saved.path).toBe(exportZipPath);
      expect(fs.existsSync(exportZipPath)).toBe(true);
      const zipBuffer = fs.readFileSync(exportZipPath);
      expect(zipBuffer.subarray(0, 4).toString('hex')).toBe('504b0304');
      expect(zipBuffer.length).toBe(asNumber(saved.bytes));
      expect(sha256Hex(zipBuffer)).toBe(String(saved.sha256));
      const zipEntries = listZipEntries(zipBuffer);
      for (const required of [
        'index.html',
        'manifest.json',
        'transcript.json',
        'transcript.txt',
        'scenes.json',
        'evidence.json',
        'issues.json',
        'checksums.json',
        `images/${frameArtifactId}.jpg`,
        `images/${regionArtifactId}.png`
      ]) {
        expect(zipEntries).toContain(required);
      }
      expect(zipEntries.some((entry) => /\.(mp4|webm|mov|mkv)$/i.test(entry))).toBe(false);
      const bundleManifest = JSON.parse(
        readZipEntry(zipBuffer, 'manifest.json').toString('utf8')
      ) as { pack: string; missing: unknown[]; counts: Record<string, number> };
      expect(bundleManifest.pack).toBe(localPackId);
      expect(bundleManifest.missing).toEqual([]);
      expect(asNumber(bundleManifest.counts.evidence)).toBeGreaterThanOrEqual(1);
      expect(asNumber(bundleManifest.counts.images)).toBe(2);
      expect(readZipEntry(zipBuffer, 'transcript.txt').toString('utf8')).toContain('[#0]');
      expect(readZipEntry(zipBuffer, 'index.html').toString('utf8')).toContain(
        'StudyDesk review bundle'
      );
      const exportResponseText = JSON.stringify(mcp.getRawResponse(mcp.getLastResponseId()));
      expect(exportResponseText.includes(receiverToken)).toBe(false);
      log(
        `export_review_bundle(save_path): saved=${saved.path} bytes=${zipBuffer.length} sha256=${String(saved.sha256).slice(0, 12)}… entries=${zipEntries.length}（含 manifest/transcript/frames，不含原视频，响应文本不含 token）`
      );

      // 11) 写回一篇笔记及正文引用的图
      const asset = toolData(
        await mcp.callTool('write_note_asset', {
          subject: SUBJECT,
          course: COURSE,
          assetPath: ASSET_PATH,
          base64: knowledgePng.toString('base64')
        })
      );
      expect(asset).toMatchObject({
        ok: true,
        path: ASSET_REL,
        link: ASSET_LINK,
        bytes: knowledgePng.length
      });
      const assetAbs = path.join(vaultDir, ...ASSET_REL.split('/'));
      expect(fs.existsSync(assetAbs)).toBe(true);
      expect(fs.readFileSync(assetAbs).equals(knowledgePng)).toBe(true);
      const assetPng = PNG.sync.read(fs.readFileSync(assetAbs));
      expect({ width: assetPng.width, height: assetPng.height }).toEqual({
        width: 480,
        height: 260
      });
      log(`write_note_asset: ${ASSET_REL} (${knowledgePng.length} B, link=${ASSET_LINK})`);

      const body = [
        '# 二叉树的中序遍历',
        '',
        '从当前节点出发，先递归访问左子树，再访问当前节点，最后递归访问右子树。空子树可以直接返回。',
        '',
        '图中可以沿着访问顺序检查每个节点的左子树是否先于节点本身，右子树是否在节点之后。',
        '',
        `![中序遍历示例](${ASSET_LINK})`,
        '',
        '此笔记覆盖本地素材片段；画面来自间隔采样。'
      ].join('\n');
      const written = toolData(
        await mcp.callTool('write_note', {
          taskId: localTaskId,
          subject: SUBJECT,
          course: COURSE,
          lesson: LESSON,
          body,
          organizedBy: 'w7-live-e2e-agent',
          sourceMaterial: `${VIDEO_TITLE} · 本地片段与转写`
        })
      );
      expect(written).toMatchObject({ ok: true, path: NOTE_REL });
      const noteAbs = path.join(vaultDir, ...NOTE_REL.split('/'));
      const noteText = stripFrontmatter(fs.readFileSync(noteAbs, 'utf8'));
      expect(noteText).toContain(`![中序遍历示例](${ASSET_LINK})`);
      expect(path.resolve(path.dirname(noteAbs), ASSET_LINK)).toBe(assetAbs);
      log(`write_note: ${NOTE_REL}（相对链接 ${ASSET_LINK} → Vault 内真实文件）`);

      const listedNotes = toolData(await mcp.callTool('list_notes', {}));
      expect(listedNotes.notes).toHaveLength(1);
      const withNotes = await waitForSnapshot(app, (snap) => snap.state.notes.length === 1, {
        timeoutMs: 15_000,
        label: 'state.notes synced to one finished note'
      });
      expect(withNotes.state.notes[0]).toMatchObject({ relPath: NOTE_REL, kind: 'other' });

      const marked = toolData(
        await mcp.callTool('mark_task_distilled', {
          packId: localPackId,
          note: 'w7 真机联调：成品笔记已写回 Vault'
        })
      );
      expect(marked.ok).toBe(true);
      const markedTask = asRecord(marked.task);
      expect(markedTask).toMatchObject({
        id: localTaskId,
        status: 'distilled',
        progress: 100
      });
      expect(String(markedTask.progressLabel ?? '')).toContain('w7 真机联调');
      const afterDistill = await waitForSnapshot(
        app,
        (snap) => snap.state.tasks.find((task) => task.id === localTaskId)?.status === 'distilled',
        { timeoutMs: 10_000, label: 'local video task distilled in StudyDesk' }
      );
      expect(afterDistill.state.tasks.find((task) => task.id === pdfTaskId)?.status).toBe(
        'ready_for_agent'
      );
      log(
        `mark_task_distilled(packId): taskId=${localTaskId} → status=distilled progress=100；PDF 任务保持 ready_for_agent`
      );

      // 13) 终局：Vault 只有 1 篇成品笔记 + 1 张引用图；零卡片/音频/PDF 缓存/试卷导出
      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.notes).toHaveLength(1);
      const vaultFiles = listVaultFiles(vaultDir);
      expect(vaultFiles).toEqual([ASSET_REL, NOTE_REL].sort());
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(fs.readdirSync(vaultDir).sort()).toEqual(['notes']);
      expect(vaultFiles.some((file) => /\.(mp4|webm|mov|wav|mp3|pdf|pptx|zip)$/i.test(file))).toBe(
        false
      );
      expect(pageErrors).toEqual([]);
      expect(mcp.getStderr().includes(receiverToken)).toBe(false);
      expect(logs.join('\n').includes(receiverToken)).toBe(false);
      log(
        `最终校验: crashReports=${finalSnap.diagnostics.crashReports.length} vaultFiles=${JSON.stringify(vaultFiles)} tasks=${JSON.stringify(
          finalSnap.state.tasks.map((task) => ({
            id: task.id,
            kind: task.kind,
            status: task.status
          }))
        )}`
      );
    } finally {
      const activeMcp = mcp;
      mcp = null;
      if (activeMcp) activeMcp.close();
      await app.close().catch(() => undefined);
    }
  });
});

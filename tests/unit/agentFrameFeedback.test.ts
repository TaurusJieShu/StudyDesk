import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
import {
  TOOL_ANNOTATIONS,
  STUDYDESK_TOOL_NAMES,
  renderStudyDeskGuideMarkdown
} from '../../scripts/mcp-guide.mjs';
import { EXPECTED_MCP_TOOLS } from '../../scripts/mcp.mjs';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import { deleteTaskFrame, settleTaskFrameFeedback } from '../../src/entities/store/taskInspector';
import { seedDemoPack } from '../../src/entities/vpm/demoPack';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { startVpmDemoServer, type VpmDemoServerHandle } from '../../src/main/vpmDemoServer';
import { createReceiver } from '../../src/main/receiver';

const DAY = '2026-12-29';
const URL = 'https://www.bilibili.com/video/BV1agentfeedback';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const FRAME_FEEDBACK_HINT = '需在 StudyDesk「设置 → 本机有用帧样本库 → 收集有用帧样本」开启后重试';

function makePng(width: number, height: number, rgb: [number, number, number] = [20, 90, 160]) {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data.set([...rgb, 255], offset);
  }
  return PNG.sync.write(png);
}

const WIDE_PNG = makePng(1200, 750, [30, 110, 180]);
const SMALL_PNG = makePng(320, 180, [200, 60, 40]);

let root: string;
let store: StudyStore;
let tasks: TaskStore;
let feedback: FrameFeedbackStore;
let vpmStore: VpmStore;
let receiver: Awaited<ReturnType<typeof createReceiver>> | undefined;
let demoServer: VpmDemoServerHandle | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-agent-feedback-'));
  vi.stubEnv('STUDYDESK_USER_DATA', path.join(root, 'user'));
  vi.stubEnv('STUDYDESK_VAULT', path.join(root, 'vault'));
  vi.stubEnv('STUDYDESK_CONFIG_DIR', path.join(root, 'config'));
  vi.stubEnv('STUDYDESK_FRAME_FEEDBACK_DIR', path.join(root, 'frame-feedback'));
  feedback = new FrameFeedbackStore(path.join(root, 'user'));
  store = new StudyStore(path.join(root, 'store'));
  store.init();
  tasks = new TaskStore({
    dbPath: store.dbPath,
    onDistilled: (task) => settleTaskFrameFeedback(feedback, store, task)
  });
  tasks.init();
  vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
});

afterEach(async () => {
  if (demoServer) {
    await demoServer.close();
    demoServer = undefined;
  }
  if (receiver) {
    await receiver.close();
    receiver = undefined;
  }
  feedback.close();
  vpmStore.close();
  tasks.close();
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function createTask() {
  return tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    day: DAY,
    sourceUrl: URL,
    title: 'SYNTHETIC_TASK_TITLE',
    course: 'SYNTHETIC_COURSE',
    durationSeconds: 120
  });
}

function save(id: string, t: number, override: Partial<SaveCardInput> = {}) {
  return store.saveCard({
    id,
    day: DAY,
    created: `${DAY}T10:00:00Z`,
    source: 'webview',
    track: 'distill',
    course: 'SYNTHETIC_COURSE',
    courseUrl: URL,
    anchorSeconds: t,
    width: 1200,
    height: 750,
    note: 'SYNTHETIC_SECRET_NOTE_TEXT',
    transcript: [{ time: t, text: 'SYNTHETIC_SECRET_TRANSCRIPT_TEXT' }],
    png: WIDE_PNG,
    ...override
  });
}

function service(demoNotice?: string) {
  return new VpmService({
    store,
    vpmStore,
    frameFeedback: feedback,
    ...(demoNotice ? { demoNotice } : {}),
    imageProcessor: nodeImageProcessor,
    getTask: (id) => tasks.getTask(id),
    baseUrl: () => receiver?.url ?? 'http://127.0.0.1:1',
    exportRoot: path.join(root, 'artifacts')
  });
}

function sampleRows() {
  const dbPath = path.join(feedback.directory, 'feedback.sqlite');
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM samples ORDER BY timestamp_sec, rowid').all() as Array<
      Record<string, unknown>
    >;
  } finally {
    db.close();
  }
}

function writeFrameFeedbackConfig(enabled: boolean) {
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.yaml'),
    `frameFeedbackEnabled: ${enabled ? 'true' : 'false'}\n`,
    'utf8'
  );
}

async function toolNamesFor(tools: unknown): Promise<string[]> {
  const response = (await handleRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    tools as Parameters<typeof handleRequest>[1]
  )) as { result: { tools: Array<{ name: string }> } };
  return response.result.tools.map((tool) => tool.name);
}

async function callViaJsonRpc(
  tools: unknown,
  name: string,
  args: Record<string, unknown>
): Promise<{ structuredContent?: Record<string, unknown> }> {
  const response = (await handleRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    tools as Parameters<typeof handleRequest>[1]
  )) as { result: { structuredContent?: Record<string, unknown> } };
  return response.result;
}

async function startMcpRoundtrip() {
  const token = 'local-synthetic-test-token';
  const vpm = service();
  receiver = await createReceiver({
    token,
    port: 0,
    vpm,
    onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
  });
  const mcp = createNoteTools({ apiUrl: receiver.url, token });
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const result = (await mcp.callTool(name, args)) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text?: string }>;
    };
    return {
      result,
      data: result.structuredContent ?? JSON.parse(result.content[0]?.text ?? '{}')
    };
  };
  return { mcp, callTool };
}

describe('mark_frame_feedback MCP tool registration and schema', () => {
  it('hides both feedback tools by default, exposes 58 when enabled, with exact schema and annotations', async () => {
    expect(EXPECTED_MCP_TOOLS).toHaveLength(58);
    expect(STUDYDESK_TOOL_NAMES).toHaveLength(58);
    for (const name of ['mark_frame_feedback', 'get_frame_feedback']) {
      expect(EXPECTED_MCP_TOOLS).toContain(name);
      expect(STUDYDESK_TOOL_NAMES).toContain(name);
    }
    expect(TOOL_ANNOTATIONS.mark_frame_feedback).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    expect(TOOL_ANNOTATIONS.get_frame_feedback).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    const mcp = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    const defaultNames = await toolNamesFor(mcp);
    expect(defaultNames).toHaveLength(56);
    expect(defaultNames).not.toContain('mark_frame_feedback');
    expect(defaultNames).not.toContain('get_frame_feedback');

    writeFrameFeedbackConfig(true);
    const enabledNames = await toolNamesFor(mcp);
    expect(enabledNames).toHaveLength(58);
    expect(enabledNames).toContain('mark_frame_feedback');
    expect(enabledNames).toContain('get_frame_feedback');
    const tool = mcp.tools.find((entry: { name: string }) => entry.name === 'mark_frame_feedback');
    expect(tool).toBeTruthy();
    expect(tool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    expect(tool.description).toContain('不删除原帧');
    expect(tool.description).toContain('冗余帧');
    expect(tool.description).toContain('duplicate_of');
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['pack', 'items'],
      properties: {
        pack: { type: 'string' },
        items: {
          type: 'array',
          maxItems: 200,
          items: {
            type: 'object',
            required: ['verdict'],
            additionalProperties: false,
            properties: {
              card_id: { type: 'string' },
              scene_index: { type: 'integer' },
              t: { type: 'number' },
              verdict: { enum: ['unnecessary', 'useful'] },
              reason: {
                enum: [
                  'talking_head',
                  'subtitle_only',
                  'duplicate',
                  'blurry',
                  'off_topic',
                  'key_content',
                  'other'
                ]
              },
              duplicate_of: {
                type: 'string',
                maxLength: 128
              }
            }
          }
        }
      }
    });
    const readTool = mcp.tools.find(
      (entry: { name: string }) => entry.name === 'get_frame_feedback'
    );
    expect(readTool).toBeTruthy();
    expect(readTool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    });
    expect(readTool.description).toContain('只读');
    expect(readTool.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['pack'],
      properties: { pack: { type: 'string' } }
    });
    const guide = renderStudyDeskGuideMarkdown() as string;
    expect(guide).toContain('Tools currently exposed: 56');
    expect(renderStudyDeskGuideMarkdown({ frameFeedbackEnabled: true })).toContain(
      'Tools currently exposed: 58'
    );
    expect(guide).toContain('`mark_frame_feedback`');
    expect(guide).toContain('`get_frame_feedback`');
  });
});

describe('mark_frame_feedback behavior and safety', () => {
  it('returns enabled:false with zero disk I/O when disabled, and rejects bad packs only when enabled', async () => {
    const task = createTask();
    save('off_card', 5, { taskId: task.id });
    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const { result, data } = await callTool('mark_frame_feedback', {
      pack,
      items: [
        { scene_index: 0, verdict: 'unnecessary', reason: 'talking_head' },
        { t: 5, verdict: 'useful', reason: 'key_content' }
      ]
    });
    expect(result.isError).toBeUndefined();
    expect(data).toEqual({
      ok: true,
      enabled: false,
      recorded: 0,
      skippedDisabled: 2,
      results: [],
      hint: FRAME_FEEDBACK_HINT
    });
    expect(fs.existsSync(feedback.directory)).toBe(false);
    expect(fs.existsSync(path.join(root, 'user', 'frame-feedback'))).toBe(false);
    expect(feedback.getStats()).toMatchObject({
      total: 0,
      agentUsefulCount: 0,
      agentUnnecessaryCount: 0
    });

    const disabledService = service();
    expect(() =>
      disabledService.markFrameFeedback({ pack: '0'.repeat(32), items: [] })
    ).not.toThrow();
    expect(fs.existsSync(feedback.directory)).toBe(false);
  });

  it('labels by card_id, scene_index, and t into ≤640px JPEGs with agentReason, never touching source cards', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    const a = save('PRIVATE_CARD_A', 2, { taskId: task.id, png: WIDE_PNG });
    const b = save('PRIVATE_CARD_B', 10, { taskId: task.id, png: WIDE_PNG });
    const c = save('PRIVATE_CARD_C', 20, { taskId: task.id, png: SMALL_PNG });
    const sourceSnapshots = [a, b, c].map((item) => ({
      imagePath: item.imagePath,
      bytes: fs.readFileSync(item.imagePath)
    }));
    const { callTool } = await startMcpRoundtrip();
    const packs = await callTool('list_packs', {});
    const pack = packs.data.packs[0].pack;

    const { data } = await callTool('mark_frame_feedback', {
      pack,
      items: [
        { card_id: a.card.id, verdict: 'unnecessary', reason: 'talking_head' },
        { scene_index: 1, verdict: 'unnecessary', reason: 'subtitle_only' },
        { t: 19.5, verdict: 'useful', reason: 'key_content' }
      ]
    });
    expect(data).toMatchObject({
      ok: true,
      pack,
      enabled: true,
      recorded: 3,
      preservedHuman: 0,
      notFound: 0,
      skipped: 0
    });
    expect(data.results.map((entry: { outcome: string }) => entry.outcome)).toEqual([
      'recorded',
      'recorded',
      'recorded'
    ]);

    const rows = sampleRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => [row.label_kind, row.label, row.capture_action])).toEqual([
      ['agent_unnecessary', 0, 'mcp_agent_label'],
      ['agent_unnecessary', 0, 'mcp_agent_label'],
      ['agent_useful', 1, 'mcp_agent_label']
    ]);
    expect(JSON.parse(String(rows[0]!.metrics_json))).toEqual({ agentReason: 'talking_head' });
    expect(JSON.parse(String(rows[1]!.metrics_json))).toEqual({ agentReason: 'subtitle_only' });
    expect(JSON.parse(String(rows[2]!.metrics_json))).toEqual({ agentReason: 'key_content' });
    for (const row of rows) {
      const saved = fs.readFileSync(path.join(feedback.directory, String(row.image_rel_path)));
      const decoded = jpeg.decode(saved);
      expect(Math.max(decoded.width, decoded.height)).toBeLessThanOrEqual(640);
      expect(decoded.width).toBe(Number(row.saved_width));
      expect(decoded.height).toBe(Number(row.saved_height));
    }
    expect(Number(rows[0]!.saved_width)).toBe(640);
    expect(Number(rows[0]!.saved_height)).toBe(400);

    for (const [index, cardId] of [a.card.id, b.card.id, c.card.id].entries()) {
      const card = store.readCardWithMeta(cardId);
      expect(card).toBeTruthy();
      expect(card?.taskId).toBe(task.id);
      expect(fs.existsSync(sourceSnapshots[index]!.imagePath)).toBe(true);
      expect(
        fs.readFileSync(sourceSnapshots[index]!.imagePath).equals(sourceSnapshots[index]!.bytes)
      ).toBe(true);
    }
    expect(feedback.getStats()).toMatchObject({
      total: 3,
      strongNegative: 2,
      strongPositive: 1,
      agentUnnecessaryCount: 2,
      agentUsefulCount: 1
    });

    const notFoundResult = await callTool('mark_frame_feedback', {
      pack,
      items: [
        { t: 60, verdict: 'unnecessary' },
        { card_id: 'missing_card_id', verdict: 'useful' },
        { scene_index: 99, verdict: 'useful' }
      ]
    });
    expect(notFoundResult.data).toMatchObject({ notFound: 3, recorded: 0 });
    expect(
      notFoundResult.data.results.every(
        (entry: { outcome: string }) => entry.outcome === 'not_found'
      )
    ).toBe(true);

    const overwrite = await callTool('mark_frame_feedback', {
      pack,
      items: [{ card_id: a.card.id, verdict: 'useful', reason: 'other' }]
    });
    expect(overwrite.data).toMatchObject({ recorded: 1, preservedHuman: 0 });
    const updatedA = sampleRows().find((row) => row.card_key === hash(a.card.id))!;
    expect(updatedA.label_kind).toBe('agent_useful');
    expect(updatedA.label).toBe(1);
    expect(JSON.parse(String(updatedA.metrics_json))).toEqual({ agentReason: 'other' });
  });

  it('never overrides human labels (deleted_frame, manual_capture, note_cited) while allowing evidence_used to be superseded', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    const deleted = save('human_deleted', 1, { taskId: task.id });
    const manual = save('human_manual', 4, {
      taskId: task.id,
      captureSource: 'manual-crop',
      track: 'manual'
    });
    const cited = save('human_cited', 8, { taskId: task.id });
    const evidence = save('human_evidence', 12, { taskId: task.id });
    const weak = save('weak_kept', 16, { taskId: task.id });

    expect(
      deleteTaskFrame({ store, tasks, frameFeedback: feedback }, task.id, deleted.card.id).ok
    ).toBe(true);
    feedback.recordManualCapture(manual, manual.card.id);
    feedback.record('note_cited', () => ({
      card: cited.card,
      task,
      imagePath: () => cited.imagePath
    }));
    feedback.record('evidence_used', () => ({
      card: evidence.card,
      task,
      imagePath: () => evidence.imagePath
    }));
    feedback.record('reviewed_kept', () => ({
      card: weak.card,
      task,
      imagePath: () => weak.imagePath
    }));

    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const scenes = (await callTool('list_scenes', { pack })).data.scenes as Array<{
      index: number;
      card_id: string;
    }>;
    const sceneIndexFor = (cardId: string) =>
      scenes.find((scene) => scene.card_id === cardId)!.index;
    const { data } = await callTool('mark_frame_feedback', {
      pack,
      items: [
        { t: 1, verdict: 'useful', reason: 'key_content' },
        { card_id: manual.card.id, verdict: 'unnecessary', reason: 'duplicate' },
        { scene_index: sceneIndexFor(cited.card.id), verdict: 'unnecessary', reason: 'blurry' },
        {
          scene_index: sceneIndexFor(evidence.card.id),
          verdict: 'unnecessary',
          reason: 'duplicate',
          duplicate_of: manual.card.id
        },
        { card_id: weak.card.id, verdict: 'unnecessary', reason: 'duplicate' }
      ]
    });
    expect(data).toMatchObject({
      ok: true,
      recorded: 2,
      preservedHuman: 2,
      notFound: 1,
      skipped: 0
    });
    expect(data.results.map((entry: { outcome: string }) => entry.outcome)).toEqual([
      'not_found',
      'preserved_human_label',
      'preserved_human_label',
      'recorded',
      'recorded'
    ]);
    expect(
      feedback.recordAgentLabel('agent_useful', () => ({
        card: { ...deleted.card, archived: false, hasImage: true },
        task,
        imagePath: () => manual.imagePath,
        agentReason: 'key_content'
      }))
    ).toBe('preserved_human_label');

    const rows = sampleRows();
    const byKey = new Map(rows.map((row) => [row.card_key, row]));
    expect(byKey.get(hash(deleted.card.id))).toMatchObject({
      label_kind: 'deleted_frame',
      label: 0
    });
    expect(byKey.get(hash(manual.card.id))).toMatchObject({
      label_kind: 'manual_capture',
      label: 1
    });
    expect(byKey.get(hash(cited.card.id))).toMatchObject({
      label_kind: 'note_cited',
      label: 1
    });
    expect(byKey.get(hash(evidence.card.id))).toMatchObject({
      label_kind: 'agent_unnecessary',
      label: 0,
      capture_action: 'mcp_agent_label'
    });
    expect(JSON.parse(String(byKey.get(hash(evidence.card.id))!.metrics_json))).toEqual({
      agentReason: 'duplicate',
      duplicateOf: manual.card.id
    });
    expect(byKey.get(hash(weak.card.id))).toMatchObject({
      label_kind: 'agent_unnecessary',
      label: 0,
      capture_action: 'mcp_agent_label'
    });

    feedback.record('unreviewed_kept', () => ({
      card: weak.card,
      task,
      imagePath: () => weak.imagePath
    }));
    expect(feedback.getLabelKind(weak.card.id)).toBe('agent_unnecessary');
  });

  it('enforces reason whitelist, skips bad items without aborting batch, and never exports PII', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    const good = save('PII_CARD_ID_NEVER_EXPORT', 3, { taskId: task.id });
    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const freeText = '私有自由文本邮箱 someone@example.com 手机号 13800138000';
    const { data } = await callTool('mark_frame_feedback', {
      pack,
      items: [
        { card_id: good.card.id, verdict: 'unnecessary', reason: freeText },
        { card_id: good.card.id, verdict: 'invalid_verdict' },
        'not-an-object',
        { card_id: good.card.id, verdict: 'unnecessary', reason: 'blurry' }
      ]
    });
    expect(data).toMatchObject({ recorded: 1, skipped: 3 });
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain('someone@example.com');
    expect(sampleRows()).toHaveLength(1);
    expect(sampleRows()[0]).toMatchObject({ label_kind: 'agent_unnecessary', label: 0 });
    expect(JSON.stringify(sampleRows())).not.toContain('SYNTHETIC_SECRET');

    const tooMany = await callTool('mark_frame_feedback', {
      pack,
      items: Array.from({ length: 201 }, (_, i) => ({ t: i, verdict: 'useful' }))
    });
    expect(tooMany.result.isError).toBe(true);
    expect(sampleRows()).toHaveLength(1);

    const dest = path.join(root, 'exported-dataset');
    expect(feedback.exportDataset(dest)).toEqual({ count: 1, directory: dest });
    const jsonlText = fs.readFileSync(path.join(dest, 'dataset.jsonl'), 'utf8');
    const jsonl = jsonlText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(jsonl).toHaveLength(1);
    expect(jsonl[0]).toMatchObject({
      labelKind: 'agent_unnecessary',
      label: 0,
      agentReason: 'blurry',
      captureAction: 'mcp_agent_label'
    });
    expect(jsonl[0].metricsJson).toEqual({ agentReason: 'blurry' });
    expect(jsonlText).not.toMatch(
      /SYNTHETIC|PII_CARD_ID|https?:|BV1agentfeedback|someone@example\.com|13800138000/
    );

    const summary = JSON.parse(fs.readFileSync(path.join(dest, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({
      total: 1,
      agentUnnecessaryCount: 1,
      agentUsefulCount: 0,
      labelKinds: { agent_unnecessary: 1 }
    });
  });

  it('never persists feedback in demo mode (both demoNotice service and standalone demo server)', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    save('demo_like_card', 2, { taskId: task.id });
    const demoService = service('演示素材');
    const pack = demoService.listPacks().packs[0]!.pack;
    const result = demoService.markFrameFeedback({
      pack,
      items: [{ t: 2, verdict: 'unnecessary', reason: 'duplicate' }]
    });
    expect(result).toEqual({
      ok: true,
      enabled: false,
      recorded: 0,
      skippedDisabled: 1,
      results: []
    });
    expect(fs.existsSync(feedback.directory)).toBe(false);

    const demoRoot = path.join(root, 'standalone-demo');
    const storeRoot = path.join(demoRoot, 'store');
    const seeded = seedDemoPack({
      storeRoot,
      sampleDir: path.resolve(__dirname, '..', 'fixtures', 'vault-sample')
    });
    demoServer = await startVpmDemoServer({ storeRoot });
    const mcp = createNoteTools({
      apiUrl: demoServer.url,
      token: demoServer.token
    });
    const called = (await mcp.callTool('mark_frame_feedback', {
      pack: seeded.packId,
      items: [{ scene_index: 0, verdict: 'unnecessary', reason: 'talking_head' }]
    })) as { structuredContent?: Record<string, unknown> };
    expect(called.structuredContent).toMatchObject({
      ok: true,
      enabled: false,
      recorded: 0,
      skippedDisabled: 1
    });
    expect(fs.existsSync(path.join(demoRoot, 'frame-feedback'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'user', 'frame-feedback'))).toBe(false);
    expect(fs.existsSync(feedback.directory)).toBe(false);
  });
});

describe('Issue #25 dynamic visibility, read-back, scene labels and duplicate_of', () => {
  it('hides both feedback tools by default and intercepts cached direct calls with zero I/O', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('disabled feedback tools must not call the receiver');
    });
    const mcp = createNoteTools({
      apiUrl: 'http://127.0.0.1:1',
      token: 'unused-token',
      fetchImpl: fetchSpy as unknown as typeof fetch
    });
    const names = await toolNamesFor(mcp);
    expect(names).toHaveLength(56);
    expect(names).not.toContain('mark_frame_feedback');
    expect(names).not.toContain('get_frame_feedback');

    const mark = await callViaJsonRpc(mcp, 'mark_frame_feedback', {
      pack: '0'.repeat(32),
      items: [
        { scene_index: 0, verdict: 'unnecessary' },
        { scene_index: 1, verdict: 'useful' }
      ]
    });
    expect(mark.structuredContent).toEqual({
      ok: true,
      enabled: false,
      recorded: 0,
      skippedDisabled: 2,
      results: [],
      hint: FRAME_FEEDBACK_HINT
    });

    const read = await callViaJsonRpc(mcp, 'get_frame_feedback', { pack: '0'.repeat(32) });
    expect(read.structuredContent).toEqual({
      ok: true,
      enabled: false,
      total: 0,
      items: [],
      hint: FRAME_FEEDBACK_HINT
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(feedback.directory)).toBe(false);
    expect(fs.existsSync(path.join(feedback.directory, 'feedback.sqlite'))).toBe(false);
  });

  it('same MCP instance re-reads frameFeedbackEnabled on every tools/list (56 -> 58 -> 56)', async () => {
    writeFrameFeedbackConfig(false);
    const mcp = createNoteTools({ apiUrl: 'http://127.0.0.1:1', token: 'unused-token' });
    expect(await toolNamesFor(mcp)).toHaveLength(56);

    writeFrameFeedbackConfig(true);
    const enabled = await toolNamesFor(mcp);
    expect(enabled).toHaveLength(58);
    expect(enabled).toContain('mark_frame_feedback');
    expect(enabled).toContain('get_frame_feedback');

    writeFrameFeedbackConfig(false);
    const disabledAgain = await toolNamesFor(mcp);
    expect(disabledAgain).toHaveLength(56);
    expect(disabledAgain).not.toContain('mark_frame_feedback');
    expect(disabledAgain).not.toContain('get_frame_feedback');
  });

  it('reads back an empty feedback store without creating feedback.sqlite', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    save('empty_feedback_card', 2, { taskId: task.id });
    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const { data } = await callTool('get_frame_feedback', { pack });
    expect(data).toMatchObject({
      ok: true,
      enabled: true,
      pack,
      summary: {
        total: 0,
        humanUseful: 0,
        humanDeleted: 0,
        agentUseful: 0,
        agentUnnecessary: 0,
        labelKinds: {}
      },
      items: []
    });
    expect(fs.existsSync(feedback.directory)).toBe(false);
    expect(fs.existsSync(path.join(feedback.directory, 'feedback.sqlite'))).toBe(false);
  });

  it('reads back summary/items, preserves human labels, and stores only valid duplicate_of', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    const a = save('frame_a', 2, { taskId: task.id });
    const b = save('frame_b', 10, { taskId: task.id });
    const c = save('frame_c', 20, { taskId: task.id });
    const manual = save('frame_manual', 30, {
      taskId: task.id,
      captureSource: 'manual-crop',
      track: 'manual'
    });
    const cited = save('frame_cited', 40, { taskId: task.id });
    const deleted = save('frame_deleted', 50, { taskId: task.id });

    feedback.recordManualCapture(manual, manual.card.id);
    feedback.record('note_cited', () => ({
      card: cited.card,
      task,
      imagePath: () => cited.imagePath
    }));
    expect(
      deleteTaskFrame({ store, tasks, frameFeedback: feedback }, task.id, deleted.card.id).ok
    ).toBe(true);

    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const tooLong = 'x'.repeat(129);
    const marked = await callTool('mark_frame_feedback', {
      pack,
      items: [
        {
          card_id: a.card.id,
          verdict: 'useful',
          reason: 'key_content',
          duplicate_of: b.card.id
        },
        {
          card_id: b.card.id,
          verdict: 'unnecessary',
          reason: 'talking_head',
          duplicate_of: a.card.id
        },
        { card_id: c.card.id, verdict: 'useful', duplicate_of: c.card.id },
        { card_id: c.card.id, verdict: 'useful', duplicate_of: 'not_in_pack' },
        { card_id: c.card.id, verdict: 'useful', duplicate_of: tooLong },
        { card_id: manual.card.id, verdict: 'unnecessary', reason: 'duplicate' },
        { card_id: cited.card.id, verdict: 'unnecessary', reason: 'duplicate' }
      ]
    });
    expect(marked.data).toMatchObject({
      ok: true,
      pack,
      enabled: true,
      recorded: 2,
      preservedHuman: 2,
      notFound: 0,
      skipped: 3
    });
    expect(
      marked.data.results
        .filter((entry: { outcome: string }) => entry.outcome === 'skipped')
        .every((entry: { error?: string }) => entry.error?.includes('duplicate_of'))
    ).toBe(true);

    const rows = new Map(sampleRows().map((row) => [row.card_key, row]));
    expect(JSON.parse(String(rows.get(hash(a.card.id))!.metrics_json))).toEqual({
      agentReason: 'key_content',
      duplicateOf: b.card.id
    });
    expect(JSON.parse(String(rows.get(hash(b.card.id))!.metrics_json))).toEqual({
      agentReason: 'talking_head',
      duplicateOf: a.card.id
    });
    expect(rows.has(hash(c.card.id))).toBe(false);

    const read = async () => (await callTool('get_frame_feedback', { pack })).data;
    const expectedSummary = {
      total: 5,
      humanUseful: 2,
      humanDeleted: 1,
      agentUseful: 1,
      agentUnnecessary: 1,
      labelKinds: {
        agent_useful: 1,
        agent_unnecessary: 1,
        manual_capture: 1,
        note_cited: 1,
        deleted_frame: 1
      }
    };
    const data = await read();
    expect(data).toMatchObject({ ok: true, enabled: true, pack, summary: expectedSummary });
    const items = data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(5);
    const byCard = new Map(items.map((item) => [String(item.card_id), item]));
    expect(byCard.get(a.card.id)).toMatchObject({
      card_id: a.card.id,
      frame_value: 'useful',
      label_kind: 'agent_useful',
      marked_by: 'agent',
      reason: 'key_content',
      duplicate_of: b.card.id,
      updated_at: expect.any(String)
    });
    expect(byCard.get(b.card.id)).toMatchObject({
      card_id: b.card.id,
      frame_value: 'unnecessary',
      label_kind: 'agent_unnecessary',
      marked_by: 'agent',
      reason: 'talking_head',
      duplicate_of: a.card.id
    });
    expect(byCard.get(manual.card.id)).toMatchObject({
      card_id: manual.card.id,
      frame_value: 'useful',
      label_kind: 'manual_capture',
      marked_by: 'human',
      reason: null,
      duplicate_of: null
    });
    expect(byCard.get(cited.card.id)).toMatchObject({
      card_id: cited.card.id,
      frame_value: 'useful',
      label_kind: 'note_cited',
      marked_by: 'human'
    });
    expect(byCard.get(deleted.card.id)).toMatchObject({
      card_id: deleted.card.id,
      frame_value: 'unnecessary',
      label_kind: 'deleted_frame',
      marked_by: 'human'
    });
    expect(byCard.has(c.card.id)).toBe(false);

    feedback.close();
    const reopened = await read();
    expect(reopened).toMatchObject({ summary: expectedSummary });
    expect((reopened.items as Array<Record<string, unknown>>).length).toBe(5);
  });

  it('enriches only annotated scenes when enabled and leaves list_scenes unchanged without feedback reads when disabled', async () => {
    feedback.configure(false, 500);
    writeFrameFeedbackConfig(false);
    const task = createTask();
    const a = save('scene_a', 2, { taskId: task.id });
    const b = save('scene_b', 10, { taskId: task.id });
    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const baseline = (await callTool('list_scenes', { pack })).data.scenes as Array<
      Record<string, unknown>
    >;
    expect(baseline.every((scene) => !('frame_value' in scene) && !('label_kind' in scene))).toBe(
      true
    );

    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const marked = await callTool('mark_frame_feedback', {
      pack,
      items: [{ card_id: b.card.id, verdict: 'unnecessary', reason: 'blurry' }]
    });
    expect(marked.data).toMatchObject({ recorded: 1 });

    const enriched = (await callTool('list_scenes', { pack })).data.scenes as Array<
      Record<string, unknown>
    >;
    expect(enriched.find((scene) => scene.card_id === b.card.id)).toMatchObject({
      frame_value: 'unnecessary',
      label_kind: 'agent_unnecessary'
    });
    const unannotated = enriched.find((scene) => scene.card_id === a.card.id);
    expect(unannotated).toBeTruthy();
    expect(unannotated).not.toHaveProperty('frame_value');
    expect(unannotated).not.toHaveProperty('label_kind');

    const readSpy = vi.spyOn(feedback, 'getPackSceneLabels');
    feedback.configure(false, 500);
    writeFrameFeedbackConfig(false);
    const disabled = (await callTool('list_scenes', { pack })).data.scenes as Array<
      Record<string, unknown>
    >;
    expect(readSpy).not.toHaveBeenCalled();
    expect(disabled).toEqual(baseline);
  });

  it('exports top-level duplicateOf when present without leaking private fields or the raw card_id column', async () => {
    feedback.configure(true, 500);
    writeFrameFeedbackConfig(true);
    const task = createTask();
    const reference = save('FRAME_REFERENCE_ID', 3, { taskId: task.id });
    const duplicate = save('FRAME_DUPLICATE_ID', 8, { taskId: task.id });
    const { callTool } = await startMcpRoundtrip();
    const pack = (await callTool('list_packs', {})).data.packs[0].pack;
    const marked = await callTool('mark_frame_feedback', {
      pack,
      items: [
        {
          card_id: duplicate.card.id,
          verdict: 'unnecessary',
          reason: 'duplicate',
          duplicate_of: reference.card.id
        }
      ]
    });
    expect(marked.data).toMatchObject({ recorded: 1 });

    const dest = path.join(root, 'exported-duplicate-of');
    expect(feedback.exportDataset(dest)).toEqual({ count: 1, directory: dest });
    const jsonlText = fs.readFileSync(path.join(dest, 'dataset.jsonl'), 'utf8');
    const jsonl = jsonlText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(jsonl).toHaveLength(1);
    expect(jsonl[0]).toMatchObject({
      labelKind: 'agent_unnecessary',
      label: 0,
      agentReason: 'duplicate',
      duplicateOf: reference.card.id,
      metricsJson: { agentReason: 'duplicate', duplicateOf: reference.card.id }
    });
    expect(jsonl[0]).not.toHaveProperty('cardId');
    expect(jsonlText).not.toContain(duplicate.card.id);
    expect(jsonlText).not.toMatch(/SYNTHETIC|https?:|BV1agentfeedback/);
  });
});

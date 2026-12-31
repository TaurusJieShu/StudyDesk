import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createNoteTools, handleRequest, startStdioServer } from '../../scripts/notes-mcp-server.mjs';
import { createVpmPackTools } from '../../scripts/vpm-pack-tools.mjs';
import { handleDeskMcpTool } from '../../scripts/desk-mcp-tools.mjs';
import { handlePracticeMcpTool } from '../../scripts/practice-mcp-tools.mjs';
import { isWhitelistedPublicPath } from '../../scripts/export-public-source.mjs';
import { isHumanPriorityFrameFeedbackKind } from '../../src/shared/frameFeedback';
import { StudyStore, type CardWithMeta } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import { buildPack, type TaskAudioChunkSpan } from '../../src/entities/vpm/pack';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { projectVideoTask, type VideoMcpContext } from '../../src/main/videoMcpRoutes';
import { STUDYDESK_GUIDE_URI } from '../../scripts/mcp-guide.mjs';

const DAY = '2026-12-31';
const SOURCE_URL = 'https://example.test/watch?v=gh272928';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWavBuffer(seconds: number, sampleRate = 8000): Buffer {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function makeCard(overrides: Partial<CardWithMeta> & { id: string }): CardWithMeta {
  return {
    day: DAY,
    created: '2026-12-31T08:00:00+08:00',
    source: 'webview',
    track: 'distill',
    course: 'Test Course',
    courseUrl: SOURCE_URL,
    anchor: '0:00',
    anchorSeconds: 0,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 320,
    height: 180,
    note: '',
    archived: false,
    durationSeconds: 840,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: null,
    ...overrides
  };
}

describe('Issue #27: unified MCP app_unreachable / request_timeout and stdio fallback', () => {
  const unreachableFactories = [
    ['TypeError fetch failed', () => new TypeError('fetch failed')],
    [
      'ECONNREFUSED cause',
      () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:47821'), {
            code: 'ECONNREFUSED'
          })
        })
    ],
    [
      'UND_ERR_CONNECT_TIMEOUT cause',
      () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('Connect Timeout Error'), {
            code: 'UND_ERR_CONNECT_TIMEOUT'
          })
        })
    ]
  ] as const;

  const timeoutFactories = [
    ['AbortError', () => Object.assign(new Error('aborted'), { name: 'AbortError' })],
    ['TimeoutError', () => Object.assign(new Error('timed out'), { name: 'TimeoutError' })]
  ] as const;

  it.each(unreachableFactories)(
    'maps %s across notes, VPM, desk, practice, and video tools to structured app_unreachable',
    async (_label, makeError) => {
      const fetchImpl = async () => {
        throw makeError();
      };
      const tools = createNoteTools({
        apiUrl: 'http://127.0.0.1:47821',
        token: 'test-token',
        fetchImpl,
        frameFeedbackEnabled: true
      });
      const pack = 'a'.repeat(32);
      const calls: Array<[string, Record<string, unknown>]> = [
        ['list_notes', {}],
        ['get_frame_feedback', { pack }],
        ['get_transcript', { pack }],
        ['desk_list_projects', {}],
        ['practice_overview', {}],
        ['get_app_status', {}]
      ];
      for (const [name, args] of calls) {
        const res = await tools.callTool(name, args);
        expect(res.isError, name).toBe(true);
        expect(res.structuredContent, name).toMatchObject({
          ok: false,
          error: 'app_unreachable',
          code: 'APP_UNREACHABLE',
          hint: expect.stringContaining('StudyDesk')
        });
      }

      // Also verify direct standalone wrappers when injected requestJson/fetchImpl throws raw errors.
      const vpmOnly = createVpmPackTools({
        apiUrl: 'http://127.0.0.1:47821',
        token: 'test-token',
        fetchImpl
      });
      const vpmRes = await vpmOnly.callTool('get_transcript', { pack });
      expect(vpmRes.isError).toBe(true);
      expect(vpmRes.structuredContent).toMatchObject({
        ok: false,
        error: 'app_unreachable',
        code: 'APP_UNREACHABLE'
      });

      const deskRes = await handleDeskMcpTool(
        'desk_list_projects',
        {},
        {
          requestJson: async () => {
            throw makeError();
          }
        }
      );
      expect(deskRes.isError).toBe(true);
      expect(deskRes.structuredContent).toMatchObject({
        ok: false,
        error: 'app_unreachable',
        code: 'APP_UNREACHABLE'
      });

      const practiceRes = await handlePracticeMcpTool(
        'practice_overview',
        {},
        {
          requestJson: async () => {
            throw makeError();
          }
        }
      );
      expect(practiceRes.isError).toBe(true);
      expect(practiceRes.structuredContent).toMatchObject({
        ok: false,
        error: 'app_unreachable',
        code: 'APP_UNREACHABLE'
      });
    }
  );

  it.each(timeoutFactories)(
    'maps %s across notes, VPM, desk, practice, and video tools to structured request_timeout',
    async (_label, makeError) => {
      const fetchImpl = async () => {
        throw makeError();
      };
      const tools = createNoteTools({
        apiUrl: 'http://127.0.0.1:47821',
        token: 'test-token',
        fetchImpl,
        frameFeedbackEnabled: true
      });
      const pack = 'b'.repeat(32);
      for (const [name, args] of [
        ['list_notes', {}],
        ['get_frame_feedback', { pack }],
        ['get_transcript', { pack }],
        ['desk_list_projects', {}],
        ['practice_overview', {}],
        ['get_app_status', {}]
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await tools.callTool(name, args);
        expect(res.isError, name).toBe(true);
        expect(res.structuredContent, name).toMatchObject({
          ok: false,
          error: 'request_timeout',
          code: 'REQUEST_TIMEOUT',
          hint: expect.stringContaining('超时')
        });
      }
    }
  );

  it('keeps initialize, tools/list, resources/list, and resources/read working when backend is down', async () => {
    const tools = createNoteTools({
      apiUrl: 'http://127.0.0.1:47821',
      token: 'test-token',
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
      frameFeedbackEnabled: false
    });
    const init = await handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, tools);
    expect(init?.result).toMatchObject({ serverInfo: { name: 'studydesk-notes' } });

    const list = await handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools);
    expect((list?.result as { tools: unknown[] }).tools).toHaveLength(56);

    const resources = await handleRequest(
      { jsonrpc: '2.0', id: 3, method: 'resources/list' },
      tools
    );
    expect((resources?.result as { resources: unknown[] }).resources.length).toBeGreaterThan(0);

    const guide = await handleRequest(
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: STUDYDESK_GUIDE_URI } },
      tools
    );
    expect(
      (guide?.result as { contents: Array<{ text: string }> }).contents[0]?.text.length
    ).toBeGreaterThan(50);
  });

  it('returns a JSON-RPC error response when handleRequest throws unexpectedly in startStdioServer', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    let stdoutText = '';
    let stderrText = '';
    output.on('data', (chunk) => {
      stdoutText += String(chunk);
    });
    stderr.on('data', (chunk) => {
      stderrText += String(chunk);
    });

    startStdioServer({
      input,
      output,
      stderr,
      tools: {
        tools: [],
        callTool: async () => {
          throw new Error('boom from unguarded tool');
        }
      }
    });

    // Notification without id should emit stderr only (no JSON-RPC response).
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'x' } })}\n`
    );
    // Request with valid id must emit a JSON-RPC error response instead of hanging.
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'x' } })}\n`
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    input.end();

    const lines = stdoutText
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 42,
      error: {
        code: -32603,
        message: expect.stringContaining('boom from unguarded tool')
      }
    });
    expect(stderrText).toContain('boom from unguarded tool');
  });

  it('packages and exports scripts/mcp-transport-error.mjs', () => {
    const mac = fs.readFileSync('scripts/package-mac.mjs', 'utf8');
    const win = fs.readFileSync('scripts/package-win.mjs', 'utf8');
    expect(mac).toContain("'mcp-transport-error.mjs'");
    expect(win.match(/mcp-transport-error\.mjs/g)).toHaveLength(3);
    expect(isWhitelistedPublicPath('scripts/mcp-transport-error.mjs')).toBe(true);
  });

  it('suppresses responses for all parsed JSON-RPC notifications while preserving parse errors and id=0 responses (P2-4)', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    let stdoutText = '';
    output.on('data', (chunk) => {
      stdoutText += String(chunk);
    });

    startStdioServer({
      input,
      output,
      stderr,
      tools: {
        tools: [],
        callTool: async () => {
          throw new Error('id zero boom');
        }
      }
    });

    // Notification ping (no id) -> silent.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n`);
    // Notification tools/call missing params.name (no id) -> silent.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: {} })}\n`);
    // Broken JSON -> -32700 parse error with id:null.
    input.write('{not-json\n');
    // Request with id=0 -> MUST still receive -32603 response with id:0.
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'boom' } })}\n`
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    input.end();

    const lines = stdoutText
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' }
    });
    expect(lines[1]).toMatchObject({
      jsonrpc: '2.0',
      id: 0,
      error: { code: -32603, message: expect.stringContaining('id zero boom') }
    });
  });

  it('classifies mid-body UND_ERR_SOCKET / terminated disconnects as app_unreachable across all 5 tool groups (P2-5)', async () => {
    const bodyDisconnect = () =>
      Object.assign(new TypeError('terminated'), {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
      });
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => {
        throw bodyDisconnect();
      }
    });
    const tools = createNoteTools({
      apiUrl: 'http://127.0.0.1:47821',
      token: 'test-token',
      fetchImpl,
      frameFeedbackEnabled: true
    });
    const pack = 'c'.repeat(32);
    for (const [name, args] of [
      ['list_notes', {}],
      ['get_transcript', { pack }],
      ['desk_list_projects', {}],
      ['practice_overview', {}],
      ['get_app_status', {}]
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await tools.callTool(name, args);
      expect(res.isError, name).toBe(true);
      expect(res.structuredContent, name).toMatchObject({
        ok: false,
        error: 'app_unreachable',
        code: 'APP_UNREACHABLE',
        hint: expect.stringContaining('StudyDesk')
      });
    }
    // Non-transport JSON syntax error must NOT be misclassified as terminated disconnect.
    const { classifyMcpTransportError } = await import('../../scripts/mcp-transport-error.mjs');
    expect(classifyMcpTransportError(new SyntaxError('Unterminated string in JSON'))).toBeNull();
  });
});

describe('Issue #29: evidence_used belongs to agent, leaves humanUseful pure, and allows overwrite', () => {
  it('attributes evidence_used to agent, excludes it from humanUseful & gallery AI·有用, survives settle, and allows mark_frame_feedback to mark duplicate', () => {
    const root = makeTempDir('sd-gh29-');
    const store = new StudyStore(path.join(root, 'store'));
    const tasks = new TaskStore(path.join(root, 'tasks.sqlite'));
    const feedback = new FrameFeedbackStore(path.join(root, 'userData'));
    const vpmStore = new VpmStore(path.join(root, 'vpm.sqlite'));
    feedback.configure(true, 500);
    cleanups.push(
      () => feedback.close(),
      () => vpmStore.close(),
      () => tasks.close(),
      () => store.close()
    );

    const task = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: SOURCE_URL,
      title: 'GH29 Task',
      durationSeconds: 120
    });
    const saveCard = (id: string, anchorSeconds: number) =>
      store.saveCard({
        id,
        day: DAY,
        created: `2026-12-31T08:00:${String(anchorSeconds).padStart(2, '0')}+08:00`,
        source: 'webview',
        track: 'distill',
        course: 'GH29 Course',
        courseUrl: SOURCE_URL,
        anchorSeconds,
        png: TINY_PNG,
        width: 1,
        height: 1,
        durationSeconds: 120,
        taskId: task.id
      });
    const dupCard = saveCard('card_evidence_dup', 5);
    const keepCard = saveCard('card_useful_ref', 15);
    tasks.updateTask({ id: task.id, cardIds: [dupCard.card.id, keepCard.card.id] });

    // Record legacy-shaped evidence_used row (no marked_by column exists).
    feedback.record('evidence_used', () => ({
      card: dupCard.card,
      task,
      imagePath: () => dupCard.imagePath
    }));
    const rawDb = new DatabaseSync(path.join(feedback.directory, 'feedback.sqlite'), {
      readOnly: true
    });
    try {
      const cols = rawDb.prepare('PRAGMA table_info(samples)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'marked_by')).toBe(false);
    } finally {
      rawDb.close();
    }

    expect(isHumanPriorityFrameFeedbackKind('evidence_used')).toBe(false);
    expect(isHumanPriorityFrameFeedbackKind('deleted_frame')).toBe(true);
    expect(isHumanPriorityFrameFeedbackKind('note_cited')).toBe(true);
    expect(isHumanPriorityFrameFeedbackKind('manual_capture')).toBe(true);

    const beforeSettle = feedback.getPackFeedback([dupCard.card.id, keepCard.card.id]);
    expect(beforeSettle.summary).toMatchObject({
      total: 1,
      humanUseful: 0,
      humanDeleted: 0,
      agentUseful: 0,
      agentUnnecessary: 0,
      agentEvidence: 1,
      labelKinds: { evidence_used: 1 }
    });
    expect(beforeSettle.items[0]).toMatchObject({
      card_id: dupCard.card.id,
      label_kind: 'evidence_used',
      marked_by: 'agent',
      reason: null
    });

    // settle() must NOT downgrade evidence_used to reviewed_kept / unreviewed_kept.
    feedback.settle(
      task,
      () => [dupCard.card, keepCard.card],
      (rel) => store.resolveAsset(rel)
    );
    expect(feedback.getLabelKind(dupCard.card.id)).toBe('evidence_used');

    // Item 324 gallery must NOT show evidence_used as AI·有用; agent_useful still renders.
    expect(
      feedback.recordAgentLabel('agent_useful', () => ({
        card: keepCard.card,
        task,
        imagePath: () => keepCard.imagePath,
        agentReason: 'key_content'
      }))
    ).toBe('recorded');
    const snapshot = inspectTaskMaterials(
      {
        store,
        tasks,
        frameFeedback: feedback,
        resolveAssetUrl: (rel) => `studydesk-asset://${rel}`
      },
      task.id
    );
    const inspectedDup = snapshot.frames.find((frame) => frame.cardId === dupCard.card.id)!;
    const inspectedKeep = snapshot.frames.find((frame) => frame.cardId === keepCard.card.id)!;
    expect(inspectedDup.agentFrameValue).toBeUndefined();
    expect(inspectedDup.agentReason).toBeUndefined();
    expect(inspectedKeep.agentFrameValue).toBe('useful');
    expect(inspectedKeep.agentReason).toBe('key_content');

    // mark_frame_feedback must be able to supersede evidence_used with agent_unnecessary + duplicate_of.
    const vpm = new VpmService({
      store,
      vpmStore,
      apiBaseUrl: () => 'http://127.0.0.1:47821',
      frameFeedback: feedback
    });
    const pack = vpm.listPacks().packs[0]!.pack;
    const markRes = vpm.markFrameFeedback({
      pack,
      items: [
        {
          card_id: dupCard.card.id,
          verdict: 'unnecessary',
          reason: 'duplicate',
          duplicate_of: keepCard.card.id
        }
      ]
    }) as {
      ok: boolean;
      recorded: number;
      preservedHuman: number;
      results: Array<{ outcome: string }>;
    };
    expect(markRes).toMatchObject({ ok: true, recorded: 1, preservedHuman: 0 });
    expect(markRes.results[0]?.outcome).toBe('recorded');

    const after = feedback.getPackFeedback([dupCard.card.id, keepCard.card.id]);
    expect(after.summary).toMatchObject({
      humanUseful: 0,
      agentEvidence: 0,
      agentUseful: 1,
      agentUnnecessary: 1
    });
    const updatedDup = after.items.find((item) => item.card_id === dupCard.card.id)!;
    expect(updatedDup).toMatchObject({
      label_kind: 'agent_unnecessary',
      marked_by: 'agent',
      frame_value: 'unnecessary',
      reason: 'duplicate',
      duplicate_of: keepCard.card.id
    });
  });

  it('preserves agent_unnecessary reason and duplicate_of across settle() and record(evidence_used) (P2-6)', () => {
    const root = makeTempDir('sd-gh29-keep-metrics-');
    const store = new StudyStore(path.join(root, 'store'));
    const tasks = new TaskStore(path.join(root, 'tasks.sqlite'));
    const feedback = new FrameFeedbackStore(path.join(root, 'userData'));
    feedback.configure(true, 500);
    cleanups.push(
      () => feedback.close(),
      () => tasks.close(),
      () => store.close()
    );

    const task = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: SOURCE_URL,
      title: 'GH29 Preserve Metrics Task',
      durationSeconds: 120
    });
    const saveCard = (id: string, anchorSeconds: number) =>
      store.saveCard({
        id,
        day: DAY,
        created: `2026-12-31T09:00:${String(anchorSeconds).padStart(2, '0')}+08:00`,
        source: 'webview',
        track: 'distill',
        course: 'GH29 Metrics',
        courseUrl: SOURCE_URL,
        anchorSeconds,
        png: TINY_PNG,
        width: 1,
        height: 1,
        durationSeconds: 120,
        taskId: task.id
      });
    const dupCard = saveCard('card_dup_keep_reason', 5);
    const keepCard = saveCard('card_ref_target', 15);
    tasks.updateTask({ id: task.id, cardIds: [dupCard.card.id, keepCard.card.id] });

    expect(
      feedback.recordAgentLabel('agent_unnecessary', () => ({
        card: dupCard.card,
        task,
        imagePath: () => dupCard.imagePath,
        agentReason: 'duplicate',
        duplicateOf: keepCard.card.id
      }))
    ).toBe('recorded');

    feedback.settle(
      task,
      () => [dupCard.card, keepCard.card],
      (rel) => store.resolveAsset(rel)
    );
    feedback.record('evidence_used', () => ({
      card: dupCard.card,
      task,
      imagePath: () => dupCard.imagePath
    }));

    const item = feedback
      .getPackFeedback([dupCard.card.id, keepCard.card.id])
      .items.find((entry) => entry.card_id === dupCard.card.id)!;
    expect(item).toMatchObject({
      label_kind: 'agent_unnecessary',
      marked_by: 'agent',
      frame_value: 'unnecessary',
      reason: 'duplicate',
      duplicate_of: keepCard.card.id
    });
  });
});

describe('Issue #26: coverage.windows stays deduplicated per owning card', () => {
  it('emits 7 windows (not 1,050) for 150 cards + 7 task chunks on first card, and deduplicates duplicates & legacy empty cardId chunks', () => {
    const taskId = 'task-150-cards';
    const cards: CardWithMeta[] = Array.from({ length: 150 }, (_, idx) =>
      makeCard({
        id: `card_${String(idx).padStart(3, '0')}`,
        taskId,
        anchorSeconds: idx * 5,
        audio: idx === 0 ? `audio/${DAY}/full.wav` : null,
        audioWindowStart: idx === 0 ? 0 : null,
        audioDurationSeconds: idx === 0 ? 840 : null,
        transcriptSource: idx === 0 ? 'local-whisper' : null,
        transcriptTimeBase: idx === 0 ? 'course_absolute' : undefined,
        transcript: idx === 0 ? [{ time: 10, text: 'hello lecture' }] : []
      })
    );
    const chunks: TaskAudioChunkSpan[] = Array.from({ length: 7 }, (_, i) => ({
      cardId: cards[0]!.id,
      chunkIndex: i,
      startSec: i * 120,
      endSec: (i + 1) * 120,
      status: 'ok',
      source: 'local-video-split',
      playbackRate: 1
    }));
    const built = buildPack(cards, { resolveTaskAudioChunks: () => chunks });
    expect(built.manifest.coverage.transcript.windows).toHaveLength(7);
    expect(new Set(built.manifest.coverage.transcript.windows.map((w) => w.card_id))).toEqual(
      new Set([cards[0]!.id])
    );
    expect(built.manifest.coverage.transcript.covered_seconds).toBe(840);
    expect(built.manifest.coverage.transcript.full).toBe(true);

    // Duplicate ranges on the same card must be deduplicated too.
    const dupRangeCards: CardWithMeta[] = [
      makeCard({
        id: 'card_dup_ranges',
        taskId: 'task-dup',
        durationSeconds: 240,
        audio: `audio/${DAY}/dup.wav`,
        audioWindowStart: 0,
        audioDurationSeconds: 240,
        transcriptSource: 'local-whisper',
        transcriptTimeBase: 'course_absolute',
        transcriptCoverageRanges: [
          [0, 120],
          [0, 120],
          [120, 240]
        ]
      })
    ];
    const dupBuilt = buildPack(dupRangeCards);
    expect(dupBuilt.manifest.coverage.transcript.windows).toHaveLength(2);
    expect(dupBuilt.manifest.coverage.transcript.covered_seconds).toBe(240);
    expect(dupBuilt.manifest.coverage.transcript.full).toBe(true);

    // Legacy empty cardId chunks attach only to the unique audio-owning card.
    const legacyChunks: TaskAudioChunkSpan[] = chunks.map((chunk) => ({ ...chunk, cardId: '' }));
    const legacyBuilt = buildPack(cards, { resolveTaskAudioChunks: () => legacyChunks });
    expect(legacyBuilt.manifest.coverage.transcript.windows).toHaveLength(7);
    expect(new Set(legacyBuilt.manifest.coverage.transcript.windows.map((w) => w.card_id))).toEqual(
      new Set([cards[0]!.id])
    );
  });

  it('reports partial chunk failure via multi-card union without inflating coverage.windows, and rejects gapped windows', () => {
    const taskId = 'task-multicard-partial';
    const duration = 180;
    const ownerCardIds = ['card_000', 'card_003', 'card_006'];
    const cards: CardWithMeta[] = Array.from({ length: 9 }, (_, idx) => {
      const id = `card_${String(idx).padStart(3, '0')}`;
      const ownerPos = ownerCardIds.indexOf(id);
      if (ownerPos === -1) {
        return makeCard({
          id,
          taskId,
          durationSeconds: duration,
          anchorSeconds: idx * 20
        });
      }
      const winStart = ownerPos * 60;
      const isFailedOwner = ownerPos === 1;
      return makeCard({
        id,
        taskId,
        durationSeconds: duration,
        anchorSeconds: winStart,
        audio: `audio/${DAY}/chunk-${ownerPos}.wav`,
        audioWindowStart: winStart,
        audioDurationSeconds: 60,
        transcriptSource: 'openai-api',
        transcriptStatus: isFailedOwner ? 'failed' : 'ok',
        transcriptTimeBase: 'course_absolute',
        transcriptCoverageRanges: isFailedOwner ? [] : [[winStart, winStart + 60]],
        transcript: isFailedOwner ? [] : [{ time: winStart + 5, text: `segment-${ownerPos}` }]
      });
    });
    const chunks: TaskAudioChunkSpan[] = ownerCardIds.map((cardId, i) => ({
      cardId,
      chunkIndex: i,
      startSec: i * 60,
      endSec: (i + 1) * 60,
      status: i === 1 ? 'failed' : 'ok',
      source: 'local-video-split',
      playbackRate: 1
    }));

    const partialBuilt = buildPack(cards, { resolveTaskAudioChunks: () => chunks });
    expect(partialBuilt.manifest.coverage.transcript.windows).toHaveLength(2);
    expect(
      partialBuilt.manifest.coverage.transcript.windows.map((w) => [w.card_id, w.start, w.end])
    ).toEqual([
      ['card_000', 0, 60],
      ['card_006', 120, 180]
    ]);
    expect(partialBuilt.manifest.coverage.transcript.missing_ranges).toEqual([[60, 120]]);
    expect(partialBuilt.manifest.coverage.transcript.full).toBe(false);
    expect(
      partialBuilt.manifest.limitations.some((line) => line.includes('部分分段转写失败或为空'))
    ).toBe(true);

    // Negative control: when the middle slice truly has no captured audio card,
    // the union must NOT claim full-span audio coverage.
    const gappedCards = cards.filter((card) => card.id !== 'card_003');
    const gappedBuilt = buildPack(gappedCards);
    expect(gappedBuilt.manifest.coverage.transcript.missing_ranges).toEqual([[60, 120]]);
    expect(
      gappedBuilt.manifest.limitations.some((line) => line.includes('部分分段转写失败或为空'))
    ).toBe(false);
    expect(gappedBuilt.manifest.limitations.some((line) => line.includes('音频是窗口'))).toBe(true);
  });

  it('recovers committed ok chunks from ledger when a stale empty sidecar has transcriptCoverageRanges:[] while keeping failed gaps (P2-2)', () => {
    const taskId = 'task-stale-empty-sidecar';
    const cards: CardWithMeta[] = Array.from({ length: 150 }, (_, idx) =>
      makeCard({
        id: `stale_card_${String(idx).padStart(3, '0')}`,
        taskId,
        anchorSeconds: idx * 5,
        audio: idx === 0 ? `audio/${DAY}/full.wav` : null,
        audioWindowStart: idx === 0 ? 0 : null,
        audioDurationSeconds: idx === 0 ? 840 : null,
        transcriptSource: idx === 0 ? 'local-whisper' : null,
        transcriptTimeBase: idx === 0 ? 'course_absolute' : undefined,
        transcriptCoverageRanges: idx === 0 ? [] : undefined,
        transcript: idx === 0 ? [{ time: 10, text: '已提交句子' }] : []
      })
    );
    const allOkChunks: TaskAudioChunkSpan[] = Array.from({ length: 7 }, (_, i) => ({
      cardId: cards[0]!.id,
      chunkIndex: i,
      startSec: i * 120,
      endSec: (i + 1) * 120,
      status: 'ok',
      source: 'local-video-split',
      playbackRate: 1
    }));
    const recoveredFull = buildPack(cards, { resolveTaskAudioChunks: () => allOkChunks });
    expect(recoveredFull.manifest.coverage.transcript.windows).toHaveLength(7);
    expect(recoveredFull.manifest.coverage.transcript.covered_seconds).toBe(840);
    expect(recoveredFull.manifest.coverage.transcript.full).toBe(true);

    // Real failed chunk gap must remain missing.
    const partialChunks = allOkChunks.map((chunk, i) =>
      i === 3 ? { ...chunk, status: 'failed' } : chunk
    );
    const recoveredPartial = buildPack(cards, { resolveTaskAudioChunks: () => partialChunks });
    expect(recoveredPartial.manifest.coverage.transcript.windows).toHaveLength(6);
    expect(recoveredPartial.manifest.coverage.transcript.missing_ranges).toEqual([[360, 480]]);
    expect(recoveredPartial.manifest.coverage.transcript.full).toBe(false);
  });
});

describe('Issue #28: speedup metadata exposure in VPM windows/coverage and get_task projection', () => {
  it('exposes playback_rate, normalized, asr_normalized_to_1x, audio_duration_s, video_span_s and coverage rollups from .wav.meta.json', () => {
    const root = makeTempDir('sd-gh28-');
    const store = new StudyStore(path.join(root, 'store'));
    const vpmStore = new VpmStore(path.join(root, 'vpm.sqlite'));
    cleanups.push(
      () => vpmStore.close(),
      () => store.close()
    );

    const audioRel = store.writeAudio(DAY, 'speedup-3x', makeWavBuffer(8.36), 'wav');
    fs.writeFileSync(
      `${store.resolveAsset(audioRel)}.meta.json`,
      JSON.stringify({
        playbackRate: 3,
        rawDurationSeconds: 8.36,
        videoStartSeconds: 3.255,
        videoEndSeconds: 27.075,
        normalized: false,
        asrNormalizedTo1x: true
      }),
      'utf8'
    );
    store.saveCard({
      id: 'card_3x',
      day: DAY,
      created: '2026-12-31T08:10:00+08:00',
      source: 'webview',
      track: 'distill',
      course: 'Speedup Course',
      courseUrl: SOURCE_URL,
      anchorSeconds: 3.255,
      png: TINY_PNG,
      width: 1,
      height: 1,
      audio: audioRel,
      audioWindowStart: 3.255,
      audioDurationSeconds: 23.82,
      durationSeconds: 60,
      transcriptSource: 'openai-api',
      transcriptStatus: 'ok',
      transcriptTimeBase: 'window_relative',
      transcript: [{ time: 0.5, text: '三倍速课程内容' }]
    });

    const built = buildPack(store.listAllWithMeta());
    expect(built.manifest.coverage.transcript.windows).toHaveLength(1);
    expect(built.manifest.coverage.transcript.windows[0]).toMatchObject({
      card_id: 'card_3x',
      start: 3.255,
      end: 27.075,
      playback_rate: 3,
      normalized: false,
      asr_normalized_to_1x: true,
      audio_duration_s: 8.36,
      video_span_s: 23.82
    });
    expect(built.manifest.coverage.transcript.playback_rates).toEqual({ '3': 1 });
    expect(built.manifest.coverage.transcript.has_speedup_chunks).toBe(true);
    expect(built.manifest.coverage.transcript.recorded_audio_s).toBe(8.36);

    const vpm = new VpmService({
      store,
      vpmStore,
      apiBaseUrl: () => 'http://127.0.0.1:47821'
    });
    const pack = vpm.listPacks().packs[0]!.pack;
    const transcript = vpm.getTranscript({ pack }) as {
      coverage: {
        windows: Array<Record<string, unknown>>;
        playback_rates?: Record<string, number>;
        has_speedup_chunks?: boolean;
        recorded_audio_s?: number;
      };
    };
    expect(transcript.coverage.windows[0]).toMatchObject({
      playback_rate: 3,
      normalized: false,
      asr_normalized_to_1x: true,
      audio_duration_s: 8.36,
      video_span_s: 23.82
    });
    expect(transcript.coverage.playback_rates).toEqual({ '3': 1 });
    expect(transcript.coverage.has_speedup_chunks).toBe(true);
    expect(transcript.coverage.recorded_audio_s).toBe(8.36);
  });

  it('derives asr_normalized_to_1x=true when normalized=true and exposes sanitized coverage_note and audio_recorded_seconds on get_task', () => {
    const root = makeTempDir('sd-gh28-norm-');
    const store = new StudyStore(path.join(root, 'store'));
    cleanups.push(() => store.close());

    const audioRel = store.writeAudio(DAY, 'normal-1x', makeWavBuffer(5), 'wav');
    fs.writeFileSync(
      `${store.resolveAsset(audioRel)}.meta.json`,
      JSON.stringify({
        playbackRate: 1,
        rawDurationSeconds: 5,
        normalized: true
      }),
      'utf8'
    );
    store.saveCard({
      id: 'card_1x',
      day: DAY,
      created: '2026-12-31T08:15:00+08:00',
      source: 'webview',
      track: 'distill',
      course: 'Normal Course',
      courseUrl: SOURCE_URL,
      anchorSeconds: 0,
      png: TINY_PNG,
      width: 1,
      height: 1,
      audio: audioRel,
      audioWindowStart: 0,
      audioDurationSeconds: 5,
      durationSeconds: 5,
      transcriptSource: 'local-whisper',
      transcriptStatus: 'ok',
      transcriptTimeBase: 'window_relative',
      transcript: [{ time: 0.2, text: '正常倍速内容' }]
    });

    const built = buildPack(store.listAllWithMeta());
    expect(built.manifest.coverage.transcript.windows[0]).toMatchObject({
      playback_rate: 1,
      normalized: true,
      asr_normalized_to_1x: true,
      audio_duration_s: 5,
      video_span_s: 5
    });
    expect(built.manifest.coverage.transcript.has_speedup_chunks).toBe(false);
    expect(built.manifest.coverage.transcript.playback_rates).toEqual({ '1': 1 });
    expect(built.manifest.coverage.transcript.recorded_audio_s).toBe(5);

    const tasks = new TaskStore(path.join(root, 'tasks.sqlite'));
    cleanups.push(() => tasks.close());
    const task = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: SOURCE_URL,
      title: 'Projection Task',
      durationSeconds: 60,
      coverageNote: '已录制 8.36 秒 /path/to/secret/file.wav',
      audioRecordedSeconds: 8.36
    });
    const ctx = {
      appVersion: '0.7.10',
      platform: process.platform,
      probes: {
        ytDlp: () => ({ state: 'ready' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => ({
          state: 'configured',
          provider: 'local-whisper',
          effective_provider: 'local-whisper',
          mode: 'offline'
        })
      },
      plugins: { videoDistill: null, transcriber: null },
      taskStore: tasks,
      service: null,
      desk: null,
      notesVault: null,
      settings: () => ({
        distill: {},
        asr: { mode: 'offline', provider: 'local-whisper' }
      }),
      resolveCapabilities: () => []
    } satisfies VideoMcpContext;
    const projected = projectVideoTask(task, ctx);
    expect(projected.audio_recorded_seconds).toBe(8.36);
    expect(projected.coverage_note).toContain('已录制 8.36 秒');
    expect(projected.coverage_note).not.toContain('/path/to/secret/file.wav');
  });
});

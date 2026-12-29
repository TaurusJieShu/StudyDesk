import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNoteTools } from '../../scripts/notes-mcp-server.mjs';
import { isForbiddenArtifactPath } from '../../scripts/export-public-source.mjs';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import { deleteTaskFrame, settleTaskFrameFeedback } from '../../src/entities/store/taskInspector';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { createReceiver } from '../../src/main/receiver';
import {
  loadSettings,
  sanitizeSettings,
  saveSettingsWithResult,
  toPublicSettings
} from '../../src/main/settingsStore';
import { handleTasksAddFrame } from '../../src/main/main';
import {
  FrameFeedbackSettings,
  formatAgentLabelSummary
} from '../../src/renderer/src/modules/FrameFeedbackSettings';

vi.mock('electron', () => {
  const noop = () => undefined;
  return {
    app: {
      getAppPath: () => process.cwd(),
      getPath: () => os.tmpdir(),
      setPath: noop,
      setName: noop,
      commandLine: { appendSwitch: noop },
      requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => undefined),
      on: noop,
      quit: noop,
      exit: noop
    },
    BrowserWindow: class {},
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

const DAY = '2026-12-29';
const URL = 'https://www.bilibili.com/video/BV1synthetic?p=2';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function makePng(width = 12, height = 7, alpha = 255) {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data.set([12, 60, 128, alpha], offset);
  }
  return PNG.sync.write(png);
}

const PNG_BYTES = makePng();
let root: string;
let store: StudyStore;
let tasks: TaskStore;
let feedback: FrameFeedbackStore;
let vpmStore: VpmStore;
let receiver: Awaited<ReturnType<typeof createReceiver>> | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-feedback-'));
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
  await receiver?.close();
  receiver = undefined;
  feedback.close();
  vpmStore.close();
  tasks.close();
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function createTask(override: Partial<Parameters<TaskStore['createTask']>[0]> = {}) {
  return tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    day: DAY,
    sourceUrl: URL,
    title: 'SYNTHETIC_TITLE',
    course: 'SYNTHETIC_COURSE',
    durationSeconds: 120,
    ...override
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
    width: 12,
    height: 7,
    note: 'SYNTHETIC_PRIVATE_NOTE',
    transcript: [{ time: 1, text: 'SYNTHETIC_PRIVATE_TEXT' }],
    png: PNG_BYTES,
    ...override
  });
}

function remove(taskId: string, cardId: string) {
  return deleteTaskFrame(
    { store, tasks, frameFeedback: feedback, resolveAssetUrl: (rel) => rel },
    taskId,
    cardId
  );
}

function feedbackDb(readOnly = true) {
  return new DatabaseSync(path.join(feedback.directory, 'feedback.sqlite'), { readOnly });
}

function rows() {
  const db = feedbackDb();
  try {
    return db.prepare('SELECT * FROM samples ORDER BY timestamp_sec, rowid').all();
  } finally {
    db.close();
  }
}

function service(demoNotice?: string) {
  return new VpmService({
    store,
    vpmStore,
    frameFeedback: feedback,
    demoNotice,
    imageProcessor: nodeImageProcessor,
    getTask: (id) => tasks.getTask(id),
    baseUrl: () => 'http://127.0.0.1:1',
    exportRoot: path.join(root, 'artifacts')
  });
}

it('keeps hooks lazy while disabled, including successful deletion and settlement', () => {
  const task = createTask();
  const manual = save('manual_disabled', 2, { captureSource: 'manual-crop', track: 'manual' });
  const metadata = vi.fn(() => ({}));
  feedback.recordManualCapture(manual, manual.card.id, metadata);
  feedback.record('note_cited', () => {
    throw new Error('must not run');
  });
  const card = save('negative_disabled', 1, { taskId: task.id });
  save('kept_disabled', 3, { taskId: task.id });
  expect(remove(task.id, card.card.id).ok).toBe(true);
  tasks.updateTask({ id: task.id, status: 'distilled' });
  feedback.clear();
  expect(feedback.getStats()).toMatchObject({ total: 0, skippedCount: 0 });
  expect(metadata).not.toHaveBeenCalled();
  expect(fs.existsSync(feedback.directory)).toBe(false);
});

it('persists sanitized settings through YAML and rejects a stale concurrent patch', () => {
  const userData = path.join(root, 'user');
  expect(loadSettings(userData)).toMatchObject({
    frameFeedbackEnabled: false,
    frameFeedbackMaxMb: 500
  });
  expect(sanitizeSettings({ frameFeedbackEnabled: 'true', frameFeedbackMaxMb: 900 })).toMatchObject(
    {
      frameFeedbackEnabled: false,
      frameFeedbackMaxMb: 500
    }
  );
  expect(
    saveSettingsWithResult(userData, { frameFeedbackEnabled: true, frameFeedbackMaxMb: 1000 }).ok
  ).toBe(true);
  expect(loadSettings(userData)).toMatchObject({
    frameFeedbackEnabled: true,
    frameFeedbackMaxMb: 1000
  });
  expect(
    saveSettingsWithResult(userData, {
      frameFeedbackMaxMb: 300,
      expectedBase: { frameFeedbackMaxMb: 500 }
    }).conflicts
  ).toEqual([expect.objectContaining({ path: 'frameFeedbackMaxMb' })]);
});

it('writes the JPEG before deleting, keeps small images and flattens transparent pixels on white', () => {
  feedback.configure(true, 500);
  const task = createTask({ mediaKey: 'synthetic-video-key' });
  const saved = save('small_transparent', 1, { taskId: task.id, png: makePng(12, 7, 0) });
  const realDelete = store.deleteCard.bind(store);
  const spy = vi.spyOn(store, 'deleteCard').mockImplementation((...args) => {
    const imageDir = path.join(feedback.directory, 'images');
    const files = fs.readdirSync(imageDir);
    expect(files).toHaveLength(1);
    const decoded = jpeg.decode(fs.readFileSync(path.join(imageDir, files[0])));
    expect(decoded).toMatchObject({ width: 12, height: 7 });
    expect([...decoded.data.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
    expect(fs.existsSync(saved.imagePath)).toBe(true);
    expect(rows()).toHaveLength(0);
    return realDelete(...args);
  });
  expect(remove(task.id, saved.card.id).ok).toBe(true);
  expect(spy).toHaveBeenCalledOnce();
  expect(fs.existsSync(saved.imagePath)).toBe(false);
  expect(rows()).toMatchObject([
    {
      label: 0,
      label_kind: 'deleted_frame',
      orig_width: 12,
      saved_width: 12,
      card_key: hash(saved.card.id),
      video_group_id: hash('synthetic-video-key'),
      frame_index: 0,
      max_deleted_index: 0,
      task_deleted_count: 1
    }
  ]);
});

it('handles 50 deletes with bad, missing and unsupported images and settles against the original frame positions', () => {
  feedback.configure(true, 500);
  const task = createTask();
  const wide = makePng(1200, 600);
  const tall = makePng(100, 800);
  const frames = Array.from({ length: 53 }, (_, index) =>
    save(`batch_${index}`, index, {
      taskId: task.id,
      png: index === 1 ? wide : index === 2 ? tall : PNG_BYTES
    })
  );
  fs.writeFileSync(frames[3].imagePath, 'broken png');
  fs.writeFileSync(frames[4].imagePath, 'RIFF unsupported WEBP');
  fs.rmSync(frames[5].imagePath);
  const keep = new Set([0, 20, 52]);
  for (const [index, frame] of frames.entries()) {
    if (!keep.has(index)) expect(remove(task.id, frame.card.id).ok).toBe(true);
  }
  expect(feedback.getStats()).toMatchObject({ strongNegative: 47, skippedCount: 3 });
  expect(rows().find((row) => row.timestamp_sec === 1)).toMatchObject({
    saved_width: 640,
    saved_height: 320
  });
  expect(rows().find((row) => row.timestamp_sec === 2)).toMatchObject({
    saved_width: 80,
    saved_height: 640
  });
  expect(tasks.updateTask({ id: task.id, status: 'distilled' })?.status).toBe('distilled');
  tasks.updateTask({ id: task.id, status: 'distilled' });
  expect(rows().filter((row) => row.label_kind === 'reviewed_kept')).toMatchObject(
    [0, 20, 52].map((index) => ({
      frame_index: index,
      total_frames: 53,
      task_deleted_count: 50,
      max_deleted_index: 51,
      label: 0.7
    }))
  );
  expect(feedback.getStats()).toMatchObject({ total: 50, weakPositive: 3 });
}, 20_000);

it('never records a negative after a refused deletion, task removal, cancellation or archive', () => {
  feedback.configure(true, 500);
  const task = createTask();
  save('declined', 1, { taskId: task.id });
  const mocked = vi.spyOn(store, 'deleteCard').mockReturnValue(false);
  expect(remove(task.id, 'declined').ok).toBe(false);
  expect(rows()).toEqual([]);
  expect(fs.readdirSync(path.join(feedback.directory, 'images'))).toEqual([]);
  mocked.mockRestore();
  expect(store.archiveCard(DAY, 'declined')).toBe(true);
  tasks.updateTask({ id: task.id, status: 'cancelled' });
  expect(tasks.deleteTask(task.id)).toBe(true);
  expect(feedback.getStats()).toMatchObject({ strongNegative: 0, total: 0 });
});

it('captures unbound selection, explicit detail additions and extension manual captures while excluding replay and automatic backfill', () => {
  feedback.configure(true, 500);
  const task = createTask({ mediaKey: 'cross-day-media' });
  const selection = save('selection_card', 1, { captureSource: 'manual-crop', track: 'manual' });
  feedback.recordManualCapture(selection, selection.card.id, () => ({
    mediaKey: 'cross-day-media'
  }));
  expect(rows()[0]).toMatchObject({
    task_key: null,
    label_kind: 'manual_capture',
    capture_action: 'manual_selection',
    video_group_id: hash('cross-day-media')
  });
  store.setCardTaskId(DAY, selection.card.id, task.id);
  const added = handleTasksAddFrame(
    { store, tasks, frameFeedback: feedback },
    {
      taskId: task.id,
      anchorSeconds: 2,
      dataUrl: `data:image/png;base64,${PNG_BYTES.toString('base64')}`
    }
  );
  expect(added.ok).toBe(true);
  if (!added.ok) throw new Error(added.error);
  expect(store.readCardWithMeta(added.cardId)?.track).toBe('distill');
  const extension = save('chrome_manual', 3, {
    day: '2026-12-30',
    source: 'extension',
    captureSource: 'extension-capture',
    track: 'manual',
    courseUrl: URL + '&utm_source=noise&seek=7'
  });
  feedback.recordManualCapture(extension, extension.card.id);
  const replay = save('chrome_replayed_origin', 4, {
    source: 'extension',
    track: 'manual',
    captureSource: 'extension-capture'
  });
  feedback.recordManualCapture(replay, 'chrome_replayed_request');
  const automatic = save('chrome_auto', 5, {
    source: 'extension',
    captureSource: 'extension-auto'
  });
  const audio = save('chrome_audio', 6, {
    source: 'extension',
    captureSource: 'extension-audio',
    hasImage: false,
    audioOnly: true
  });
  const backfill = save('auto_backfill', 7, { taskId: task.id, captureSource: 'video-canvas' });
  for (const frame of [automatic, audio, backfill])
    feedback.recordManualCapture(frame, frame.card.id);
  expect(rows().map((row) => row.capture_action)).toEqual([
    'manual_selection',
    'manual_add_frame',
    'extension_capture'
  ]);
  tasks.updateTask({ id: task.id, status: 'distilled' });
  expect(rows()[0]).toMatchObject({ task_key: hash(task.id), label: 1 });
  expect(rows().at(-1)).toMatchObject({
    label_kind: 'unreviewed_kept',
    label: null,
    task_deleted_count: 0,
    max_deleted_index: null
  });
  expect(feedback.getStats()).toMatchObject({ strongPositive: 3, unreviewed: 2 });
});

it('upgrades real visual evidence and explicit note IDs through MCP while keeping demo and weaker signals out', async () => {
  feedback.configure(true, 500);
  const task = createTask();
  const given = save('evidence_card', 1, { taskId: task.id });
  const cited = save('cited_card', 2, { taskId: task.id, captureSource: 'manual-add-frame' });
  const viaArtifact = save('cited_artifact', 3, { taskId: task.id });
  const mcpVpm = service();
  const pack = mcpVpm.listPacks().packs[0].pack;
  const artifactAt = (t: number) =>
    (mcpVpm.getFrameAt({ pack, t, resolution: 160 }).meta.artifact as { id: string }).id;
  const evidenceArtifact = artifactAt(1);
  const articleArtifact = artifactAt(3);
  const evidence = { pack, start: 1, claim: 'SYNTHETIC_CLAIM', artifact_ids: [evidenceArtifact] };
  mcpVpm.recordEvidence({ ...evidence, assessment: 'unverified' });
  service('Local demo').recordEvidence({
    ...evidence,
    assessment: 'visual_supported',
    claim: 'Demo claim'
  });
  expect(feedback.getStats().total).toBe(0);
  mcpVpm.recordEvidence({ ...evidence, assessment: 'visual_supported' });
  expect(rows()[0]).toMatchObject({ card_key: hash(given.card.id), label_kind: 'evidence_used' });
  const notes = createNotesApi({
    store,
    frameFeedback: feedback,
    getTask: (id) => tasks.getTask(id),
    resolveArtifactCardId: (id) => vpmStore.getArtifact(id)?.cardId,
    vaultRoot: path.join(root, 'vault'),
    defaultDay: () => DAY,
    exportRoot: path.join(root, 'exports'),
    apiBase: () => receiver!.url
  });
  const token = 'local-synthetic-test-token';
  receiver = await createReceiver({
    token,
    port: 0,
    notes,
    onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
  });
  const mcp = createNoteTools({ apiUrl: receiver.url, token });
  expect(mcp.tools).toHaveLength(46);
  const write = (assetPath: string, ids = {}) =>
    mcp.callTool('write_note_asset', {
      subject: 'Synthetic',
      course: 'Course',
      assetPath,
      base64: PNG_BYTES.toString('base64'),
      ...ids
    });
  feedback.recordManualCapture(cited, cited.card.id);
  await write('anonymous.png');
  await write('wrong.png', { cardId: 'nonexistent' });
  await write('mismatched.png', { cardId: cited.card.id, artifactId: articleArtifact });
  expect(feedback.getStats().total).toBe(2);
  expect(rows()[1].label_kind).toBe('manual_capture');
  await write('known.png', { cardId: cited.card.id });
  await write('artifact.png', { artifactId: articleArtifact });
  expect(rows().map((row) => row.label_kind)).toEqual([
    'evidence_used',
    'note_cited',
    'note_cited'
  ]);
  expect(rows()[2].card_key).toBe(hash(viaArtifact.card.id));
  expect(remove(task.id, cited.card.id).ok).toBe(true);
  expect(rows()[1]).toMatchObject({ label_kind: 'deleted_frame', label: 0, had_conflict: 1 });
  tasks.updateTask({ id: task.id, status: 'distilled' });
  expect(rows().map((row) => row.label_kind)).toEqual([
    'evidence_used',
    'deleted_frame',
    'note_cited'
  ]);
});

it('evicts unreviewed samples first, then older samples, deleting the JPEGs', () => {
  feedback.configure(true, 2000);
  const older = save('evict_old', 1, { captureSource: 'manual-crop' });
  const newer = save('evict_new', 2, { captureSource: 'manual-crop' });
  const unreviewed = save('evict_unreviewed', 3);
  feedback.recordManualCapture(older, older.card.id);
  feedback.recordManualCapture(newer, newer.card.id);
  feedback.record('unreviewed_kept', () => ({
    card: unreviewed.card,
    imagePath: () => unreviewed.imagePath
  }));
  const db = feedbackDb(false);
  try {
    db.exec(
      "UPDATE samples SET image_bytes = 120 * 1024 * 1024, created_at = '2026-12-29T00:00:00Z'"
    );
    feedback.configure(true, 300);
    expect(rows().map((row) => row.card_key)).toEqual([hash(older.card.id), hash(newer.card.id)]);
    db.exec('UPDATE samples SET image_bytes = 160 * 1024 * 1024');
    feedback.configure(true, 500);
    feedback.configure(true, 300);
    expect(rows().map((row) => row.card_key)).toEqual([hash(newer.card.id)]);
    expect(fs.readdirSync(path.join(feedback.directory, 'images'))).toHaveLength(1);
  } finally {
    db.close();
  }
});

it('exports a self-contained UTF-8 dataset with anonymous grouping and clears library data', () => {
  feedback.configure(true, 500);
  const a = save('PRIVATE_CARD_ID', 1, {
    captureSource: 'manual-crop',
    courseUrl: URL + '&utm_source=SYNTHETIC_REF'
  });
  const b = save('other_day', 2, {
    day: '2026-12-30',
    captureSource: 'manual-crop',
    courseUrl: URL + '&t=11'
  });
  const c = save('missing_sample', 3, { captureSource: 'manual-crop' });
  for (const item of [a, b, c]) feedback.recordManualCapture(item, item.card.id);
  expect(feedback.getStats().videos).toBe(1);
  fs.rmSync(path.join(feedback.directory, String(rows()[2].image_rel_path)));
  const dest = path.join(root, '导出 课程', '样本数据');
  expect(feedback.exportDataset(dest)).toEqual({ count: 2, directory: dest });
  const jsonl = fs.readFileSync(path.join(dest, 'dataset.jsonl'), 'utf8');
  expect(jsonl).not.toMatch(/SYNTHETIC|PRIVATE_CARD_ID|https?:|\\\\|\bBV1synthetic\b/);
  for (const line of jsonl.trimEnd().split('\n')) {
    const item = JSON.parse(line);
    expect(item.imageRelPath).toMatch(/^images\/[0-9a-f-]+\.jpg$/);
    expect(item.videoGroupId).toEqual(hash(URL));
    const image = fs.readFileSync(path.join(dest, item.imageRelPath));
    expect(jpeg.decode(image)).toMatchObject({ width: 12, height: 7 });
    expect(image.includes(Buffer.from('Exif'))).toBe(false);
  }
  expect(JSON.parse(fs.readFileSync(path.join(dest, 'summary.json'), 'utf8'))).toMatchObject({
    total: 2,
    videos: 1
  });
  feedback.record('note_cited', () => {
    const invalid = save('invalid_image', 4, { png: Buffer.from('not an image') });
    return { card: invalid.card, imagePath: () => invalid.imagePath };
  });
  expect(feedback.getStats().skippedCount).toBe(1);
  feedback.clear();
  expect(feedback.getStats()).toMatchObject({ total: 0, skippedCount: 0, imageBytes: 0 });
  expect(fs.readdirSync(path.join(feedback.directory, 'images'))).toEqual([]);
  expect(fs.existsSync(path.join(dest, 'dataset.jsonl'))).toBe(true);
});

it('excludes runtime feedback and export data from public source on both path syntaxes', () => {
  expect(isForbiddenArtifactPath('resources/frame-feedback/images/private.jpg')).toBe(true);
  expect(isForbiddenArtifactPath(String.raw`resources\frame-feedback\images\private.jpg`)).toBe(
    true
  );
  expect(isForbiddenArtifactPath('resources/导出/dataset.jsonl')).toBe(true);
  expect(isForbiddenArtifactPath('resources/导出/summary.json')).toBe(true);
  expect(isForbiddenArtifactPath('src/entities/feedback/frameFeedbackStore.ts')).toBe(false);
});

it('renders the frame feedback controls with pressed pills and fixed-size action buttons', () => {
  const settings = toPublicSettings(loadSettings(root), path.join(root, 'vault'));
  const markup = renderToStaticMarkup(
    createElement(FrameFeedbackSettings, {
      settings,
      bridge: {
        getStats: vi.fn(),
        openDir: vi.fn(),
        exportDataset: vi.fn(),
        clear: vi.fn()
      },
      saving: false,
      onSave: vi.fn(),
      onToast: vi.fn()
    })
  );
  expect(markup).not.toMatch(/<(input|select)\b/);
  expect(markup).toContain('role="group" aria-label="收集有用帧样本"');
  expect(markup).toContain('role="group" aria-label="容量上限"');
  expect(markup).toMatch(/aria-pressed="true">500 MB<\/button>/);
  expect(
    markup.match(/class="stable-action-button has-spinner paper-button settings-inline-action/g)
  ).toHaveLength(3);
});

it('summarizes agent frame labels compactly without shifting layout', () => {
  expect(formatAgentLabelSummary({ agentUsefulCount: 0, agentUnnecessaryCount: 0 })).toBe(
    'Agent 标正 0 / 标废 0'
  );
  expect(formatAgentLabelSummary({ agentUsefulCount: 4, agentUnnecessaryCount: 2 })).toBe(
    'Agent 标正 4 / 标废 2'
  );
  const source = fs.readFileSync(
    'src/renderer/src/modules/FrameFeedbackSettings.tsx',
    'utf8'
  );
  expect(source).toContain('formatAgentLabelSummary(stats)');
  expect(source).toContain('settings-agent-label-summary');
});

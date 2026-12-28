import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSync } from 'esbuild';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault, hashVaultContent } from '../../src/entities/notes/notesVault';
import { packIdFor } from '../../src/entities/vpm/pack';
import { PipelineStore } from '../../src/entities/pipeline/pipelineStore';
import { defaultDraftsDir, readPrivateDraftPointer } from '../../src/plugins/video-distill/aiDraft';
import {
  readVaultPublishIntent,
  vaultPublishIntentPath
} from '../../src/plugins/video-distill/vaultPublishJournal';

const DAY = '2026-12-27';
const tempRoots: string[] = [];
let bundledWorkerPath: string | null = null;

afterAll(() => {
  if (bundledWorkerPath) {
    try {
      fs.rmSync(path.dirname(bundledWorkerPath), { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
  for (const root of tempRoots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function workerSource(rootDir: string): string {
  const imp = (rel: string): string => JSON.stringify(path.join(rootDir, rel));
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `import { TaskStore } from ${imp('src/core/taskStore.ts')};`,
    `import { createNotesApi } from ${imp('src/entities/notes/notesApi.ts')};`,
    `import { NotesVault } from ${imp('src/entities/notes/notesVault.ts')};`,
    `import { distillCompletionError } from ${imp('src/entities/notes/distillNote.ts')};`,
    `import { StudyStore } from ${imp('src/entities/store/studyStore.ts')};`,
    `import { AnnotationStore } from ${imp('src/core/annotationStore.ts')};`,
    `import { EventBus } from ${imp('src/core/eventBus.ts')};`,
    `import { PluginRouteRegistry } from ${imp('src/core/routeRegistry.ts')};`,
    `import { packIdFor } from ${imp('src/entities/vpm/pack.ts')};`,
    `import { VideoDistillServiceImpl } from ${imp('src/plugins/video-distill/service.ts')};`,
    `import { DistillPipelineService } from ${imp('src/plugins/video-distill/pipelineService.ts')};`,
    `import { defaultDraftsDir, readPrivateDraftPointer } from ${imp('src/plugins/video-distill/aiDraft.ts')};`,
    `import { createVaultPublishRecoveryHooks, readVaultPublishIntent } from ${imp('src/plugins/video-distill/vaultPublishJournal.ts')};`,
    "const DAY = '2026-12-27';",
    'const mode = process.argv[2];',
    'const root = process.argv[3];',
    "const outMarker = path.join(root, 'worker-events.jsonl');",
    'function logEvent(event, data = {}) {',
    "  fs.appendFileSync(outMarker, JSON.stringify({ event, ...data }) + '\\n');",
    '}',
    'function hardKill(label) {',
    "  logEvent('sigkill', { label });",
    '  try { fs.fsyncSync(1); } catch {}',
    "  process.kill(process.pid, 'SIGKILL');",
    "  throw new Error('unreachable');",
    '}',
    'async function main() {',
    "  const vaultRoot = path.join(root, 'vault');",
    "  const storeRoot = path.join(root, 'store');",
    '  const draftsDir = defaultDraftsDir(storeRoot);',
    '  fs.mkdirSync(storeRoot, { recursive: true });',
    '  const vault = new NotesVault(vaultRoot);',
    '  vault.init();',
    '  const studyStore = new StudyStore(storeRoot);',
    '  studyStore.init();',
    '  const tasks = new TaskStore(studyStore.dbPath);',
    '  tasks.init();',
    '  const annotations = new AnnotationStore(studyStore.dbPath);',
    '  annotations.init();',
    "  const storePath = path.join(root, 'pipelines.json');",
    "  if (mode === 'seed') {",
    "    const course = '崩溃恢复课程';",
    "    const sourceUrl = 'https://example.test/crash-task';",
    '    const packId = packIdFor(DAY, course, sourceUrl);',
    '    const created = tasks.createTask({',
    "      id: 'task_crash_p1', kind: 'manual_notes', status: 'ready_for_agent',",
    "      title: '崩溃恢复讲次', subject: '数学', course, lesson: '崩溃恢复讲次',",
    '      day: DAY, sourceUrl, packId, frameCount: 2, segmentCount: 3, hasAudio: false',
    '    });',
    '    studyStore.saveLessonNote({',
    '      courseUrl: sourceUrl, courseTitle: course, day: DAY,',
    "      markdown: '# 随堂笔记\\n\\n- 崩溃恢复测试要点'",
    '    });',
    "    logEvent('seeded', { taskId: created.id, packId });",
    '    tasks.close(); annotations.close(); studyStore.close();',
    '    return;',
    '  }',
    "  const seededRow = tasks.getTask('task_crash_p1');",
    '  const taskId = seededRow.id;',
    "  const notes = createNotesApi({ store: studyStore, vaultRoot, getTask: (id) => tasks.getTask(id), defaultDay: () => DAY, exportRoot: root, apiBase: () => 'http://127.0.0.1:1' });",
    '  const hooks = createVaultPublishRecoveryHooks({ draftsDir, vault });',
    '  const journalHooks = {',
    '    ...hooks,',
    '    preparePublishIntent: (intent) => {',
    '      hooks.preparePublishIntent(intent);',
    "      logEvent('intent-persisted', { ...intent });",
    "      if (mode === 'kill_after_intent') hardKill('after_intent');",
    '    },',
    '    recordPublishReceipt: (receipt) => {',
    '      hooks.recordPublishReceipt(receipt);',
    "      logEvent('receipt-persisted', { ...receipt });",
    "      if (mode === 'kill_after_receipt') hardKill('after_receipt');",
    '    }',
    '  };',
    "  const llmFile = path.join(root, 'fake-llm-counter');",
    "  const markdown = '# 崩溃恢复私有初稿\\n\\n- 核心要点一\\n- 核心要点二 [待证]\\n';",
    "  const llmCount = () => (fs.existsSync(llmFile) ? Number(fs.readFileSync(llmFile, 'utf8')) : 0);",
    '  const service = new VideoDistillServiceImpl({',
    '    generateAiDraft: async (task) => {',
    '      const n = llmCount() + 1;',
    '      fs.writeFileSync(llmFile, String(n));',
    "      logEvent('llm-called', { count: n });",
    "      return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-crash-llm', chars: markdown.length };",
    '    }',
    '  });',
    '  service.setContext({',
    '    userDataDir: root, vaultRoot, store: studyStore, tasks, annotations,',
    "    transcriber: { name: 'fake', detail: 'fake', transcribe: async () => ({ ok: true, segments: [] }) },",
    '    events: new EventBus(), routes: new PluginRouteRegistry(), getDay: () => DAY,',
    "    getReceiverUrl: () => 'http://127.0.0.1:1', log: () => undefined,",
    '    safeRun: async (_id, _label, fn) => fn()',
    '  });',
    "  if (mode === 'kill_after_vault_write' || mode === 'kill_before_exclusive_link') {",
    '    const origLink = fs.linkSync.bind(fs);',
    '    fs.linkSync = (src, dest) => {',
    "      const isNote = String(dest).endsWith('.md') && String(dest).includes('/notes/');",
    "      if (isNote && mode === 'kill_before_exclusive_link') hardKill('before_exclusive_link');",
    '      origLink(src, dest);',
    "      if (isNote) hardKill('after_vault_link_before_receipt');",
    '    };',
    '  }',
    "  if (mode === 'kill_after_vault_write_before_receipt') {",
    '    const rename = fs.renameSync;',
    '    fs.renameSync = (from, to) => {',
    "      if (String(to).endsWith('/publish-intents/' + taskId + '.json') && JSON.parse(fs.readFileSync(from, 'utf8')).receipt) hardKill('after_vault_write_before_receipt');",
    '      return rename(from, to);',
    '    };',
    '  }',
    '  const pipeline = new DistillPipelineService({',
    '    storePath,',
    '    engine: {',
    '      getTask: (id) => tasks.getTask(id),',
    '      getLlmStatus: () => ({ configured: true }),',
    '      findExistingVaultNote: (id) => vault.findDistillNote(id)?.relPath ?? null,',
    '      vaultTargetForTask: (task) => {',
    "        const relPath = vault.noteRelPath(task.subject || '未分类', task.course || '未命名课程', task.lesson || task.title || '未命名讲次', 'other');",
    "        return { relPath, exists: fs.existsSync(path.join(vaultRoot, ...relPath.split('/'))) };",
    '      },',
    '      transcribe: async () => ({ ok: true }),',
    '      generateAiDraft: (id, expectedPackId) => service.generateAiDraft(id, { expectedPackId }),',
    '      publishAiDraft: async (input) => {',
    '        const result = await service.publishAiDraft(input);',
    "        logEvent('service-publish-returned', { ok: result.ok, relPath: result.relPath ?? null });",
    '        return result;',
    '      },',
    '      markDistilled: (id, expectedPackId, expectedDraftHash) => {',
    "        logEvent('mark-distilled-called', { id, expectedPackId, expectedDraftHash });",
    "        if (mode === 'kill_before_mark') hardKill('before_mark_distilled');",
    '        const t = tasks.getTask(id);',
    "        if (!t) return { ok: false, error: '任务不存在' };",
    "        if (expectedPackId !== undefined && (t.packId ?? null) !== (expectedPackId ?? null)) return { ok: false, error: 'pack changed' };",
    '        const err = distillCompletionError(vault, t);',
    '        if (err) return { ok: false, error: err };',
    "        const updated = tasks.updateTask({ id, status: 'distilled', progress: 100 });",
    "        if (mode === 'kill_after_mark_before_run_save') hardKill('after_mark_before_run_save');",
    '        return { ok: true, task: updated ?? t };',
    '      },',
    '      readLatestDraft: async (id) => {',
    '        const draft = await service.readAiDraft(id);',
    '        return draft.ok && draft.requiresConfirm ? draft : null;',
    '      },',
    '      ...journalHooks',
    '    }',
    '  });',
    "  if (mode === 'manual_edit' || mode === 'mcp_edit') {",
    "    const write = mode === 'mcp_edit'",
    '      ? () => notes.writeNote({ subject: seededRow.subject, course: seededRow.course, lesson: seededRow.lesson, taskId, packId: seededRow.packId, body: markdown })',
    '      : async () => {',
    '          const draft = await service.readAiDraft(taskId);',
    '          return service.publishAiDraft({ taskId, expectedDraftHash: draft.draftHash, expectedDraftId: draft.draftId, expectedPackId: seededRow.packId });',
    '        };',
    "    if (mode === 'manual_edit') await service.generateAiDraft(taskId);",
    '    const first = await write();',
    '    const repeated = await write();',
    '    const receipt = readVaultPublishIntent(draftsDir, taskId)?.receipt;',
    '    const file = vault.validateNoteRelPath(first.relPath ?? first.path);',
    "    const edited = fs.readFileSync(file, 'utf8').replace('\\n---\\n', '\\nuser_label: changed\\n---\\n');",
    '    fs.writeFileSync(file, edited);',
    '    const again = await write();',
    '    const bypass = notes.writeNote({ subject: seededRow.subject, course: seededRow.course, lesson: seededRow.lesson, body: markdown, overwrite: true });',
    "    logEvent('edited', { first: first.ok, repeated: repeated.ok, again: again.ok, bypass: bypass.ok, sameReceipt: JSON.stringify(receipt) === JSON.stringify(readVaultPublishIntent(draftsDir, taskId)?.receipt), bytesPreserved: fs.readFileSync(file, 'utf8') === edited });",
    '    pipeline.dispose(); await service.dispose(); tasks.close(); annotations.close(); studyStore.close();',
    '    return;',
    '  }',
    "  if (mode.startsWith('fail_')) {",
    '    const rename = fs.renameSync;',
    '    const write = fs.writeFileSync;',
    '    const shouldFail = (payload) => {',
    "      if (mode === 'fail_initial_write' || mode === 'fail_initial_rename') return true;",
    '      const doc = JSON.parse(payload);',
    "      if (mode === 'fail_before_register') return doc.runs.some((r) => r.relPath && r.status === 'running');",
    "      if (mode === 'fail_draft_save') return doc.runs.some((r) => r.stepRuns.some((s) => s.kind === 'ai_draft' && s.status === 'succeeded'));",
    "      if (mode === 'fail_concurrent') return doc.runs.some((r) => r.taskId === taskId && r.status === 'succeeded');",
    "      return doc.runs.some((r) => r.status === 'succeeded');",
    '    };',
    '    const fault = () => Object.assign(new Error("synthetic disk failure"), { code: mode === "fail_initial_write" ? "EIO" : "ENOSPC" });',
    "    if (mode === 'fail_initial_write') {",
    '      const open = fs.openSync;',
    '      const targetFds = new Set();',
    '      fs.openSync = (name, ...args) => {',
    '        const fd = open(name, ...args);',
    "        if (typeof name === 'string' && path.basename(name).startsWith('.pipelines.json.tmp-')) targetFds.add(fd);",
    '        return fd;',
    '      };',
    '      fs.writeFileSync = (file, ...args) => {',
    '        if (targetFds.delete(file)) throw fault();',
    '        return write(file, ...args);',
    '      };',
    '    } else {',
    '      fs.renameSync = (from, to) => {',
    "        if (to === storePath && shouldFail(fs.readFileSync(from, 'utf8'))) throw fault();",
    '        return rename(from, to);',
    '      };',
    '    }',
    "    if (mode.startsWith('fail_initial')) {",
    '      const before = JSON.stringify(pipeline.getCatalogSnapshot());',
    "      const edited = pipeline.savePipeline({ name: 'Synthetic custom', steps: [{ kind: 'ai_draft', enabled: true }] });",
    "      logEvent('catalog-fault', { accepted: edited.ok, unchanged: before === JSON.stringify(pipeline.getCatalogSnapshot()) });",
    '    }',
    '  }',
    "  if (mode === 'resume_old_run') {",
    "    const doc = JSON.parse(fs.readFileSync(storePath, 'utf8'));",
    "    doc.runs.unshift({ ...doc.runs[0], id: 'different-run', draftHash: process.argv[4] === 'same_hash' ? doc.runs[0].draftHash : null });",
    '    fs.writeFileSync(storePath, JSON.stringify(doc));',
    '    const reload = new DistillPipelineService({ storePath, engine: pipeline.engine });',
    "    logEvent('done', { mode, result: await reload.retryRun('different-run') });",
    '    reload.dispose(); pipeline.dispose(); await service.dispose(); tasks.close(); annotations.close(); studyStore.close();',
    '    return;',
    '  }',
    "  if (mode === 'fail_concurrent') {",
    "    const other = tasks.createTask({ ...seededRow, id: 'other-task', lesson: '第二讲次', title: '第二讲次' });",
    '    const results = await Promise.all([taskId, other.id].map((id) =>',
    "      pipeline.startRun({ pipelineId: 'pipeline-write-vault', taskId: id })));",
    "    logEvent('concurrent', { results, statuses: [taskId, other.id].map((id) => tasks.getTask(id).status) });",
    '    pipeline.dispose(); await service.dispose(); tasks.close(); annotations.close(); studyStore.close();',
    '    return;',
    '  }',
    '  let result;',
    "  if (mode === 'run_initial' || mode.startsWith('kill_') || mode.startsWith('fail_')) {",
    "    result = await pipeline.startRun({ pipelineId: 'pipeline-write-vault', taskId });",
    '  } else {',
    "    const doc = JSON.parse(fs.readFileSync(storePath, 'utf8'));",
    '    result = await pipeline.retryRun(doc.runs.find((entry) => entry.taskId === taskId).id);',
    '  }',
    "  logEvent('done', { mode, result });",
    '  pipeline.dispose();',
    '  await service.dispose();',
    '  tasks.close(); annotations.close(); studyStore.close();',
    '}',
    'main().catch((error) => {',
    "  logEvent('fatal', { message: error instanceof Error ? error.message : String(error) });",
    '  process.exit(2);',
    '});'
  ].join('\n');
}

function getWorkerBundle(): string {
  if (bundledWorkerPath && fs.existsSync(bundledWorkerPath)) return bundledWorkerPath;
  const rootDir = path.resolve(__dirname, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-kimi-crash-worker-'));
  const entry = path.join(dir, 'worker.ts');
  const outfile = path.join(dir, 'worker.cjs');
  fs.writeFileSync(entry, workerSource(rootDir));
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    external: ['electron'],
    logLevel: 'silent'
  });

  bundledWorkerPath = outfile;
  return outfile;
}

function runWorker(
  mode: string,
  root: string,
  variant = ''
): {
  signal: string | null;
  status: number | null;
  events: Array<Record<string, unknown>>;
} {
  const workerPath = getWorkerBundle();
  const spawned = spawnSync(process.execPath, [workerPath, mode, root, variant], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8'
  });
  const eventsFile = path.join(root, 'worker-events.jsonl');
  const events = fs.existsSync(eventsFile)
    ? fs
        .readFileSync(eventsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
  return { signal: spawned.signal, status: spawned.status, events };
}

function seedWorkspace(prefix: string): string {
  const root = makeRoot(prefix);
  const seeded = runWorker('seed', root);
  expect(seeded.status, JSON.stringify(seeded.events)).toBe(0);
  return root;
}

describe('SOL #3 durable intent/receipt crash recovery at every persistence boundary', () => {
  it('registers the exclusive write by its original generation after a newer private draft', () => {
    const root = seedWorkspace('studydesk-new-draft-after-link-');
    const first = runWorker('kill_after_vault_write_before_receipt', root);
    expect(first.signal, JSON.stringify(first.events)).toBe('SIGKILL');
    const draftsDir = defaultDraftsDir(path.join(root, 'store'));
    const intent = readVaultPublishIntent(draftsDir, 'task_crash_p1')!;
    expect(intent.generationSeq).toBeGreaterThan(0);
    expect(intent.receipt).toBeUndefined();
    const pointerPath = path.join(draftsDir, 'task_crash_p1.latest.json');
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    // A newer pointer cannot establish or replace the provenance of this file.
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({ ...pointer, draftGenerationSeq: intent.generationSeq + 1 })
    );
    const vault = new NotesVault(path.join(root, 'vault'));
    const file = vault.validateNoteRelPath(intent.relPath);
    const before = fs.readFileSync(file);
    const retry = runWorker('resume', root);
    expect(retry.status, JSON.stringify(retry.events)).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({
      ok: true,
      run: { status: 'succeeded', id: intent.runId }
    });
    const retryEvents = retry.events.slice(first.events.length);
    expect(retryEvents.find((event) => event.event === 'receipt-persisted')).toMatchObject({
      generationSeq: intent.generationSeq
    });
    expect(
      retryEvents.some(
        (event) => event.event === 'llm-called' || event.event === 'service-publish-returned'
      )
    ).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(vault.listNotes()).toHaveLength(1);
  });

  it('kill AFTER intent persisted but BEFORE Vault file exists: retry writes once, never auto-marks an empty target', () => {
    const root = seedWorkspace('studydesk-crash-intent-');
    const first = runWorker('kill_after_intent', root);
    expect(first.signal).toBe('SIGKILL');
    expect(
      fs.existsSync(
        vaultPublishIntentPath(defaultDraftsDir(path.join(root, 'store')), 'task_crash_p1')
      )
    ).toBe(true);
    expect(new NotesVault(path.join(root, 'vault')).listNotes()).toHaveLength(0);

    const resumed = runWorker('resume', root);
    expect(resumed.status, JSON.stringify(resumed.events)).toBe(0);
    const done = resumed.events.find((e) => e.event === 'done') as
      { result?: { ok?: boolean } } | undefined;
    expect(done?.result?.ok).toBe(true);
    expect(new NotesVault(path.join(root, 'vault')).listNotes()).toHaveLength(1);
    const task = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    expect(task.getTask('task_crash_p1')?.status).toBe('distilled');
    task.close();
    expect(
      fs.existsSync(
        vaultPublishIntentPath(defaultDraftsDir(path.join(root, 'store')), 'task_crash_p1')
      )
    ).toBe(false);
  });

  it('retries a process killed after the staging proof but before the exclusive link', () => {
    const root = seedWorkspace('studydesk-armed-no-link-');
    const initial = runWorker('kill_before_exclusive_link', root);
    expect(initial.signal).toBe('SIGKILL');
    const vault = new NotesVault(path.join(root, 'vault'));
    const intent = readVaultPublishIntent(
      defaultDraftsDir(path.join(root, 'store')),
      'task_crash_p1'
    );
    expect(intent?.proof).toBeDefined();
    const staging = path.join(
      path.dirname(vault.validateNoteRelPath(intent!.relPath)),
      intent!.proof!.tempName
    );
    expect(fs.existsSync(staging)).toBe(true);
    expect(vault.listNotes()).toHaveLength(0);

    const retry = runWorker('resume', root);
    expect(retry.status, JSON.stringify(retry.events)).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({ ok: true });
    expect(retry.events.filter((event) => event.event === 'llm-called')).toHaveLength(1);
    expect(fs.existsSync(staging)).toBe(false);
    expect(vault.listNotes()).toHaveLength(1);
  });

  for (const killMode of [
    'kill_after_vault_write',
    'kill_after_vault_write_before_receipt',
    'kill_after_receipt',
    'kill_before_mark'
  ] as const) {
    it(`${killMode}: Vault exists while task not distilled -> only completes registration (no LLM, no publish, no overwrite)`, () => {
      const root = seedWorkspace(`studydesk-crash-${killMode}-`);
      const first = runWorker(killMode, root);
      expect(first.signal).toBe('SIGKILL');

      const vault = new NotesVault(path.join(root, 'vault'));
      const notes = vault.listNotes();
      expect(notes).toHaveLength(1);
      const noteAbs = path.join(vault.root, ...notes[0]!.relPath.split('/'));
      const bytesAfterCrash = fs.readFileSync(noteAbs);

      const taskBefore = new TaskStore(path.join(root, 'store', 'studydesk.db'));
      expect(taskBefore.getTask('task_crash_p1')?.status).toBe('ready_for_agent');
      taskBefore.close();

      const resumed = runWorker('resume', root);
      expect(resumed.status, JSON.stringify(resumed.events)).toBe(0);
      const done = resumed.events.find((e) => e.event === 'done') as
        { result?: { ok?: boolean } } | undefined;
      expect(done?.result?.ok, JSON.stringify(resumed.events)).toBe(true);

      const resumeEvents = resumed.events.slice(resumedFirstEventIndex(first.events));
      expect(resumeEvents.filter((e) => e.event === 'llm-called')).toHaveLength(0);
      expect(resumeEvents.filter((e) => e.event === 'service-publish-returned')).toHaveLength(0);
      expect(resumeEvents.filter((e) => e.event === 'mark-distilled-called')).toHaveLength(1);
      expect(fs.readFileSync(noteAbs).equals(bytesAfterCrash)).toBe(true);

      const taskAfter = new TaskStore(path.join(root, 'store', 'studydesk.db'));
      expect(taskAfter.getTask('task_crash_p1')?.status).toBe('distilled');
      taskAfter.close();
      expect(vault.listNotes()).toHaveLength(1);
    });
  }

  it('kill AFTER markDistilled succeeded but BEFORE run-finished persisted: retry converges run state idempotently', () => {
    const root = seedWorkspace('studydesk-crash-after-mark-');
    const first = runWorker('kill_after_mark_before_run_save', root);
    expect(first.signal).toBe('SIGKILL');

    const vault = new NotesVault(path.join(root, 'vault'));
    const notes = vault.listNotes();
    expect(notes).toHaveLength(1);
    const noteAbs = path.join(vault.root, ...notes[0]!.relPath.split('/'));
    const originalBytes = fs.readFileSync(noteAbs);

    const tasksBefore = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    expect(tasksBefore.getTask('task_crash_p1')?.status).toBe('distilled');
    tasksBefore.close();
    const catalogOnDisk = JSON.parse(fs.readFileSync(path.join(root, 'pipelines.json'), 'utf8'));
    expect(catalogOnDisk.runs[0].status).toBe('running');

    const resumed = runWorker('resume', root);
    expect(resumed.status, JSON.stringify(resumed.events)).toBe(0);
    const resumeEvents = resumed.events.slice(resumedFirstEventIndex(first.events));
    const doneResult = resumeEvents.find((e) => e.event === 'done') as
      { result?: { ok?: boolean; error?: string } } | undefined;
    expect(doneResult?.result?.ok, JSON.stringify(doneResult)).toBe(true);
    expect(resumeEvents.filter((e) => e.event === 'llm-called')).toHaveLength(0);
    expect(resumeEvents.filter((e) => e.event === 'mark-distilled-called')).toHaveLength(0);
    expect(fs.readFileSync(noteAbs).equals(originalBytes)).toBe(true);
    const catalogAfter = JSON.parse(fs.readFileSync(path.join(root, 'pipelines.json'), 'utf8'));
    expect(catalogAfter.runs[0].status).toBe('succeeded');
  });

  it('user edited Vault note while crashed: retry refuses to overwrite and refuses to mark distilled', () => {
    const root = seedWorkspace('studydesk-crash-user-edit-');
    expect(runWorker('kill_after_receipt', root).signal).toBe('SIGKILL');
    const vault = new NotesVault(path.join(root, 'vault'));
    const [note] = vault.listNotes();
    const noteAbs = path.join(vault.root, ...note!.relPath.split('/'));
    const userEdited = `${fs.readFileSync(noteAbs, 'utf8')}\n用户在应用崩溃期间修改了这段笔记。\n`;
    fs.writeFileSync(noteAbs, userEdited, 'utf8');

    const resumed = runWorker('resume', root);
    expect(resumed.status, JSON.stringify(resumed.events)).toBe(0);
    const done = resumed.events.find((e) => e.event === 'done') as
      { result?: { ok?: boolean; error?: string } } | undefined;
    expect(done?.result?.ok).toBe(false);
    expect(done?.result?.error ?? '').toContain('正文已被修改');
    expect(fs.readFileSync(noteAbs, 'utf8')).toBe(userEdited);
    const tasks = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    expect(tasks.getTask('task_crash_p1')?.status).toBe('ready_for_agent');
    tasks.close();
  });

  it('rejects a matching external note created after intent before the exclusive link', () => {
    const root = seedWorkspace('studydesk-crash-external-');
    expect(runWorker('kill_after_intent', root).signal).toBe('SIGKILL');
    const vault = new NotesVault(path.join(root, 'vault'));
    const task = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    const existing = task.getTask('task_crash_p1')!;
    task.close();
    const note = vault.writeNote({
      subject: existing.subject,
      course: existing.course,
      lesson: existing.lesson,
      body: '# 崩溃恢复私有初稿\n\n- 核心要点一\n- 核心要点二 [待证]\n',
      extraFrontmatter: { distill_task_id: existing.id, distill_pack_id: existing.packId! }
    });
    expect(note.ok).toBe(true);
    const file = vault.validateNoteRelPath(note.path!);
    const before = fs.readFileSync(file);
    const retry = runWorker('resume', root);
    expect(retry.status).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({ ok: false });
    expect(fs.readFileSync(file)).toEqual(before);
    const after = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    expect(after.getTask(existing.id)?.status).toBe('ready_for_agent');
    after.close();
  });

  it('rejects a byte-identical replacement before the receipt is persisted', () => {
    const root = seedWorkspace('studydesk-identical-replacement-');
    expect(runWorker('kill_after_vault_write', root).signal).toBe('SIGKILL');
    const vault = new NotesVault(path.join(root, 'vault'));
    const [note] = vault.listNotes();
    const file = vault.validateNoteRelPath(note!.relPath);
    const bytes = fs.readFileSync(file);
    const inode = fs.statSync(file).ino;
    fs.unlinkSync(file);
    fs.writeFileSync(file, bytes);
    expect(fs.statSync(file).ino).not.toBe(inode);
    const retry = runWorker('resume', root);
    expect(retry.status).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({ ok: false });
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('keeps the completed private draft if saving its pipeline checkpoint fails', () => {
    const root = seedWorkspace('studydesk-draft-persist-');
    const first = runWorker('fail_draft_save', root);
    expect(first.status).toBe(0);
    expect(first.events.at(-1)?.result).toMatchObject({
      ok: false,
      run: { status: 'interrupted' }
    });
    const vault = new NotesVault(path.join(root, 'vault'));
    expect(vault.listNotes()).toHaveLength(0);
    const pointer = readPrivateDraftPointer(
      defaultDraftsDir(path.join(root, 'store')),
      'task_crash_p1'
    );
    expect(pointer?.draftId).toBeTruthy();
    expect(pointer?.draftGenerationSeq).toBeGreaterThan(0);
    const reloaded = new PipelineStore(path.join(root, 'pipelines.json')).load().document.runs[0];
    expect(reloaded?.stepRuns.find((step) => step.kind === 'ai_draft')).toMatchObject({
      draftId: pointer!.draftId,
      draftGenerationSeq: pointer!.draftGenerationSeq,
      status: 'succeeded'
    });
    const retry = runWorker('resume', root);
    expect(retry.status, JSON.stringify(retry.events)).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({ ok: true });
    expect(retry.events.filter((event) => event.event === 'llm-called')).toHaveLength(1);
    expect(vault.listNotes()).toHaveLength(1);
  });

  it('preserves the other task when one concurrent run cannot save its terminal state', () => {
    const root = seedWorkspace('studydesk-concurrent-persist-');
    const first = runWorker('fail_concurrent', root);
    expect(first.status, JSON.stringify(first.events)).toBe(0);
    expect(first.events.at(-1)).toMatchObject({
      results: [
        { ok: false, run: { status: 'interrupted' } },
        { ok: true, run: { status: 'succeeded' } }
      ],
      statuses: ['distilled', 'distilled']
    });
    const retry = runWorker('resume', root);
    expect(retry.status, JSON.stringify(retry.events)).toBe(0);
    expect(retry.events.at(-1)?.result).toMatchObject({ ok: true });
    expect(retry.events.filter((event) => event.event === 'llm-called')).toHaveLength(2);
    expect(retry.events.filter((event) => event.event === 'mark-distilled-called')).toHaveLength(2);
    expect(new NotesVault(path.join(root, 'vault')).listNotes()).toHaveLength(2);
    const persisted = new PipelineStore(path.join(root, 'pipelines.json')).load().document;
    expect(persisted.runs.map((entry) => entry.status)).toEqual(['succeeded', 'succeeded']);
  });

  it.each(['manual_edit', 'mcp_edit'])(
    '%s preserves a frontmatter edit and the original receipt',
    (mode) => {
      const root = seedWorkspace(`studydesk-${mode}-`);
      const child = runWorker(mode, root);
      expect(child.status, JSON.stringify(child.events)).toBe(0);
      expect(child.events.at(-1)).toMatchObject({
        event: 'edited',
        first: true,
        repeated: true,
        again: false,
        bypass: false,
        sameReceipt: true,
        bytesPreserved: true
      });
    }
  );

  it.each(['', 'same_hash'])(
    'rejects a different run even with an absent or identical hash (%s)',
    (variant) => {
      const root = seedWorkspace('studydesk-other-run-');
      expect(runWorker('kill_after_receipt', root).signal).toBe('SIGKILL');
      const other = runWorker('resume_old_run', root, variant);
      expect(other.status, JSON.stringify(other.events)).toBe(0);
      expect(other.events.at(-1)?.result).toMatchObject({ ok: false });
    }
  );

  it.each(['fail_initial_write', 'fail_initial_rename'])(
    '%s rolls back the catalog and starts no side effects',
    (mode) => {
      const root = seedWorkspace('studydesk-initial-save-');
      const child = runWorker(mode, root);
      expect(child.status, JSON.stringify(child.events)).toBe(0);
      expect(child.events.find((event) => event.event === 'catalog-fault')).toMatchObject({
        accepted: false,
        unchanged: true
      });
      expect(child.events.at(-1)?.result).toMatchObject({ ok: false });
      expect(
        child.events.some(
          (event) => event.event === 'llm-called' || event.event === 'mark-distilled-called'
        )
      ).toBe(false);
      expect(new NotesVault(path.join(root, 'vault')).listNotes()).toHaveLength(0);
    }
  );

  it.each(['fail_before_register', 'fail_after_register'])(
    '%s recovers after process restart with no second write or draft',
    (mode) => {
      const root = seedWorkspace('studydesk-after-vault-save-');
      const child = runWorker(mode, root);
      expect(child.status, JSON.stringify(child.events)).toBe(0);
      expect(child.events.at(-1)?.result).toMatchObject({
        ok: false,
        run: { status: 'interrupted' }
      });
      expect(
        readVaultPublishIntent(defaultDraftsDir(path.join(root, 'store')), 'task_crash_p1')?.receipt
      ).toBeDefined();
      const vault = new NotesVault(path.join(root, 'vault'));
      const [note] = vault.listNotes();
      const file = vault.validateNoteRelPath(note!.relPath);
      const before = fs.readFileSync(file);
      const retry = runWorker('resume', root);
      expect(retry.status, JSON.stringify(retry.events)).toBe(0);
      expect(retry.events.at(-1)?.result).toMatchObject({ ok: true, run: { status: 'succeeded' } });
      const retryEvents = retry.events.slice(child.events.length);
      expect(retryEvents.filter((event) => event.event === 'mark-distilled-called')).toHaveLength(
        mode === 'fail_before_register' ? 1 : 0
      );
      expect(
        retryEvents.some(
          (event) => event.event === 'llm-called' || event.event === 'service-publish-returned'
        )
      ).toBe(false);
      expect(fs.readFileSync(file)).toEqual(before);
      expect(vault.listNotes()).toHaveLength(1);
    }
  );

  it('note without intent/receipt still hits existing_note and is never auto-marked distilled (SOL baseline test)', () => {
    const root = seedWorkspace('studydesk-no-intent-');
    const tasks = new TaskStore(path.join(root, 'store', 'studydesk.db'));
    const t = tasks.getTask('task_crash_p1')!;
    new NotesVault(path.join(root, 'vault')).writeNote({
      subject: t.subject,
      course: t.course,
      lesson: t.lesson,
      kind: 'other',
      body: '# 外部 Agent 写的笔记\n\n内容完整但与流水线无关。\n',
      organizedBy: 'agent',
      extraFrontmatter: { distill_task_id: t.id, distill_pack_id: t.packId ?? '' }
    });
    const store = new PipelineStore(path.join(root, 'pipelines.json'));
    const doc = store.load().document;
    const now = new Date().toISOString();
    store.save({
      ...doc,
      runs: [
        {
          id: 'prun_no_intent',
          pipelineId: 'pipeline-write-vault',
          pipelineName: '一键成品 · 写入 Vault',
          steps: [
            { kind: 'transcribe', enabled: true },
            { kind: 'ai_draft', enabled: true },
            { kind: 'write_vault', enabled: true }
          ],
          taskId: t.id,
          taskTitle: t.title,
          packId: t.packId,
          status: 'running',
          currentStepIndex: 1,
          stepRuns: [
            { index: 0, kind: 'transcribe', status: 'skipped' },
            { index: 1, kind: 'ai_draft', status: 'running' },
            { index: 2, kind: 'write_vault', status: 'pending' }
          ],
          draftHash: null,
          relPath: null,
          error: null,
          createdAt: now,
          startedAt: now,
          finishedAt: null,
          updatedAt: now,
          retryOf: null
        }
      ]
    });
    tasks.close();
    const resumed = runWorker('resume', root);
    expect(resumed.status).toBe(0);
    const done = resumed.events.find((e) => e.event === 'done') as
      { result?: { ok?: boolean; error?: string } } | undefined;
    expect(done?.result?.ok).toBe(false);
    expect(done?.result?.error ?? '').toContain('已有 Vault 成品笔记');
  });
});

function resumedFirstEventIndex(beforeEvents: Array<Record<string, unknown>>): number {
  return beforeEvents.length;
}

describe('SOL #1 multi-connection / cross-window generation sequence CAS', () => {
  it('two separate TaskStore connections on the same DB never let a late generation overwrite a newer one', () => {
    const root = makeRoot('studydesk-cas-multi-conn-');
    const dbPath = path.join(root, 'studydesk.db');
    const storeA = new TaskStore(dbPath);
    storeA.init();
    const storeB = new TaskStore(dbPath);
    storeB.init();
    try {
      const packA = packIdFor(DAY, 'CAS 课程', 'https://example.test/cas');
      const t = storeA.createTask({
        id: 'task_cas',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'CAS',
        subject: '数学',
        course: 'CAS 课程',
        lesson: 'CAS',
        day: DAY,
        packId: packA
      });
      expect(t.draftGenerationSeq).toBe(0);

      const seqA = storeA.claimDraftGenerationSeq(t.id, packA)!;
      const seqB = storeB.claimDraftGenerationSeq(t.id, packA)!;
      expect(seqA).toBe(1);
      expect(seqB).toBe(2);

      expect(
        storeB.updateDraftPointerIfCurrent({
          id: t.id,
          expectedPackId: packA,
          expectedGenerationSeq: seqB,
          aiDraftPath: '/tmp/B.md',
          aiDraftModel: 'm',
          aiDraftAt: '2026-12-27T00:00:01Z'
        })
      ).toBe(true);
      expect(
        storeA.updateDraftPointerIfCurrent({
          id: t.id,
          expectedPackId: packA,
          expectedGenerationSeq: seqA,
          aiDraftPath: '/tmp/A.md',
          aiDraftModel: 'm',
          aiDraftAt: '2026-12-27T00:00:02Z'
        })
      ).toBe(false);
      expect(storeA.getTask(t.id)?.aiDraftPath).toBe('/tmp/B.md');

      storeA.updateTask({ id: t.id, packId: 'pack-rebound' });
      expect(
        storeB.updateDraftPointerIfCurrent({
          id: t.id,
          expectedPackId: packA,
          expectedGenerationSeq: seqB,
          aiDraftPath: '/tmp/stale-pack.md',
          aiDraftModel: 'm',
          aiDraftAt: '2026-12-27T00:00:03Z'
        })
      ).toBe(false);
      expect(storeB.getTask(t.id)?.packId).toBe('pack-rebound');
      expect(storeB.getTask(t.id)?.aiDraftPath).toBeNull();
      expect(hashVaultContent('正文')).toHaveLength(64);
    } finally {
      storeA.close();
      storeB.close();
    }
  });
});

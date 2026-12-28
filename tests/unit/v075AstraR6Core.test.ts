import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateTaskRecordInput } from '../../src/core/contracts';
import { TaskStore } from '../../src/core/taskStore';
import type { CardRecord } from '../../src/entities/card/model';
import { writeCourseMoc } from '../../src/entities/notes/courseMoc';
import { createNotesApi, type NotesApi } from '../../src/entities/notes/notesApi';
import {
  deleteTaskFrame,
  resolveTaskCards,
  type TaskInspectorDeps
} from '../../src/entities/store/taskInspector';
import {
  StudyStore,
  type CardWithMeta,
  type SaveCardInput
} from '../../src/entities/store/studyStore';
import { buildPack } from '../../src/entities/vpm/pack';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-25';
const VAULT_SUBJECT = '数据结构';
const VAULT_COURSE = '树与二叉树';
const VAULT_COURSE_REL = `notes/${VAULT_SUBJECT}/${VAULT_COURSE}`;
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

function makeTmpRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makePackCard(
  overrides: Partial<CardWithMeta> & { id: string; anchorSeconds: number }
): CardWithMeta {
  const anchor = Math.max(0, Math.floor(overrides.anchorSeconds));
  return {
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: 'Calculus',
    courseUrl: 'https://example.test/astra-r6/course',
    anchor: `${Math.floor(anchor / 60)}:${String(anchor % 60).padStart(2, '0')}`,
    anchorSeconds: anchor,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 320,
    height: 180,
    note: '',
    durationSeconds: 300,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: 'whisper-cli · test',
    ...overrides
  };
}

describe('v0.7.5 Astra R6 P0-5: cross-task URL-less same-name delete guard', () => {
  function createInspectorEnv(): {
    store: StudyStore;
    tasks: TaskStore;
    deps: TaskInspectorDeps;
    addCard: (overrides?: Partial<SaveCardInput>) => CardRecord;
    createTask: (id: string, overrides?: Partial<CreateTaskRecordInput>) => DistillTask;
  } {
    const root = makeTmpRoot('studydesk-astra-r6-p05-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    cleanups.push(() => {
      tasks.close();
      store.close();
    });
    const deps: TaskInspectorDeps = {
      store,
      tasks,
      resolveAssetUrl: (rel) => `studydesk-asset://store/${rel}`
    };
    let sequence = 0;
    const addCard = (overrides: Partial<SaveCardInput> = {}): CardRecord => {
      sequence += 1;
      const id = overrides.id ?? `astra_r6_card_${sequence}`;
      return store.saveCard({
        id,
        day: DAY,
        created: `2026-12-25T09:00:${String(sequence).padStart(2, '0')}.000+08:00`,
        source: 'webview',
        track: 'manual',
        course: '绪论',
        courseUrl: '',
        anchorSeconds: sequence * 5,
        width: 96,
        height: 54,
        png: Buffer.from(`png-${id}`),
        ...overrides
      }).card;
    };
    const createTask = (id: string, overrides: Partial<CreateTaskRecordInput> = {}): DistillTask =>
      tasks.createTask({
        id,
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '绪论',
        subject: '数学',
        course: '数学',
        lesson: '绪论',
        sourceUrl: '',
        day: DAY,
        progress: 100,
        progressLabel: '已就绪',
        frameCount: 0,
        segmentCount: 0,
        durationSeconds: 600,
        coverageNote: '',
        ...overrides
      });
    return { store, tasks, deps, addCard, createTask };
  }

  it('refuses deleting an ambiguous URL-less same-name card from either sibling task and preserves row, image and audio', () => {
    const env = createInspectorEnv();
    const task1 = env.createTask('task_r6_intro_1');
    const task2 = env.createTask('task_r6_intro_2');
    const cardId = 'ambiguous_intro_card';
    const audioRel = env.store.writeAudio(DAY, cardId, Buffer.from('RIFF-ambiguous-audio'));
    const card = env.addCard({
      id: cardId,
      course: ' 绪论 ',
      courseUrl: '',
      audio: audioRel,
      transcript: [{ time: 1, text: '绪论原话' }]
    });
    const imageAbs = env.store.resolveAsset(card.image);
    const audioAbs = env.store.resolveAsset(audioRel);
    const imageBefore = fs.readFileSync(imageAbs);
    const audioBefore = fs.readFileSync(audioAbs);

    const dayCards = env.store.listDay(DAY);
    expect(resolveTaskCards(task1, dayCards).map((item) => item.id)).toContain(cardId);
    expect(resolveTaskCards(task2, dayCards).map((item) => item.id)).toContain(cardId);

    const deleteSpy = vi.spyOn(env.store, 'deleteCard');
    for (const task of [task1, task2]) {
      const result = deleteTaskFrame(env.deps, task.id, cardId);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('多个同名任务');
      expect(result.error).toContain('歧义');
      expect(result.error).toContain('拒绝删除');
      expect(result.remainingFrames).toBe(1);
    }

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(env.store.readCard(DAY, cardId)).not.toBeNull();
    expect(fs.readFileSync(imageAbs)).toEqual(imageBefore);
    expect(fs.readFileSync(audioAbs)).toEqual(audioBefore);
    expect(env.tasks.getTask(task1.id)?.frameCount).toBe(0);
    expect(env.tasks.getTask(task2.id)?.frameCount).toBe(0);
  });

  it('refuses deleting an ambiguous URL-less same-name unowned card from either a normal or a cancelled sibling', () => {
    const env = createInspectorEnv();
    const normalTask = env.createTask('task_r7_intro_normal');
    const cancelledTask = env.createTask('task_r7_intro_cancelled', { status: 'cancelled' });
    const cardId = 'ambiguous_cancelled_sibling_card';
    const audioRel = env.store.writeAudio(DAY, cardId, Buffer.from('RIFF-cancelled-sibling-audio'));
    const card = env.addCard({
      id: cardId,
      course: '绪论',
      courseUrl: '',
      audio: audioRel
    });
    const imageAbs = env.store.resolveAsset(card.image);
    const audioAbs = env.store.resolveAsset(audioRel);
    const imageBefore = fs.readFileSync(imageAbs);
    const audioBefore = fs.readFileSync(audioAbs);

    const dayCards = env.store.listDay(DAY);
    expect(resolveTaskCards(normalTask, dayCards).map((item) => item.id)).toContain(cardId);
    expect(resolveTaskCards(cancelledTask, dayCards).map((item) => item.id)).toContain(cardId);

    const deleteSpy = vi.spyOn(env.store, 'deleteCard');
    for (const task of [normalTask, cancelledTask]) {
      const result = deleteTaskFrame(env.deps, task.id, cardId);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('多个同名任务');
      expect(result.error).toContain('歧义');
      expect(result.error).toContain('拒绝删除');
      expect(result.remainingFrames).toBe(1);
    }

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(env.store.readCard(DAY, cardId)).not.toBeNull();
    expect(fs.readFileSync(imageAbs)).toEqual(imageBefore);
    expect(fs.readFileSync(audioAbs)).toEqual(audioBefore);
    expect(env.tasks.getTask(normalTask.id)?.frameCount).toBe(0);
    expect(env.tasks.getTask(cancelledTask.id)?.frameCount).toBe(0);
  });

  it('keeps explicit taskId ownership deletable from the owner even with a same-name cancelled sibling', () => {
    const env = createInspectorEnv();
    const ownerTask = env.createTask('task_r7_owned_owner');
    const cancelledSibling = env.createTask('task_r7_owned_cancelled', { status: 'cancelled' });
    const cardId = 'explicit_owned_with_cancelled_sibling';
    const audioRel = env.store.writeAudio(DAY, cardId, Buffer.from('RIFF-owned-against-cancelled'));
    const card = env.addCard({
      id: cardId,
      taskId: ownerTask.id,
      course: '绪论',
      courseUrl: '',
      audio: audioRel
    });
    const imageAbs = env.store.resolveAsset(card.image);
    const audioAbs = env.store.resolveAsset(audioRel);

    const fromCancelled = deleteTaskFrame(env.deps, cancelledSibling.id, cardId);
    expect(fromCancelled.ok).toBe(false);
    expect(env.store.readCard(DAY, cardId)).not.toBeNull();
    expect(fs.existsSync(imageAbs)).toBe(true);
    expect(fs.existsSync(audioAbs)).toBe(true);

    const fromOwner = deleteTaskFrame(env.deps, ownerTask.id, cardId);
    expect(fromOwner.ok).toBe(true);
    expect(fromOwner.remainingFrames).toBe(0);
    expect(env.store.readCard(DAY, cardId)).toBeNull();
    expect(fs.existsSync(imageAbs)).toBe(false);
    expect(fs.existsSync(audioAbs)).toBe(false);
  });

  it('allows deleting a uniquely matched URL-less unowned card when no other same-day task (including cancelled) matches', () => {
    const env = createInspectorEnv();
    const task = env.createTask('task_r6_unique');
    env.createTask('task_r6_other_day', { day: '2026-12-26' });
    env.createTask('task_r6_cancelled', {
      status: 'cancelled',
      title: '其他课程',
      lesson: '其他课程'
    });
    const cardId = 'unique_intro_card';
    const audioRel = env.store.writeAudio(DAY, cardId, Buffer.from('RIFF-unique-audio'));
    const card = env.addCard({
      id: cardId,
      course: '绪论',
      courseUrl: '',
      audio: audioRel
    });
    const imageAbs = env.store.resolveAsset(card.image);
    const audioAbs = env.store.resolveAsset(audioRel);

    const result = deleteTaskFrame(env.deps, task.id, cardId);
    expect(result.ok).toBe(true);
    expect(result.remainingFrames).toBe(0);
    expect(env.store.readCard(DAY, cardId)).toBeNull();
    expect(fs.existsSync(imageAbs)).toBe(false);
    expect(fs.existsSync(audioAbs)).toBe(false);
  });

  it('allows deleting an explicitly taskId-owned card even when another same-name task exists', () => {
    const env = createInspectorEnv();
    const task1 = env.createTask('task_r6_owned_1');
    const task2 = env.createTask('task_r6_owned_2');
    const cardId = 'explicit_task_card';
    const audioRel = env.store.writeAudio(DAY, cardId, Buffer.from('RIFF-owned-audio'));
    const card = env.addCard({
      id: cardId,
      taskId: task1.id,
      course: '绪论',
      courseUrl: '',
      audio: audioRel
    });
    const imageAbs = env.store.resolveAsset(card.image);
    const audioAbs = env.store.resolveAsset(audioRel);

    const wrongTask = deleteTaskFrame(env.deps, task2.id, cardId);
    expect(wrongTask.ok).toBe(false);
    expect(env.store.readCard(DAY, cardId)).not.toBeNull();

    const result = deleteTaskFrame(env.deps, task1.id, cardId);
    expect(result.ok).toBe(true);
    expect(env.store.readCard(DAY, cardId)).toBeNull();
    expect(fs.existsSync(imageAbs)).toBe(false);
    expect(fs.existsSync(audioAbs)).toBe(false);
  });

  it('honours explicit task.cardIds ownership for resolution and deletion', () => {
    const env = createInspectorEnv();
    const task1 = env.createTask('task_r6_cardids_1');
    const task2 = env.createTask('task_r6_cardids_2');
    const cardId = 'explicit_cardids_card';
    env.addCard({ id: cardId, course: '绪论', courseUrl: '' });
    const taskWithCardIds = { ...task1, cardIds: [cardId] } as DistillTask & {
      cardIds: string[];
    };

    expect(
      resolveTaskCards(taskWithCardIds, env.store.listDay(DAY)).map((item) => item.id)
    ).toContain(cardId);

    const depsWithCardIds: TaskInspectorDeps = {
      ...env.deps,
      tasks: {
        getTask: (id) => (id === task1.id ? taskWithCardIds : env.tasks.getTask(id)),
        updateTask: (input) => env.tasks.updateTask(input),
        listAudioChunks: (taskId, filter) => env.tasks.listAudioChunks(taskId, filter),
        listTasks: () => env.tasks.listTasks()
      }
    };
    const result = deleteTaskFrame(depsWithCardIds, task1.id, cardId);
    expect(result.ok).toBe(true);
    expect(env.store.readCard(DAY, cardId)).toBeNull();
    expect(env.tasks.getTask(task2.id)?.frameCount).toBe(0);
  });
});

describe('v0.7.5 Astra R6 P1-5: card-scoped segment_id is stable from first export', () => {
  it('keeps card A segment_id identical across single -> dual -> single builds with the same persisted id', () => {
    const cardA = makePackCard({
      id: 'card-a',
      anchorSeconds: 10,
      transcript: [{ time: 10, text: 'A句', segmentId: 'shared-persisted' }]
    });
    const cardB = makePackCard({
      id: 'card-b',
      anchorSeconds: 30,
      transcript: [{ time: 30, text: 'B句', segmentId: 'shared-persisted' }]
    });

    const singleBefore = buildPack([cardA]);
    const id1 = singleBefore.segments.find((segment) => segment.card_id === 'card-a')!.segment_id;
    expect(id1).toBe('card-a:shared-persisted');

    const dual = buildPack([cardA, cardB]);
    const idA2 = dual.segments.find((segment) => segment.card_id === 'card-a')!.segment_id;
    const idB2 = dual.segments.find((segment) => segment.card_id === 'card-b')!.segment_id;
    expect(idA2).toBe(id1);
    expect(idB2).toBe('card-b:shared-persisted');
    expect(idA2).not.toBe(idB2);

    const singleAfter = buildPack([cardA]);
    const id3 = singleAfter.segments.find((segment) => segment.card_id === 'card-a')!.segment_id;
    expect(id3).toBe(id1);
    expect(id1 === idA2 && idA2 === id3 && idA2 !== idB2).toBe(true);
  });

  it('keeps content-addressed segment_ids stable when a sibling card is added and removed', () => {
    const cardA = makePackCard({
      id: 'card-hash-a',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/card-hash-a.wav',
      transcript: [{ time: 0, text: '同一句短句' }]
    });
    const cardB = makePackCard({
      id: 'card-hash-b',
      anchorSeconds: 20,
      audio: 'audio/2026-12-25/card-hash-b.wav',
      transcript: [{ time: 20, text: '另一句短句' }]
    });
    const id1 = buildPack([cardA]).segments[0]!.segment_id;
    expect(id1).toMatch(/^card-hash-a:[0-9a-f]{12}$/);
    const dual = buildPack([cardA, cardB]);
    const idA2 = dual.segments.find((segment) => segment.card_id === 'card-hash-a')!.segment_id;
    const idB2 = dual.segments.find((segment) => segment.card_id === 'card-hash-b')!.segment_id;
    const id3 = buildPack([cardA]).segments[0]!.segment_id;
    expect(id1).toBe(idA2);
    expect(idA2).toBe(id3);
    expect(idA2).not.toBe(idB2);
    expect(idB2).toMatch(/^card-hash-b:[0-9a-f]{12}$/);
  });

  it('keeps same-card duplicate persisted segment_ids deterministic and card-scoped', () => {
    const card = makePackCard({
      id: 'card-dup-r6',
      anchorSeconds: 0,
      audioWindowStart: 0,
      audioDurationSeconds: 30,
      transcript: [
        { time: 0, text: '重复句', segmentId: 'asr-shared-id' },
        { time: 0, text: '重复句', segmentId: 'asr-shared-id' }
      ]
    });
    const first = buildPack([card]);
    const ids = first.segments.map((segment) => segment.segment_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith('card-dup-r6:'))).toBe(true);
    expect(ids[0]).toBe('card-dup-r6:asr-shared-id');

    const sibling = makePackCard({
      id: 'card-dup-sibling',
      anchorSeconds: 20,
      transcript: [{ time: 20, text: '旁白', segmentId: 'asr-shared-id' }]
    });
    const withSibling = buildPack([card, sibling])
      .segments.filter((segment) => segment.card_id === 'card-dup-r6')
      .map((segment) => segment.segment_id);
    expect(withSibling).toEqual(ids);
  });
});

describe('v0.7.5 Astra R6 P1: Vault symlink confinement', () => {
  function createNotesEnv(prefix: string): {
    api: NotesApi;
    vaultRoot: string;
    externalRoot: string;
  } {
    const root = makeTmpRoot(prefix);
    const vaultRoot = path.join(root, 'vault');
    const externalRoot = path.join(root, 'external');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    cleanups.push(() => store.close());
    const api = createNotesApi({
      store,
      vaultRoot,
      defaultDay: () => DAY,
      exportRoot: path.join(root, 'exports'),
      apiBase: () => 'http://127.0.0.1:47821'
    });
    return { api, vaultRoot, externalRoot };
  }

  it('skips a symlinked assets directory and does not collect external secret.png', () => {
    const env = createNotesEnv('studydesk-astra-r6-assets-root-');
    fs.mkdirSync(env.externalRoot, { recursive: true });
    fs.writeFileSync(path.join(env.externalRoot, 'secret.png'), Buffer.from('EXTERNAL_SECRET'));
    const courseDir = path.join(env.vaultRoot, ...VAULT_COURSE_REL.split('/'));
    fs.mkdirSync(courseDir, { recursive: true });
    fs.symlinkSync(env.externalRoot, path.join(courseDir, 'assets'));

    const body = '![树结构概念示意图](assets/secret.png)';
    const lint = env.api.lintNote({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      kind: 'preview',
      body,
      allowConceptDiagrams: true
    });
    expect(lint.availableAssets).not.toContain('assets/secret.png');
    expect(lint.availableAssets.some((asset) => asset.includes('secret.png'))).toBe(false);
    expect(lint.errors.map((finding) => finding.code)).toContain('asset.missing');

    const write = env.api.writeNote({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      lesson: '第一讲',
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      strictLint: true,
      organizedBy: 'astra-r6-test'
    });
    expect(write.ok).toBe(false);
    expect(write.code).toBe('NOTE_LINT_BLOCKED');
    expect(write.lint.errors.map((finding) => finding.code)).toContain('asset.missing');
  });

  it('skips symlinked subdirectories and files inside assets while keeping real local assets', () => {
    const env = createNotesEnv('studydesk-astra-r6-assets-inner-');
    fs.mkdirSync(env.externalRoot, { recursive: true });
    fs.writeFileSync(path.join(env.externalRoot, 'secret.png'), Buffer.from('EXTERNAL_SECRET'));
    const assetsDir = path.join(env.vaultRoot, ...VAULT_COURSE_REL.split('/'), 'assets');
    fs.mkdirSync(path.join(assetsDir, 'local'), { recursive: true });
    fs.writeFileSync(path.join(assetsDir, 'local', 'tree.png'), TINY_PNG);
    fs.symlinkSync(env.externalRoot, path.join(assetsDir, 'linked-dir'));
    fs.symlinkSync(
      path.join(env.externalRoot, 'secret.png'),
      path.join(assetsDir, 'secret-link.png')
    );

    const lint = env.api.lintNote({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      kind: 'preview',
      body: '# 预习\n\n正文',
      allowConceptDiagrams: true
    });
    expect(lint.availableAssets).toEqual(['assets/local/tree.png']);
    expect(lint.availableAssets.some((asset) => asset.includes('secret'))).toBe(false);

    const write = env.api.writeNote({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      lesson: '第一讲',
      kind: 'preview',
      body: '# 预习\n\n正文',
      strictLint: true,
      organizedBy: 'astra-r6-test'
    });
    expect(write.ok).toBe(true);
  });

  it('refuses writing _MOC.md through a symlinked course directory and preserves external bytes', () => {
    const env = createNotesEnv('studydesk-astra-r6-moc-course-link-');
    fs.mkdirSync(env.externalRoot, { recursive: true });
    const externalMoc = path.join(env.externalRoot, '_MOC.md');
    const original = Buffer.from('EXTERNAL_ORIGINAL', 'utf8');
    fs.writeFileSync(externalMoc, original);
    const subjectDir = path.join(env.vaultRoot, 'notes', VAULT_SUBJECT);
    fs.mkdirSync(subjectDir, { recursive: true });
    fs.symlinkSync(env.externalRoot, path.join(subjectDir, VAULT_COURSE));

    const apiResult = env.api.buildCourseMoc({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      write: true
    });
    expect(apiResult.ok).toBe(false);
    expect(apiResult.written).toBe(false);
    expect(apiResult.error ?? '').toMatch(/符号链接|拒绝/);
    expect(fs.readFileSync(externalMoc)).toEqual(original);
    expect(fs.readdirSync(env.externalRoot)).toEqual(['_MOC.md']);

    const direct = writeCourseMoc(env.vaultRoot, {
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      notes: []
    });
    expect(direct.ok).toBe(false);
    expect(direct.error ?? '').toMatch(/符号链接|拒绝/);
    expect(fs.readFileSync(externalMoc)).toEqual(original);
  });

  it('refuses writing _MOC.md when a higher ancestor directory is a symlink', () => {
    const env = createNotesEnv('studydesk-astra-r6-moc-ancestor-link-');
    const externalCourseDir = path.join(env.externalRoot, VAULT_COURSE);
    fs.mkdirSync(externalCourseDir, { recursive: true });
    const externalMoc = path.join(externalCourseDir, '_MOC.md');
    const original = Buffer.from('EXTERNAL_ORIGINAL', 'utf8');
    fs.writeFileSync(externalMoc, original);
    fs.symlinkSync(env.externalRoot, path.join(env.vaultRoot, 'notes', VAULT_SUBJECT));

    const result = env.api.buildCourseMoc({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      write: true
    });
    expect(result.ok).toBe(false);
    expect(result.written).toBe(false);
    expect(result.error ?? '').toMatch(/符号链接|拒绝/);
    expect(fs.readFileSync(externalMoc)).toEqual(original);
  });

  it('refuses overwriting an existing _MOC.md target that is itself a symlink', () => {
    const env = createNotesEnv('studydesk-astra-r6-moc-target-link-');
    fs.mkdirSync(env.externalRoot, { recursive: true });
    const externalTarget = path.join(env.externalRoot, 'external-target.md');
    const original = Buffer.from('EXTERNAL_TARGET', 'utf8');
    fs.writeFileSync(externalTarget, original);
    const courseDir = path.join(env.vaultRoot, ...VAULT_COURSE_REL.split('/'));
    fs.mkdirSync(courseDir, { recursive: true });
    const mocLink = path.join(courseDir, '_MOC.md');
    fs.symlinkSync(externalTarget, mocLink);

    const result = env.api.buildCourseMoc({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      write: true
    });
    expect(result.ok).toBe(false);
    expect(result.written).toBe(false);
    expect(result.error ?? '').toMatch(/符号链接|拒绝/);
    expect(fs.readFileSync(externalTarget)).toEqual(original);
    expect(fs.lstatSync(mocLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(mocLink)).toBe(externalTarget);
  });

  it('keeps a legitimate in-Vault _MOC.md write atomic with matching bytes and hash', () => {
    const env = createNotesEnv('studydesk-astra-r6-moc-ok-');
    const result = env.api.buildCourseMoc({
      subject: VAULT_SUBJECT,
      course: VAULT_COURSE,
      write: true,
      generatedAt: '2026-12-25'
    });
    expect(result.ok).toBe(true);
    expect(result.written).toBe(true);
    expect(result.relPath).toBe(`${VAULT_COURSE_REL}/_MOC.md`);
    const written = fs.readFileSync(result.absPath);
    expect(written.toString('utf8')).toBe(result.markdown);
    expect(result.bytes).toBe(written.length);
    expect(result.hash).toBe(sha256(written));
    expect(fs.readdirSync(path.dirname(result.absPath))).toEqual(['_MOC.md']);
  });
});

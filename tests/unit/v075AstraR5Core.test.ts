import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateTaskRecordInput } from '../../src/core/contracts';
import { TaskStore } from '../../src/core/taskStore';
import type { CardRecord } from '../../src/entities/card/model';
import { NotesVault, hashVaultContent } from '../../src/entities/notes/notesVault';
import {
  deleteTaskFrame,
  inspectTaskMaterials,
  listTaskFrameThumbs,
  resolveTaskCards,
  type TaskInspectorDeps
} from '../../src/entities/store/taskInspector';
import {
  StudyStore,
  type CardWithMeta,
  type SaveCardInput
} from '../../src/entities/store/studyStore';
import { computeFrameSetId } from '../../src/entities/vpm/alignment';
import type {
  LocalOcrProvider,
  LocalOcrStatus,
  OcrFrameResult
} from '../../src/entities/vpm/localOcr';
import { buildPack } from '../../src/entities/vpm/pack';
import {
  VpmService,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { saveLessonNoteToVault } from '../../src/main/lessonNoteVault';
import { listZipEntries, readZipEntry } from '../../src/plugins/pdf-ppt/pptx';
import { FlashcardsService } from '../../src/plugins/flashcards/service';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-25';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const cleanups: Array<() => void> = [];

afterEach(() => {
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

function saveStoreCard(
  store: StudyStore,
  id: string,
  overrides: Partial<SaveCardInput> = {}
): CardRecord {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T09:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: 'Calculus',
    courseUrl: '',
    anchorSeconds: 10,
    width: 96,
    height: 54,
    png: Buffer.from(`png-${id}`),
    ...overrides
  }).card;
}

describe('v0.7.5 Astra R5 P0-4: atomic no-replace exclusive note publish', () => {
  interface NoteFixture {
    vault: NotesVault;
    input: { subject: string; course: string; lesson: string; kind: 'other' };
    relPath: string;
    absPath: string;
    dir: string;
  }

  function createNoteFixture(): NoteFixture {
    const root = makeTmpRoot('studydesk-astra-r5-p04-');
    const vault = new NotesVault(path.join(root, 'vault'));
    vault.init();
    const input = {
      subject: '数据结构',
      course: '树与二叉树',
      lesson: '中序遍历',
      kind: 'other' as const
    };
    const relPath = vault.noteRelPath(input.subject, input.course, input.lesson, input.kind);
    const absPath = path.join(vault.root, ...relPath.split('/'));
    return { vault, input, relPath, absPath, dir: path.dirname(absPath) };
  }

  function ownedTempFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.startsWith('.studydesk-tmp-'));
  }

  it('publishes complete bytes via linkSync without ever exposing a 0-byte placeholder', () => {
    const fixture = createNoteFixture();
    let targetExistedAtPublish = true;
    let tempNameAtPublish = '';
    let tempBytesAtPublish = Buffer.alloc(0);
    let fsyncCalls = 0;
    const realLink = fs.linkSync.bind(fs);
    const realFsync = fs.fsyncSync.bind(fs);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      targetExistedAtPublish = fs.existsSync(newPath);
      tempNameAtPublish = path.basename(String(existingPath));
      tempBytesAtPublish = fs.readFileSync(existingPath);
      realLink(existingPath, newPath);
    });
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncCalls += 1;
      realFsync(fd);
    });
    try {
      const result = fixture.vault.writeNote({
        ...fixture.input,
        body: '# 中序遍历\n\n完整正文',
        mode: 'create'
      });
      expect(result.ok).toBe(true);
      expect(result.path).toBe(fixture.relPath);
      // The final path must not exist (no placeholder) until the complete temp is linked.
      expect(targetExistedAtPublish).toBe(false);
      expect(tempNameAtPublish).toMatch(/^\.studydesk-tmp-/);
      expect(tempBytesAtPublish.toString('utf8')).toContain('完整正文');
      expect(fsyncCalls).toBeGreaterThanOrEqual(1);
      const finalBytes = fs.readFileSync(fixture.absPath);
      expect(finalBytes.length).toBeGreaterThan(0);
      expect(finalBytes.toString('utf8')).toContain('完整正文');
      expect(ownedTempFiles(fixture.dir)).toEqual([]);
    } finally {
      linkSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
  });

  it('returns conflict without overwriting when a competing writer wins before create publishes', () => {
    const fixture = createNoteFixture();
    const competing = Buffer.from('# 竞争对手写入\n\nrival-bytes\n', 'utf8');
    const realLink = fs.linkSync.bind(fs);
    let sawEmptyPlaceholder = true;
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      fs.writeFileSync(newPath, competing);
      sawEmptyPlaceholder = fs.statSync(newPath).size === 0;
      realLink(existingPath, newPath);
    });
    const realUnlink = fs.unlinkSync.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((candidate) => {
      realUnlink(candidate);
    });
    try {
      const result = fixture.vault.writeNote({
        ...fixture.input,
        body: '我们的正文',
        mode: 'create'
      });
      expect(result.ok).toBe(false);
      expect(result.conflict).toBe(true);
      expect(result.existingRelPath).toBe(fixture.relPath);
      expect(result.existingHash).toBe(hashVaultContent(competing));
      expect(result.error).toContain('exists');
      expect(sawEmptyPlaceholder).toBe(false);
      expect(fs.readFileSync(fixture.absPath)).toEqual(competing);
      expect(fs.statSync(fixture.absPath).size).toBe(competing.length);
      expect(ownedTempFiles(fixture.dir)).toEqual([]);
      // On EEXIST we clean up only our temp file; the competing target is never unlinked.
      expect(
        unlinkSpy.mock.calls.some(([candidate]) => String(candidate) === fixture.absPath)
      ).toBe(false);
    } finally {
      linkSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
  });

  it('returns conflict without overwriting when a competing new_copy wins before publish', () => {
    const fixture = createNoteFixture();
    const variantRel = fixture.vault.noteRelPath(
      fixture.input.subject,
      fixture.input.course,
      fixture.input.lesson,
      fixture.input.kind,
      2
    );
    const variantAbs = path.join(fixture.vault.root, ...variantRel.split('/'));
    const competing = Buffer.from('# 竞争对手的新副本\n\nrival-copy\n', 'utf8');
    const realLink = fs.linkSync.bind(fs);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      fs.writeFileSync(newPath, competing);
      realLink(existingPath, newPath);
    });
    try {
      const result = fixture.vault.writeNote({
        ...fixture.input,
        body: '我们的新副本',
        mode: 'new_copy',
        variant: 2
      });
      expect(result.ok).toBe(false);
      expect(result.conflict).toBe(true);
      expect(result.existingRelPath).toBe(variantRel);
      expect(result.existingHash).toBe(hashVaultContent(competing));
      expect(fs.readFileSync(variantAbs)).toEqual(competing);
      expect(fs.statSync(variantAbs).size).toBe(competing.length);
      expect(fs.existsSync(fixture.absPath)).toBe(false);
      expect(ownedTempFiles(fixture.dir)).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('cleans up temp files and leaves no placeholder when linkSync fails unexpectedly', () => {
    const fixture = createNoteFixture();
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      const error = new Error('simulated disk I/O failure') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    });
    try {
      const result = fixture.vault.writeNote({
        ...fixture.input,
        body: '正文',
        mode: 'create'
      });
      expect(result.ok).toBe(false);
      expect(result.conflict).toBeUndefined();
      expect(fs.existsSync(fixture.absPath)).toBe(false);
      expect(ownedTempFiles(fixture.dir)).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('fails closed on non-hardlink filesystems and reports conflict only when the target already exists', () => {
    const fixture = createNoteFixture();
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      const error = new Error('hardlink unsupported') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      throw error;
    });
    try {
      // No competing target: fail closed, never fall back to a non-atomic write.
      const failed = fixture.vault.writeNote({
        ...fixture.input,
        body: '不会落盘',
        mode: 'create'
      });
      expect(failed.ok).toBe(false);
      expect(failed.conflict).toBeUndefined();
      expect(fs.existsSync(fixture.absPath)).toBe(false);
      expect(ownedTempFiles(fixture.dir)).toEqual([]);

      // Competing target exists: explicit conflict, competing bytes preserved.
      const competing = Buffer.from('competing-before-eperm', 'utf8');
      linkSpy.mockImplementation(() => {
        fs.writeFileSync(fixture.absPath, competing);
        const error = new Error('hardlink unsupported') as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      });
      const conflicted = fixture.vault.writeNote({
        ...fixture.input,
        body: '不会覆盖',
        mode: 'create'
      });
      expect(conflicted.ok).toBe(false);
      expect(conflicted.conflict).toBe(true);
      expect(conflicted.existingHash).toBe(hashVaultContent(competing));
      expect(fs.readFileSync(fixture.absPath)).toEqual(competing);
      expect(ownedTempFiles(fixture.dir)).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('rolls back freshly written vault attachments when the exclusive note publish loses a race', () => {
    const root = makeTmpRoot('studydesk-astra-r5-p04-rollback-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    cleanups.push(() => store.close());
    const vault = new NotesVault(path.join(root, 'vault'));
    vault.init();
    const card = saveStoreCard(store, 'p04-rollback-card', { png: TINY_PNG });
    const courseUrl = 'https://example.test/astra-r5/p04';
    const subject = '数据结构';
    const course = '树与二叉树';
    const lesson = '中序遍历';
    const relPath = vault.noteRelPath(subject, course, lesson, 'other');
    const noteAbs = path.join(vault.root, ...relPath.split('/'));
    const assetAbs = path.join(vault.root, 'notes', subject, course, 'assets', `${card.id}.png`);
    const rival = Buffer.from('# 竞争对手笔记\n\nrival-body\n', 'utf8');
    const realLink = fs.linkSync.bind(fs);
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
      fs.mkdirSync(path.dirname(String(newPath)), { recursive: true });
      fs.writeFileSync(newPath, rival);
      realLink(existingPath, newPath);
    });
    try {
      const result = saveLessonNoteToVault(
        { store, notesVault: vault },
        {
          courseUrl,
          subject,
          course,
          lesson,
          markdown: `# 笔记\n\n![0:10](studydesk-card:${card.id})\n\n正文`,
          mode: 'create'
        }
      );
      expect(result.ok).toBe(false);
      expect(result.conflict).toBe(true);
      expect(result.existingHash).toBe(hashVaultContent(rival));
      expect(fs.readFileSync(noteAbs)).toEqual(rival);
      expect(fs.existsSync(assetAbs)).toBe(false);
      expect(ownedTempFiles(path.dirname(noteAbs))).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }
  });
});

describe('v0.7.5 Astra R5 P0-5: strict task ownership and visual-only deleteTaskFrame', () => {
  function createInspectorEnv(): {
    store: StudyStore;
    tasks: TaskStore;
    deps: TaskInspectorDeps;
    addCard: (overrides?: Partial<SaveCardInput>) => CardRecord;
    createTask: (overrides: Partial<CreateTaskRecordInput> & { id: string }) => DistillTask;
  } {
    const root = makeTmpRoot('studydesk-astra-r5-p05-');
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
      return saveStoreCard(store, overrides.id ?? `astra_card_${sequence}`, {
        created: `2026-12-25T09:00:${String(sequence).padStart(2, '0')}.000+08:00`,
        anchorSeconds: sequence * 5,
        ...overrides
      });
    };
    const createTask = (
      overrides: Partial<CreateTaskRecordInput> & { id: string }
    ): DistillTask => {
      return tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'Limits',
        subject: '数学',
        course: 'Calculus',
        lesson: 'Limits',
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
    };
    return { store, tasks, deps, addCard, createTask };
  }

  it('does not let a URL-less Calculus / Limits task claim or delete a same-day unowned Calculus Integrals card', () => {
    const env = createInspectorEnv();
    const integrals = env.addCard({
      id: 'integrals',
      course: 'Calculus Integrals',
      courseUrl: '',
      anchorSeconds: 10,
      transcript: [{ time: 1, text: '积分句子' }]
    });
    env.addCard({
      id: 'limits',
      course: '  Limits  ',
      courseUrl: '',
      anchorSeconds: 20,
      transcript: [{ time: 1, text: '极限句子' }]
    });
    env.addCard({
      id: 'url_limits',
      course: 'Limits',
      courseUrl: 'https://www.bilibili.com/video/BVlimits',
      anchorSeconds: 30
    });
    const task = env.createTask({
      id: 'task_calc_limits',
      course: 'Calculus',
      lesson: 'Limits',
      title: 'Calculus Limits'
    });

    expect(resolveTaskCards(task, env.store.listDay(DAY)).map((card) => card.id)).toEqual([
      'limits'
    ]);
    const snapshot = inspectTaskMaterials(env.deps, task.id);
    expect(snapshot.frames.map((frame) => frame.cardId)).toEqual(['limits']);
    expect(snapshot.totalFrames).toBe(1);
    expect(snapshot.transcripts.map((line) => line.text)).toEqual(['极限句子']);
    expect(listTaskFrameThumbs(env.deps, [task.id])[task.id]?.map((thumb) => thumb.cardId)).toEqual(
      ['limits']
    );

    const deletion = deleteTaskFrame(env.deps, task.id, integrals.id);
    expect(deletion.ok).toBe(false);
    expect(deletion.error).toContain('不属于');
    expect(env.store.readCard(DAY, integrals.id)).not.toBeNull();
  });

  it('matches a URL-bearing task only via task ownership or an unowned same-lesson-URL card', () => {
    const env = createInspectorEnv();
    const URL_A = 'https://www.bilibili.com/video/BV1astraA?t=120';
    const URL_B = 'https://www.bilibili.com/video/BV1astraB';
    const task = env.createTask({ id: 'task_url', sourceUrl: URL_A, title: 'Limits' });
    env.addCard({ id: 'owned', taskId: task.id, courseUrl: URL_B, anchorSeconds: 10 });
    env.addCard({
      id: 'unowned_same',
      courseUrl: 'https://www.bilibili.com/video/BV1astraA?vd_source=noise',
      anchorSeconds: 20
    });
    env.addCard({ id: 'urlless_exact', courseUrl: '', course: 'Limits', anchorSeconds: 30 });
    env.addCard({
      id: 'other_task',
      taskId: 'other_task_id',
      courseUrl: URL_A,
      anchorSeconds: 40
    });
    env.addCard({ id: 'other_url', courseUrl: URL_B, anchorSeconds: 50 });

    expect(resolveTaskCards(task, env.store.listDay(DAY)).map((card) => card.id)).toEqual([
      'owned',
      'unowned_same'
    ]);
  });

  it('uses trimmed case-insensitive exact matching (never substring or task.course) for URL-less tasks', () => {
    const env = createInspectorEnv();
    env.addCard({ id: 'exact', course: '  LIMITS  ', courseUrl: '', anchorSeconds: 10 });
    env.addCard({
      id: 'substring',
      course: 'Calculus Limits Advanced',
      courseUrl: '',
      anchorSeconds: 20
    });
    env.addCard({ id: 'course_only', course: 'Calculus', courseUrl: '', anchorSeconds: 30 });
    const task = env.createTask({
      id: 'task_exact',
      course: 'Calculus',
      lesson: 'Limits',
      title: 'Limits'
    });

    expect(resolveTaskCards(task, env.store.listDay(DAY)).map((card) => card.id)).toEqual([
      'exact'
    ]);
  });

  it('rejects audioOnly card ids with the visual-frame-only error and preserves their WAV', () => {
    const env = createInspectorEnv();
    const task = env.createTask({ id: 'task_audio_guard', frameCount: 1 });
    env.addCard({ id: 'visual_frame', taskId: task.id, anchorSeconds: 10 });
    const wavRel = env.store.writeAudio(DAY, 'audio_only_card', Buffer.from('RIFF-audio-only'));
    const audioOnly = env.addCard({
      id: 'audio_only_card',
      taskId: task.id,
      anchorSeconds: 15,
      audio: wavRel,
      audioOnly: true,
      hasImage: false
    });
    const noImage = env.addCard({
      id: 'no_image_card',
      taskId: task.id,
      anchorSeconds: 18,
      hasImage: false
    });
    const wavAbs = env.store.resolveAsset(wavRel);

    const audioResult = deleteTaskFrame(env.deps, task.id, audioOnly.id);
    expect(audioResult.ok).toBe(false);
    expect(audioResult.error).toBe('只能删除视觉截图帧，不能从此入口删除纯音频记录');
    expect(audioResult.remainingFrames).toBe(1);
    expect(env.store.readCard(DAY, audioOnly.id)).not.toBeNull();
    expect(fs.existsSync(wavAbs)).toBe(true);

    const noImageResult = deleteTaskFrame(env.deps, task.id, noImage.id);
    expect(noImageResult.ok).toBe(false);
    expect(env.store.readCard(DAY, noImage.id)).not.toBeNull();
    expect(env.tasks.getTask(task.id)?.frameCount).toBe(1);
  });

  it('respects activeNoteRefs citation protection in deleteTaskFrame and forwards them to deleteCard', () => {
    const env = createInspectorEnv();
    const task = env.createTask({ id: 'task_active_refs', frameCount: 2 });
    const cited = env.addCard({ id: 'cited_visual', taskId: task.id, anchorSeconds: 10 });
    const free = env.addCard({ id: 'free_visual', taskId: task.id, anchorSeconds: 20 });
    const citedImage = env.store.resolveAsset(cited.image);

    const blocked = deleteTaskFrame(env.deps, task.id, cited.id, {
      activeNoteRefs: [{ cardId: cited.id, lessonLabel: '随堂稿草稿' }]
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('引用');
    expect(blocked.error).toContain('随堂稿草稿');
    expect(env.store.readCard(DAY, cited.id)).not.toBeNull();
    expect(fs.existsSync(citedImage)).toBe(true);

    // References to a different card do not block this deletion.
    const allowed = deleteTaskFrame(env.deps, task.id, free.id, {
      activeNoteRefs: [{ cardId: cited.id, lessonLabel: '其他卡片引用' }]
    });
    expect(allowed.ok).toBe(true);
    expect(env.store.readCard(DAY, free.id)).toBeNull();
  });

  it('refuses StudyStore.deleteCard for activeNoteRefs matches unless forced', () => {
    const env = createInspectorEnv();
    const cited = env.addCard({ id: 'store_cited', anchorSeconds: 10 });
    const free = env.addCard({ id: 'store_free', anchorSeconds: 20 });

    expect(
      env.store.deleteCard(DAY, cited.id, {
        activeNoteRefs: [{ cardId: cited.id, lessonLabel: '未保存草稿' }]
      })
    ).toBe(false);
    expect(env.store.readCard(DAY, cited.id)).not.toBeNull();

    expect(
      env.store.deleteCard(DAY, cited.id, {
        force: true,
        activeNoteRefs: [{ cardId: cited.id, lessonLabel: '未保存草稿' }]
      })
    ).toBe(true);
    expect(env.store.readCard(DAY, cited.id)).toBeNull();

    expect(
      env.store.deleteCard(DAY, free.id, {
        activeNoteRefs: [{ cardId: 'some_other_card', lessonLabel: '别处引用' }]
      })
    ).toBe(true);
    expect(env.store.readCard(DAY, free.id)).toBeNull();
  });

  it('still allows deleting an unowned URL-less visual frame whose label exactly matches the task lesson', () => {
    const env = createInspectorEnv();
    const task = env.createTask({ id: 'task_urlless_delete' });
    const exact = env.addCard({
      id: 'exact_visual',
      course: 'Limits',
      courseUrl: '',
      anchorSeconds: 10
    });

    const result = deleteTaskFrame(env.deps, task.id, exact.id);
    expect(result.ok).toBe(true);
    expect(env.store.readCard(DAY, exact.id)).toBeNull();
  });
});

describe('v0.7.5 Astra R5 P1-5: card-scoped persisted segment_id before sorting', () => {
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
      courseUrl: 'https://example.test/astra-r5/course',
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

  it('inserting an earlier colliding card never transfers an existing card segment_id', () => {
    const cardB = makePackCard({
      id: 'card-b',
      anchorSeconds: 10,
      transcript: [{ time: 10, text: 'B句', segmentId: 'asr-shared' }]
    });
    const cardC = makePackCard({
      id: 'card-c',
      anchorSeconds: 20,
      transcript: [{ time: 20, text: 'C句', segmentId: 'asr-shared' }]
    });
    const first = buildPack([cardB, cardC]);
    const idB = first.segments.find((segment) => segment.card_id === 'card-b')!.segment_id;
    const idC = first.segments.find((segment) => segment.card_id === 'card-c')!.segment_id;
    expect(new Set([idB, idC]).size).toBe(2);
    expect(idB).toBe('card-b:asr-shared');
    expect(idC).toBe('card-c:asr-shared');

    const cardA = makePackCard({
      id: 'card-a',
      anchorSeconds: 5,
      transcript: [{ time: 5, text: 'A句', segmentId: 'asr-shared' }]
    });
    const withEarlier = buildPack([cardA, cardB, cardC]);
    expect(withEarlier.segments.map((segment) => segment.text)).toEqual(['A句', 'B句', 'C句']);
    expect(withEarlier.segments.find((segment) => segment.card_id === 'card-b')!.segment_id).toBe(
      idB
    );
    expect(withEarlier.segments.find((segment) => segment.card_id === 'card-c')!.segment_id).toBe(
      idC
    );
    expect(withEarlier.segments.find((segment) => segment.card_id === 'card-a')!.segment_id).toBe(
      'card-a:asr-shared'
    );
    expect(new Set(withEarlier.segments.map((segment) => segment.segment_id)).size).toBe(3);
  });

  it('produces the same scoped ids regardless of input card order', () => {
    const cardA = makePackCard({
      id: 'card-a',
      anchorSeconds: 5,
      transcript: [{ time: 5, text: 'A句', segmentId: 'asr-shared' }]
    });
    const cardB = makePackCard({
      id: 'card-b',
      anchorSeconds: 10,
      transcript: [{ time: 10, text: 'B句', segmentId: 'asr-shared' }]
    });
    const cardC = makePackCard({
      id: 'card-c',
      anchorSeconds: 20,
      transcript: [{ time: 20, text: 'C句', segmentId: 'asr-shared' }]
    });
    const expected = buildPack([cardA, cardB, cardC]).segments.map((segment) => [
      segment.card_id,
      segment.segment_id
    ]);
    for (const permutation of [
      [cardC, cardA, cardB],
      [cardB, cardC, cardA],
      [cardC, cardB, cardA]
    ]) {
      expect(
        buildPack(permutation).segments.map((segment) => [segment.card_id, segment.segment_id])
      ).toEqual(expected);
    }
  });

  it('keeps non-colliding single-card persisted ids bare (no regression for M03)', () => {
    const unique = buildPack([
      makePackCard({
        id: 'card-solo',
        anchorSeconds: 5,
        transcript: [{ time: 7, text: '持久化句', segmentId: 'persisted-seg-0001' }]
      })
    ]);
    expect(unique.segments[0]!.segment_id).toBe('card-solo:persisted-seg-0001');

    const duplicated = buildPack([
      makePackCard({
        id: 'card-dup',
        anchorSeconds: 0,
        audioWindowStart: 0,
        audioDurationSeconds: 30,
        transcript: [
          { time: 0, text: '重复句', segmentId: 'asr-shared-id' },
          { time: 0, text: '重复句', segmentId: 'asr-shared-id' }
        ]
      })
    ]);
    const ids = duplicated.segments.map((segment) => segment.segment_id);
    expect(ids[0]).toBe('card-dup:asr-shared-id');
    expect(new Set(ids).size).toBe(2);
  });

  it('does not double-prefix an already card-scoped persisted id and keeps cross-card ids unique', () => {
    const cardB = makePackCard({
      id: 'card-b',
      anchorSeconds: 10,
      transcript: [{ time: 10, text: 'B句', segmentId: 'card-b:shared' }]
    });
    const cardC = makePackCard({
      id: 'card-c',
      anchorSeconds: 20,
      transcript: [{ time: 20, text: 'C句', segmentId: 'card-b:shared' }]
    });
    const pack = buildPack([cardB, cardC]);
    const idB = pack.segments.find((segment) => segment.card_id === 'card-b')!.segment_id;
    const idC = pack.segments.find((segment) => segment.card_id === 'card-c')!.segment_id;
    expect(idB).toBe('card-b:shared');
    expect(idC).toBe('card-c:card-b:shared');
    expect(idB).not.toBe(idC);
  });
});

const fakeImages: ImageProcessor = {
  size() {
    return { width: 320, height: 180 };
  },
  renderFrame(_buffer, targetWidth): RenderedImage {
    const width = targetWidth;
    const height = Math.round((width * 180) / 320);
    return {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, width & 0xff, height & 0xff, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width,
      height
    };
  },
  renderRegion(_buffer, region, maxWidth) {
    const sourceSize = { width: 320, height: 180 };
    const x = Math.floor(region.x * sourceSize.width);
    const y = Math.floor(region.y * sourceSize.height);
    const cropWidth = Math.max(1, Math.ceil(region.width * sourceSize.width));
    const cropHeight = Math.max(1, Math.ceil(region.height * sourceSize.height));
    const outputWidth = Math.min(cropWidth, maxWidth);
    const outputHeight = Math.max(1, Math.round((cropHeight * outputWidth) / cropWidth));
    return {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, outputWidth & 0xff, outputHeight & 0xff]),
      mimeType: 'image/png',
      width: outputWidth,
      height: outputHeight,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize,
      outputSize: { width: outputWidth, height: outputHeight }
    };
  }
};

function createAvailableOcrProvider(): LocalOcrProvider & { calls: string[] } {
  const calls: string[] = [];
  const status: LocalOcrStatus = {
    available: true,
    configured: true,
    provider: 'local',
    engine: 'mock-vision',
    binaryPath: '/tmp/mock-ocr'
  };
  return {
    calls,
    status: () => status,
    async recognizeFile(imagePath: string): Promise<OcrFrameResult> {
      calls.push(imagePath);
      return {
        configured: true,
        ok: true,
        provider: 'local',
        engine: status.engine,
        model: 'mock-model',
        text: '模拟 OCR 文本',
        lines: [],
        size: { width: 320, height: 180 },
        elapsed_ms: 1,
        advisory: 'OCR 仅作辅助'
      };
    }
  };
}

function createVpmEnv(ocrProvider?: LocalOcrProvider): {
  root: string;
  store: StudyStore;
  vpmStore: VpmStore;
  service: VpmService;
} {
  const root = makeTmpRoot('studydesk-astra-r5-vpm-');
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const service = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports'),
    nowSeconds: () => 1766587800,
    ...(ocrProvider ? { ocrProvider } : {})
  });
  cleanups.push(() => {
    vpmStore.close();
    store.close();
  });
  return { root, store, vpmStore, service };
}

function seedVpmPack(
  env: ReturnType<typeof createVpmEnv>,
  id = 'card-vpm-1',
  anchorSeconds = 10
): { card: CardRecord; pack: string } {
  const card = saveStoreCard(env.store, id, {
    courseUrl: 'https://example.test/astra-r5/course',
    anchorSeconds,
    durationSeconds: 120,
    png: TINY_PNG
  });
  const pack = env.service.listPacks().packs[0]!.pack;
  return { card, pack };
}

function installEscapingImageSymlink(
  store: StudyStore,
  imageRelPath: string,
  outsideAbsPath: string,
  outsideBytes: Buffer
): string {
  const imageAbs = store.resolveAsset(imageRelPath);
  fs.rmSync(imageAbs, { force: true });
  fs.writeFileSync(outsideAbsPath, outsideBytes);
  fs.symlinkSync(outsideAbsPath, imageAbs);
  return imageAbs;
}

describe('v0.7.5 Astra R5 P1-6: realpath containment for store media and flashcards', () => {
  it('StudyStore rejects escaping symlinks for reading while accepting regular files', () => {
    const root = makeTmpRoot('studydesk-astra-r5-store-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    cleanups.push(() => store.close());
    const card = saveStoreCard(store, 'store-card-1');
    const outside = path.join(root, 'outside-secret.png');
    installEscapingImageSymlink(store, card.image, outside, Buffer.from('outside-secret-bytes'));

    expect(store.resolveSafeExistingAssetPath(card.image)).toBeNull();
    expect(() => store.resolveAsset(card.image)).toThrow(/outside study store/);
    // Lexical escapes, directories and missing files are rejected too.
    expect(store.resolveSafeExistingAssetPath('../../outside-secret.png')).toBeNull();
    expect(store.resolveSafeExistingAssetPath('assets')).toBeNull();
    expect(store.resolveSafeExistingAssetPath(`assets/${DAY}/does-not-exist.png`)).toBeNull();

    const good = saveStoreCard(store, 'store-card-2');
    const safePath = store.resolveSafeExistingAssetPath(good.image);
    expect(safePath).toBe(store.resolveAsset(good.image));
    expect(fs.readFileSync(safePath!).toString('utf8')).toBe('png-store-card-2');
  });

  it('VpmService frame reads reject an escaping symlink (getFrameAt / getFrames / getFrameRegion)', () => {
    const env = createVpmEnv();
    const { card, pack } = seedVpmPack(env, 'card-vpm-read');
    const outside = path.join(env.root, 'outside-frame.png');
    installEscapingImageSymlink(env.store, card.image, outside, Buffer.from('outside-frame-bytes'));

    expect(() => env.service.getFrameAt({ pack, t: 10 })).toThrow(/采样帧图片缺失/);
    const frames = env.service.getFrames({ pack, times: [10] });
    expect(frames.images).toHaveLength(0);
    const meta = frames.meta as { errors: Array<{ index: number; error: string }> };
    expect(meta.errors).toHaveLength(1);
    expect(meta.errors[0]!.error).toContain('采样帧图片缺失');
    expect(() =>
      env.service.getFrameRegion({ pack, t: 10, x: 0, y: 0, width: 0.5, height: 0.5 })
    ).toThrow(/采样帧图片缺失/);
  });

  it('VpmService frame hashing (manifest frame_set_id) never reads an escaping symlink', () => {
    const env = createVpmEnv();
    const { card, pack } = seedVpmPack(env, 'card-vpm-hash');
    const outsideBytes = Buffer.from('outside-hash-secret');
    const outside = path.join(env.root, 'outside-hash.png');
    installEscapingImageSymlink(env.store, card.image, outside, outsideBytes);

    const manifest = env.service.getManifest(pack);
    const expectedEmpty = computeFrameSetId([
      { cardId: card.id, sampledT: card.anchorSeconds, imageSha256: '' }
    ]);
    const wouldLeak = computeFrameSetId([
      { cardId: card.id, sampledT: card.anchorSeconds, imageSha256: sha256(outsideBytes) }
    ]);
    expect(manifest.frame_set_id).toBe(expectedEmpty);
    expect(manifest.frame_set_id).not.toBe(wouldLeak);
  });

  it('VpmService ocrFrame refuses an escaping symlink without invoking the OCR provider', async () => {
    const provider = createAvailableOcrProvider();
    const env = createVpmEnv(provider);
    const { card, pack } = seedVpmPack(env, 'card-vpm-ocr');
    const imageAbs = env.store.resolveAsset(card.image);
    const originalBytes = fs.readFileSync(imageAbs);
    const outside = path.join(env.root, 'outside-ocr.png');
    installEscapingImageSymlink(env.store, card.image, outside, Buffer.from('outside-ocr-bytes'));

    const blocked = (await env.service.ocrFrame({
      pack,
      t: 10
    })) as Record<string, unknown>;
    expect(blocked.ok).toBe(false);
    expect(blocked.configured).toBe(true);
    expect(String(blocked.reason)).toContain('采样帧图片路径无法解析');
    expect(provider.calls).toEqual([]);

    // Restore a regular in-store image: OCR runs with the lexical safe path.
    fs.rmSync(imageAbs, { force: true });
    fs.writeFileSync(imageAbs, originalBytes);
    const allowed = (await env.service.ocrFrame({
      pack,
      t: 10
    })) as Record<string, unknown>;
    expect(allowed.ok).toBe(true);
    expect(provider.calls).toEqual([imageAbs]);
  });

  it('VpmService exportReviewBundle marks an escaping symlinked frame artifact as missing', () => {
    const env = createVpmEnv();
    const { card, pack } = seedVpmPack(env, 'card-vpm-bundle');
    const frame = env.service.getFrameAt({ pack, t: 10 });
    const artifact = frame.meta.artifact as { id: string };
    env.service.recordEvidence({
      pack,
      claim: '画面证据引用该帧',
      start: 0,
      end: 20,
      assessment: 'visual_supported',
      artifact_ids: [artifact.id]
    });
    const outside = path.join(env.root, 'outside-bundle.png');
    installEscapingImageSymlink(
      env.store,
      card.image,
      outside,
      Buffer.from('outside-bundle-bytes')
    );

    const descriptor = env.service.createReviewBundle(pack);
    const missing = descriptor.missing as Array<{ artifact_id: string; error: string }>;
    expect(missing.map((entry) => entry.artifact_id)).toContain(artifact.id);
    expect(missing.find((entry) => entry.artifact_id === artifact.id)?.error).toContain(
      '采样帧图片缺失'
    );
    const zip = env.service.exportZip(String(descriptor.id));
    const entries = listZipEntries(zip.buffer);
    expect(entries.some((entry) => entry.name.startsWith('images/'))).toBe(false);
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
    expect(manifestEntry).toBeTruthy();
    const parsed = JSON.parse(readZipEntry(zip.buffer, manifestEntry!).toString('utf8')) as {
      counts: { images: number };
    };
    expect(parsed.counts.images).toBe(0);
  });

  function createFlashcardsEnv(): {
    root: string;
    vaultDir: string;
    service: FlashcardsService;
  } {
    const root = makeTmpRoot('studydesk-astra-r5-fc-');
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const service = new FlashcardsService({
      dbPath: path.join(root, 'userdata', 'flashcards.db'),
      now: () => new Date('2026-12-25T10:00:00.000Z')
    });
    cleanups.push(() => service.close());
    return { root, vaultDir, service };
  }

  function writeVaultNote(vaultDir: string, relPath: string, content: string): string {
    const absolute = path.join(vaultDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, 'utf8');
    return absolute;
  }

  it('FlashcardsService rejects a single-file symlink escaping vaultRoot without reading outside', () => {
    const { root, vaultDir, service } = createFlashcardsEnv();
    const outsideDir = path.join(root, 'outside-notes');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, '外部.md');
    fs.writeFileSync(outsideFile, '外部卡片 :: 不应同步\n', 'utf8');
    fs.mkdirSync(path.join(vaultDir, 'notes'), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(vaultDir, 'notes', 'escape.md'));

    // An unsafe scan fails before archiving previously indexed cards.
    expect(() => service.syncFromVault(vaultDir)).toThrow(/Symlink in notes scan/);
    expect(service.listCards()).toEqual([]);

    // Single-file sync rejects it instead of reading outside Vault.
    expect(() => service.syncFromVault(vaultDir, { file: 'notes/escape.md' })).toThrow(
      /inside vault root/
    );
    expect(service.listCards()).toEqual([]);
  });

  it('FlashcardsService skips a symlinked notes directory that points outside vaultRoot', () => {
    const { root, vaultDir, service } = createFlashcardsEnv();
    const outsideNotes = path.join(root, 'outside-notes');
    fs.mkdirSync(outsideNotes, { recursive: true });
    fs.writeFileSync(path.join(outsideNotes, '外部.md'), '外部卡片 :: 不应同步\n', 'utf8');
    fs.symlinkSync(outsideNotes, path.join(vaultDir, 'notes'));

    expect(() => service.syncFromVault(vaultDir)).toThrow(/Invalid vault or notes scan root/);
    expect(service.listCards()).toEqual([]);
  });

  it('FlashcardsService rejects a scan containing an escaping symlink', () => {
    const { root, vaultDir, service } = createFlashcardsEnv();
    writeVaultNote(vaultDir, 'notes/学科/课程/正常.md', '正常卡片 :: 答案\n');
    writeVaultNote(vaultDir, 'notes/学科/课程/另一张.md', '另一张卡 :: 答案\n');
    const outsideFile = path.join(root, 'outside.md');
    fs.writeFileSync(outsideFile, '逃逸卡片 :: 不应同步\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(vaultDir, 'notes', '学科', '课程', '逃逸.md'));

    expect(() => service.syncFromVault(vaultDir)).toThrow(/Symlink in notes scan/);
    expect(service.listCards()).toEqual([]);
  });

  it('FlashcardsService accepts a single-file symlink that resolves to a regular file inside vaultRoot', () => {
    const { vaultDir, service } = createFlashcardsEnv();
    const realFile = writeVaultNote(vaultDir, 'notes/学科/课程/真身.md', '真身卡片 :: 答案\n');
    const alias = path.join(vaultDir, 'notes', '学科', '课程', '别名.md');
    fs.symlinkSync(realFile, alias);

    const sync = service.syncFromVault(vaultDir, { file: 'notes/学科/课程/别名.md' });
    expect(sync).toMatchObject({ scannedFiles: 1, added: 1, totalActive: 1 });
    expect(service.listCards().map((card) => card.front)).toEqual(['真身卡片']);
    expect(service.listCards()[0]!.sourceRelPath).toBe('notes/学科/课程/别名.md');
  });
});

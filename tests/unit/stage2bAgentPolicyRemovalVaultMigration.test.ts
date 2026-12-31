import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';
import { StudyStore } from '../../src/entities/store/studyStore';
import { buildThumbCacheKey, THUMB_CACHE_MAX_WIDTH } from '../../src/entities/store/thumbCache';
import { allocateTaskPackId } from '../../src/entities/vpm/pack';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  evaluateAgentRemovalWindow,
  evaluateAgentVaultOrganize
} from '../../src/main/agentOperationPolicy';
import { sanitizeSettings } from '../../src/main/settingsStore';
import { parseSettingsYaml, serializeSettingsYaml } from '../../src/main/settingsYaml';
import { readRemovedPackIds, removeVideoTask } from '../../src/main/taskRemoval';
import {
  acquireTaskOperationLease,
  releaseTaskOperationLease
} from '../../src/plugins/video-distill/taskOperationLease';
import { FlashcardsStore } from '../../src/plugins/flashcards/store';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const tempRoots: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-stage2b-'));
  tempRoots.push(root);
  const storeRoot = path.join(root, 'store');
  const vaultRoot = path.join(root, 'vault');
  const thumbCacheDir = path.join(root, 'cache', 'thumbs');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'media', 'videos'), { recursive: true });
  fs.mkdirSync(thumbCacheDir, { recursive: true });

  const studyStore = new StudyStore(storeRoot);
  studyStore.init();
  const taskStore = new TaskStore(studyStore.dbPath);
  taskStore.init();
  const vpmStore = new VpmStore(studyStore.dbPath);
  vpmStore.init();
  const deskService = new StudyDeskHomeService({
    dbPath: studyStore.dbPath,
    vaultRoot: () => vaultRoot,
    backfillOnInit: false
  });
  deskService.init();
  const db = new DatabaseSync(studyStore.dbPath);
  db.exec('PRAGMA busy_timeout = 5000');

  const cleanup = () => {
    db.close();
    deskService.close();
    vpmStore.close();
    taskStore.close();
    studyStore.close();
  };

  return {
    root,
    storeRoot,
    vaultRoot,
    thumbCacheDir,
    dbPath: studyStore.dbPath,
    studyStore,
    taskStore,
    vpmStore,
    deskService,
    db,
    cleanup
  };
}

function writeVaultVideo(vaultRoot: string, relPath: string, bytes: Buffer): {
  absPath: string;
  sha256: string;
  bytes: number;
} {
  const absPath = path.join(vaultRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, bytes);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { absPath, sha256, bytes: bytes.length };
}

function writeStoreFile(storeRoot: string, relPath: string, content: string | Buffer): string {
  const absPath = path.join(storeRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content);
  return absPath;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Agent operation policy and settings', () => {
  const nowMs = Date.parse('2026-12-31T00:00:00Z');

  it.each([
    [3_599_999, true],
    [3_600_000, true],
    [3_600_001, false]
  ])('checks the inclusive 1-hour window boundary at %i ms', (age, allowed) => {
    const decision = evaluateAgentRemovalWindow({
      createdAt: nowMs - age,
      nowMs,
      windowHours: 1
    });
    expect(decision.ok).toBe(allowed);
    if (!decision.ok) {
      expect(decision.status).toBe(403);
      expect(decision.code).toBe('AGENT_WINDOW_EXPIRED');
    }
  });

  it('allows unlimited history for windowHours=0 but still rejects missing or future timestamps', () => {
    expect(evaluateAgentRemovalWindow({ createdAt: 0, nowMs, windowHours: 0 })).toEqual({
      ok: true,
      mutableUntil: null
    });
    expect(evaluateAgentRemovalWindow({ createdAt: nowMs + 1, nowMs, windowHours: 0 }).ok).toBe(
      false
    );
    expect(evaluateAgentRemovalWindow({ createdAt: null, nowMs, windowHours: 0 }).ok).toBe(false);
    expect(evaluateAgentRemovalWindow({ createdAt: undefined, nowMs, windowHours: 0 }).ok).toBe(
      false
    );
    expect(evaluateAgentRemovalWindow({ createdAt: 'not-a-date', nowMs, windowHours: 0 }).ok).toBe(
      false
    );
  });

  it('enforces vault organize toggle and round-trips agent settings via YAML', () => {
    expect(evaluateAgentVaultOrganize({ agent: { vaultOrganizeEnabled: true } }).ok).toBe(true);
    expect(evaluateAgentVaultOrganize({ agent: { vaultOrganizeEnabled: false } })).toMatchObject({
      ok: false,
      status: 403,
      code: 'AGENT_VAULT_ORGANIZE_DISABLED'
    });

    const configured = sanitizeSettings({
      agent: { mutableWindowHours: 0, vaultOrganizeEnabled: false }
    });
    expect(configured.agent).toEqual({ mutableWindowHours: 0, vaultOrganizeEnabled: false });
    const roundTripped = sanitizeSettings(parseSettingsYaml(serializeSettingsYaml(configured)));
    expect(roundTripped.agent).toEqual({ mutableWindowHours: 0, vaultOrganizeEnabled: false });

    const invalid = sanitizeSettings({
      agent: { mutableWindowHours: 99999, vaultOrganizeEnabled: 'nope' }
    });
    expect(invalid.agent).toEqual({ mutableWindowHours: 1, vaultOrganizeEnabled: true });
  });

  it('allocates distinct task-scoped pack IDs for successive tasks from the same source', () => {
    const source = { day: '2026-12-31', course: 'course', courseUrl: 'https://example.com/video' };
    expect(allocateTaskPackId({ ...source, taskId: 'first' })).not.toBe(
      allocateTaskPackId({ ...source, taskId: 'second' })
    );
  });
});

describe('removeVideoTask', () => {
  const sourceUrl = 'https://www.bilibili.com/video/BV1xx411c7mD';
  const day = '2026-12-31';

  it('enforces the agent time window while allowing desktop removal of unfinished tasks', async () => {
    const ws = makeWorkspace();
    try {
      const createdAt = Date.parse('2026-12-31T00:00:00Z');
      const task = ws.taskStore.createTask({
        id: 'task-window-test',
        packId: allocateTaskPackId({
          taskId: 'task-window-test',
          day,
          course: '课程',
          courseUrl: sourceUrl
        }),
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '超时任务',
        course: '课程',
        sourceUrl,
        day
      });
      ws.db
        .prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?')
        .run(new Date(createdAt).toISOString(), task.id);

      const expired = await removeVideoTask(
        { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot, agentMutableWindowHours: 1 },
        { taskId: task.id, actor: 'agent', nowMs: createdAt + 3_600_001 }
      );
      expect(expired).toMatchObject({
        ok: false,
        status: 403,
        code: 'AGENT_WINDOW_EXPIRED'
      });
      expect(ws.taskStore.getTask(task.id)).not.toBeNull();

      const desktopRemoved = await removeVideoTask(
        { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot, agentMutableWindowHours: 1 },
        { taskId: task.id, actor: 'desktop', nowMs: createdAt + 3_600_001 }
      );
      expect(desktopRemoved).toMatchObject({
        ok: true,
        task_id: task.id,
        removed: true,
        video_result: 'kept',
        can_restart: true
      });
      expect(ws.taskStore.getTask(task.id)).toBeNull();
    } finally {
      ws.cleanup();
    }
  });

  it('removes an unfinished task atomically, protects manual/referenced/shared cards, cleans files, and allows immediate recapture with a new packId', async () => {
    const ws = makeWorkspace();
    try {
      const nowMs = Date.parse('2026-12-31T00:30:00Z');
      const createdIso = new Date(nowMs - 60_000).toISOString();
      const oldPackId = allocateTaskPackId({
        taskId: 'task-unfinished',
        day,
        course: '高数',
        courseUrl: sourceUrl
      });
      const task = ws.taskStore.createTask({
        id: 'task-unfinished',
        packId: oldPackId,
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '高数第一讲',
        course: '高数',
        sourceUrl,
        day
      });
      const otherTask = ws.taskStore.createTask({
        id: 'task-other',
        packId: allocateTaskPackId({
          taskId: 'task-other',
          day,
          course: '线代',
          courseUrl: 'https://www.bilibili.com/video/BV1yy411c7mD'
        }),
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '其他任务',
        course: '线代',
        sourceUrl: 'https://www.bilibili.com/video/BV1yy411c7mD',
        day
      });
      ws.db
        .prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?')
        .run(createdIso, task.id);

      // Visible desk item + user-hidden desk item + legacy system placeholder for this task
      const addRes = await ws.deskService.addBatch({
        entries: [{ kind: 'web_video', url: sourceUrl, title: '高数第一讲' }]
      });
      expect(addRes.ok).toBe(true);
      const visibleItemId = addRes.details[0]?.itemId;
      expect(visibleItemId).toBeTruthy();
      ws.db
        .prepare('UPDATE study_desk_items SET task_id = ?, pack_id = ? WHERE id = ?')
        .run(task.id, oldPackId, visibleItemId);
      ws.db
        .prepare(
          `INSERT INTO study_desk_items (
             id, kind, title, source_key, task_id, pack_id, hidden, claim_id, created_at, updated_at
           ) VALUES (?, 'web_video', '系统占位', NULL, ?, ?, 1, 'credential', ?, ?)`
        )
        .run('desk-sys-placeholder', task.id, oldPackId, createdIso, createdIso);
      ws.db
        .prepare(
          `INSERT INTO study_desk_items (
             id, kind, title, source_key, task_id, pack_id, hidden, claim_id, created_at, updated_at
           ) VALUES (?, 'web_video', '用户隐藏', NULL, ?, ?, 1, NULL, ?, ?)`
        )
        .run('desk-user-hidden', task.id, oldPackId, createdIso, createdIso);

      // Deletable auto visual frame + its thumb cache + audio + sidecar + legacy asr wav
      const autoFrame = ws.studyStore.saveCard({
        id: 'card-auto-del',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 10,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      const autoFrameAudioRel = ws.studyStore.writeAudio(day, 'card-auto-del', Buffer.from('wav1'));
      ws.studyStore.setAudioPath(day, 'card-auto-del', autoFrameAudioRel);
      const autoFrameMetaAbs = writeStoreFile(
        ws.storeRoot,
        `${autoFrameAudioRel}.meta.json`,
        '{"ok":true}'
      );
      const legacyAsrAbs = writeStoreFile(ws.storeRoot, `audio/${day}/card-auto-del-asr.wav`, 'asr');
      const autoStat = fs.lstatSync(autoFrame.imagePath);
      const thumbPath = path.join(
        ws.thumbCacheDir,
        `${buildThumbCacheKey(autoFrame.imagePath, autoStat.mtimeMs, autoStat.size, THUMB_CACHE_MAX_WIDTH)}.jpg`
      );
      fs.writeFileSync(thumbPath, 'thumb');

      // Deletable auto audio placeholder card
      ws.studyStore.saveCard({
        id: 'card-audio-placeholder',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 12,
        audioOnly: true,
        hasImage: false,
        captureSource: 'audio-companion',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });

      // Deletable auto card sharing image bytes with manual card -> row deleted, image preserved!
      const manualShared = ws.studyStore.saveCard({
        id: 'card-manual-keep',
        day,
        created: createdIso,
        track: 'manual',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 15,
        captureSource: 'manual-crop',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.studyStore.saveCard({
        id: 'card-auto-shared-img',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 16,
        captureSource: 'web-auto-sample',
        sharedImageRel: manualShared.card.image,
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });

      // Protected auto card: referenced by lesson_notes
      ws.studyStore.saveCard({
        id: 'card-note-ref',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 20,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.studyStore.saveLessonNote({
        courseUrl: sourceUrl,
        courseTitle: '高数',
        day,
        markdown: '引用 ![frame](studydesk-card:card-note-ref)'
      });

      // Protected auto card: referenced by vpm_artifacts
      ws.studyStore.saveCard({
        id: 'card-artifact-ref',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 25,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.vpmStore.insertArtifact({
        id: 'art-1',
        pack: oldPackId,
        kind: 'frame',
        cardId: 'card-artifact-ref',
        t: 25,
        sampledT: 25,
        width: 1,
        height: 1,
        mimeType: 'image/png',
        sha256: 'abc',
        region: null,
        created: nowMs
      });

      // Protected auto card: referenced by vpm_evidence
      ws.studyStore.saveCard({
        id: 'card-evidence-ref',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 28,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.vpmStore.insertRecord(
        'vpm_evidence',
        {
          id: 'ev-1',
          kind: 'evidence',
          pack: oldPackId,
          status: 'active',
          created: nowMs,
          updated: nowMs,
          data: { cardId: 'card-evidence-ref' },
          history: []
        },
        'hash-ev-1',
        null
      );

      // Protected auto card: shared with another task's card_ids_json
      ws.studyStore.saveCard({
        id: 'card-shared-task',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 30,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.taskStore.updateTask({ id: otherTask.id, cardIds: ['card-shared-task'] });

      // Protected auto card: user marked useful
      ws.studyStore.saveCard({
        id: 'card-user-marked',
        day,
        created: createdIso,
        track: 'distill',
        course: '高数',
        courseUrl: sourceUrl,
        anchorSeconds: 35,
        captureSource: 'web-auto-sample',
        taskId: task.id,
        width: 1,
        height: 1,
        png: PNG_1X1
      });
      ws.studyStore.setUserFrameValues([{ cardId: 'card-user-marked', value: 'useful' }]);

      // Audio chunks: 1 belonging to target task, 1 belonging to other task
      const chunkWavRel = `audio/${day}/target-chunk.wav`;
      const chunkWavAbs = writeStoreFile(ws.storeRoot, chunkWavRel, 'chunk-wav');
      const chunkMetaAbs = writeStoreFile(ws.storeRoot, `${chunkWavRel}.meta.json`, '{"c":1}');
      ws.taskStore.recordAudioChunk({
        id: 'chunk-target',
        taskId: task.id,
        cardId: 'card-auto-del',
        audioRelPath: chunkWavRel,
        source: 'local-video-split'
      });
      ws.taskStore.recordAudioChunk({
        id: 'chunk-other',
        taskId: otherTask.id,
        cardId: 'card-shared-task',
        audioRelPath: `audio/${day}/other-chunk.wav`,
        source: 'local-video-split'
      });

      // Draft sidecars: target drafts deleted, prefix-similar sibling task draft kept!
      const draftMain = writeStoreFile(ws.storeRoot, 'drafts/task-unfinished.md', '# draft');
      const draftMeta = writeStoreFile(ws.storeRoot, 'drafts/task-unfinished.latest.json', '{}');
      const draftVer = writeStoreFile(
        ws.storeRoot,
        'drafts/task-unfinished-abcdef123456.md',
        '# v1'
      );
      const siblingDraft = writeStoreFile(
        ws.storeRoot,
        'drafts/task-unfinished-extra.md',
        '# keep'
      );

      const result = await removeVideoTask(
        {
          db: ws.db,
          storeRoot: ws.storeRoot,
          thumbCacheDir: ws.thumbCacheDir,
          vaultRoot: ws.vaultRoot,
          agentMutableWindowHours: 1
        },
        { taskId: task.id, actor: 'agent', deleteVideo: false, nowMs }
      );

      expect(result).toEqual({
        ok: true,
        task_id: task.id,
        removed: true,
        deleted_frames: 2, // card-auto-del + card-auto-shared-img (audio placeholder is non-visual)
        deleted_audio_chunks: 1,
        video_result: 'kept',
        can_restart: true
      });

      // Task removed, pack recorded, chunks cleaned only for target task
      expect(ws.taskStore.getTask(task.id)).toBeNull();
      expect(ws.taskStore.getTask(otherTask.id)).not.toBeNull();
      expect(readRemovedPackIds(ws.db)).toContain(oldPackId);
      expect(ws.taskStore.getAudioChunk('chunk-target')).toBeNull();
      expect(ws.taskStore.getAudioChunk('chunk-other')).not.toBeNull();

      // Deleted cards vs protected cards
      expect(ws.studyStore.getCardById('card-auto-del')).toBeNull();
      expect(ws.studyStore.getCardById('card-audio-placeholder')).toBeNull();
      expect(ws.studyStore.getCardById('card-auto-shared-img')).toBeNull();
      expect(ws.studyStore.getCardById('card-manual-keep')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-note-ref')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-artifact-ref')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-evidence-ref')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-shared-task')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-user-marked')).not.toBeNull();

      // Exclusive files removed, shared image + sibling draft kept
      expect(fs.existsSync(autoFrame.imagePath)).toBe(false);
      expect(fs.existsSync(path.join(ws.storeRoot, autoFrameAudioRel))).toBe(false);
      expect(fs.existsSync(autoFrameMetaAbs)).toBe(false);
      expect(fs.existsSync(legacyAsrAbs)).toBe(false);
      expect(fs.existsSync(thumbPath)).toBe(false);
      expect(fs.existsSync(chunkWavAbs)).toBe(false);
      expect(fs.existsSync(chunkMetaAbs)).toBe(false);
      expect(fs.existsSync(draftMain)).toBe(false);
      expect(fs.existsSync(draftMeta)).toBe(false);
      expect(fs.existsSync(draftVer)).toBe(false);
      expect(fs.existsSync(manualShared.imagePath)).toBe(true);
      expect(fs.existsSync(siblingDraft)).toBe(true);

      // Desk items: visible preserved & unbound, user-hidden preserved & unbound, system placeholder deleted
      const visibleAfter = ws.db
        .prepare('SELECT hidden, task_id, pack_id, distilled_at, note_rel_path FROM study_desk_items WHERE id = ?')
        .get(visibleItemId!);
      expect(visibleAfter).toEqual({
        hidden: 0,
        task_id: null,
        pack_id: null,
        distilled_at: null,
        note_rel_path: null
      });
      const userHiddenAfter = ws.db
        .prepare('SELECT hidden, task_id, pack_id, distilled_at, note_rel_path FROM study_desk_items WHERE id = ?')
        .get('desk-user-hidden');
      expect(userHiddenAfter).toEqual({
        hidden: 1,
        task_id: null,
        pack_id: null,
        distilled_at: null,
        note_rel_path: null
      });
      expect(
        ws.db.prepare('SELECT 1 FROM study_desk_items WHERE id = ?').get('desk-sys-placeholder')
      ).toBeUndefined();

      // Immediate recapture succeeds (not skippedDistilled!) and receives a brand-new packId
      const recapture = await ws.deskService.addBatch({
        entries: [{ kind: 'web_video', url: sourceUrl, title: '高数第一讲' }]
      });
      expect(recapture.ok).toBe(true);
      expect(recapture.skippedDistilled).toBe(0);

      const newPackId = allocateTaskPackId({
        taskId: 'task-recaptured',
        day,
        course: '高数',
        courseUrl: sourceUrl,
        existingPackIds: readRemovedPackIds(ws.db)
      });
      const reusedTaskIdPack = allocateTaskPackId({
        taskId: 'task-unfinished',
        day,
        course: '高数',
        courseUrl: sourceUrl,
        existingPackIds: readRemovedPackIds(ws.db)
      });
      expect(newPackId).not.toBe(oldPackId);
      expect(reusedTaskIdPack).not.toBe(oldPackId);
    } finally {
      ws.cleanup();
    }
  });

  it('rejects distilled and busy tasks with zero mutations', async () => {
    const ws = makeWorkspace();
    try {
      const nowMs = Date.parse('2026-12-31T01:00:00Z');
      const createdIso = new Date(nowMs - 60_000).toISOString();
      const seedTask = (id: string, status: 'distilled' | 'ready_for_agent' | 'queued' | 'preparing') => {
        const packId = allocateTaskPackId({ taskId: id, day, course: 'c', courseUrl: sourceUrl });
        ws.taskStore.createTask({
          id,
          packId,
          kind: 'web_distill',
          status,
          title: id,
          course: 'c',
          sourceUrl,
          day
        });
        ws.db
          .prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?')
          .run(createdIso, id);
        ws.studyStore.saveCard({
          id: `card-${id}`,
          day,
          created: createdIso,
          track: 'distill',
          course: 'c',
          courseUrl: sourceUrl,
          anchorSeconds: 1,
          captureSource: 'web-auto-sample',
          taskId: id,
          width: 1,
          height: 1,
          png: PNG_1X1
        });
        return packId;
      };

      // 1) status === distilled
      seedTask('t-distilled', 'distilled');
      const r1 = await removeVideoTask(
        { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
        { taskId: 't-distilled', actor: 'agent', nowMs }
      );
      expect(r1).toMatchObject({ ok: false, status: 409, code: 'TASK_DISTILLED' });
      expect(r1.ok ? '' : r1.error).toContain('已成稿任务请从桌面端移除');
      expect(ws.taskStore.getTask('t-distilled')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-t-distilled')).not.toBeNull();

      // 2) linked study_desk_items.distilled_at
      seedTask('t-desk-distilled', 'ready_for_agent');
      ws.db
        .prepare(
          `INSERT INTO study_desk_items (
             id, kind, title, source_key, task_id, distilled_at, hidden, claim_id, created_at, updated_at
           ) VALUES ('desk-dist', 'web_video', '已成稿', NULL, 't-desk-distilled', ?, 1, 'credential', ?, ?)`
        )
        .run(createdIso, createdIso, createdIso);
      const r2 = await removeVideoTask(
        { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
        { taskId: 't-desk-distilled', actor: 'desktop', nowMs }
      );
      expect(r2).toMatchObject({ ok: false, status: 409, code: 'TASK_DISTILLED' });
      expect(ws.taskStore.getTask('t-desk-distilled')).not.toBeNull();

      // 3) Vault note binding
      const notePack = seedTask('t-vault-bound', 'ready_for_agent');
      const noteAbs = path.join(ws.vaultRoot, 'notes', 'bound.md');
      fs.writeFileSync(
        noteAbs,
        `---\nstudydesk: note\ndistill_task_id: t-vault-bound\ndistill_pack_id: ${notePack}\n---\n\n# 成品笔记\n正文内容\n`,
        'utf8'
      );
      const r3 = await removeVideoTask(
        { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
        { taskId: 't-vault-bound', actor: 'agent', nowMs }
      );
      expect(r3).toMatchObject({ ok: false, status: 409, code: 'TASK_DISTILLED' });
      expect(ws.taskStore.getTask('t-vault-bound')).not.toBeNull();

      // 4) queued / preparing / active session callback / active ASR lease
      seedTask('t-queued', 'queued');
      expect(
        await removeVideoTask(
          { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
          { taskId: 't-queued', actor: 'agent', nowMs }
        )
      ).toMatchObject({ ok: false, status: 409, code: 'TASK_BUSY' });

      seedTask('t-preparing', 'preparing');
      expect(
        await removeVideoTask(
          { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
          { taskId: 't-preparing', actor: 'agent', nowMs }
        )
      ).toMatchObject({ ok: false, status: 409, code: 'TASK_BUSY' });

      seedTask('t-session-busy', 'ready_for_agent');
      expect(
        await removeVideoTask(
          {
            db: ws.db,
            storeRoot: ws.storeRoot,
            vaultRoot: ws.vaultRoot,
            isTaskBusy: (id) => id === 't-session-busy'
          },
          { taskId: 't-session-busy', actor: 'agent', nowMs }
        )
      ).toMatchObject({ ok: false, status: 409, code: 'TASK_BUSY' });

      seedTask('t-asr-lease', 'ready_for_agent');
      const lease = acquireTaskOperationLease('video-distill-task', 't-asr-lease', 'test', 'asr');
      expect(lease.ok).toBe(true);
      try {
        expect(
          await removeVideoTask(
            { db: ws.db, storeRoot: ws.storeRoot, vaultRoot: ws.vaultRoot },
            { taskId: 't-asr-lease', actor: 'agent', nowMs }
          )
        ).toMatchObject({ ok: false, status: 409, code: 'TASK_BUSY' });
      } finally {
        if (lease.ok) releaseTaskOperationLease(lease.lease);
      }

      // Every rejected task still has its row and card intact, and no removed packIds recorded.
      expect(ws.taskStore.getTask('t-queued')).not.toBeNull();
      expect(ws.taskStore.getTask('t-preparing')).not.toBeNull();
      expect(ws.taskStore.getTask('t-session-busy')).not.toBeNull();
      expect(ws.taskStore.getTask('t-asr-lease')).not.toBeNull();
      expect(ws.studyStore.getCardById('card-t-asr-lease')).not.toBeNull();
      expect(readRemovedPackIds(ws.db)).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it('handles managed exclusive, shared, invalid, and external videos safely when deleteVideo=true', async () => {
    const ws = makeWorkspace();
    try {
      const nowMs = Date.parse('2026-12-31T01:00:00Z');
      const createdIso = new Date(nowMs - 60_000).toISOString();
      const trashSpy = vi.fn(async (_absPath: string) => undefined);

      // 1) Exclusive vault-move video -> trashed
      const exclusive = writeVaultVideo(ws.vaultRoot, 'media/videos/exclusive.mp4', Buffer.from('vid-exclusive'));
      ws.taskStore.createTask({
        id: 't-exclusive',
        kind: 'local_video',
        status: 'failed',
        title: '独占视频',
        day,
        videoStorage: 'vault-move',
        vaultVideoRelPath: 'media/videos/exclusive.mp4',
        vaultVideoSha256: exclusive.sha256,
        vaultVideoBytes: exclusive.bytes
      });
      ws.db.prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?').run(createdIso, 't-exclusive');

      const resExclusive = await removeVideoTask(
        { db: ws.db, vaultRoot: ws.vaultRoot, trashItem: trashSpy },
        { taskId: 't-exclusive', actor: 'agent', deleteVideo: true, nowMs }
      );
      expect(resExclusive).toMatchObject({ ok: true, video_result: 'trashed' });
      expect(trashSpy).toHaveBeenCalledTimes(1);
      expect(trashSpy).toHaveBeenCalledWith(fs.realpathSync(exclusive.absPath));
      trashSpy.mockClear();

      // 2) Shared vault-copy video (referenced by another task) -> retained_shared
      const shared = writeVaultVideo(ws.vaultRoot, 'media/videos/shared.mp4', Buffer.from('vid-shared'));
      ws.taskStore.createTask({
        id: 't-shared-1',
        kind: 'local_video',
        status: 'cancelled',
        title: '共享1',
        day,
        videoStorage: 'vault-copy',
        vaultVideoRelPath: 'media/videos/shared.mp4',
        vaultVideoSha256: shared.sha256,
        vaultVideoBytes: shared.bytes
      });
      ws.taskStore.createTask({
        id: 't-shared-2',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '共享2',
        day,
        videoStorage: 'vault-copy',
        vaultVideoRelPath: 'media/videos/shared.mp4',
        vaultVideoSha256: shared.sha256,
        vaultVideoBytes: shared.bytes
      });
      ws.db.prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?').run(createdIso, 't-shared-1');

      const resShared = await removeVideoTask(
        { db: ws.db, vaultRoot: ws.vaultRoot, trashItem: trashSpy },
        { taskId: 't-shared-1', actor: 'agent', deleteVideo: true, nowMs }
      );
      expect(resShared).toMatchObject({ ok: true, video_result: 'retained_shared' });
      expect(trashSpy).not.toHaveBeenCalled();

      // 3) Managed video referenced by a visible desk item -> retained_shared
      const deskShared = writeVaultVideo(
        ws.vaultRoot,
        'media/videos/desk-shared.mp4',
        Buffer.from('vid-desk-shared')
      );
      ws.taskStore.createTask({
        id: 't-desk-shared',
        kind: 'local_video',
        status: 'failed',
        title: '案头共享',
        day,
        videoStorage: 'vault-copy',
        vaultVideoRelPath: 'media/videos/desk-shared.mp4',
        vaultVideoSha256: deskShared.sha256,
        vaultVideoBytes: deskShared.bytes
      });
      ws.db.prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?').run(createdIso, 't-desk-shared');
      ws.db
        .prepare(
          `INSERT INTO study_desk_items (
             id, kind, title, vault_rel_path, hidden, created_at, updated_at
           ) VALUES ('desk-holds-vid', 'local_video', '保留', 'media/videos/desk-shared.mp4', 0, ?, ?)`
        )
        .run(createdIso, createdIso);

      const resDeskShared = await removeVideoTask(
        { db: ws.db, vaultRoot: ws.vaultRoot, trashItem: trashSpy },
        { taskId: 't-desk-shared', actor: 'desktop', deleteVideo: true, nowMs }
      );
      expect(resDeskShared).toMatchObject({ ok: true, video_result: 'retained_shared' });
      expect(trashSpy).not.toHaveBeenCalled();

      // 4) Managed video with mismatched SHA-256 -> retained_invalid
      const tampered = writeVaultVideo(ws.vaultRoot, 'media/videos/tampered.mp4', Buffer.from('vid-tampered'));
      ws.taskStore.createTask({
        id: 't-tampered',
        kind: 'local_video',
        status: 'failed',
        title: '校验不一致',
        day,
        videoStorage: 'vault-move',
        vaultVideoRelPath: 'media/videos/tampered.mp4',
        vaultVideoSha256: '0'.repeat(64),
        vaultVideoBytes: tampered.bytes
      });
      ws.db.prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?').run(createdIso, 't-tampered');
      const resTampered = await removeVideoTask(
        { db: ws.db, vaultRoot: ws.vaultRoot, trashItem: trashSpy },
        { taskId: 't-tampered', actor: 'desktop', deleteVideo: true, nowMs }
      );
      expect(resTampered).toMatchObject({ ok: true, video_result: 'retained_invalid' });
      expect(trashSpy).not.toHaveBeenCalled();

      // 5) External original -> retained_external, never deleted
      const externalAbs = path.join(ws.root, 'external-lecture.mp4');
      fs.writeFileSync(externalAbs, 'external-video');
      ws.taskStore.createTask({
        id: 't-external',
        kind: 'local_video',
        status: 'failed',
        title: '外部视频',
        day,
        localPath: externalAbs,
        videoStorage: 'external'
      });
      ws.db.prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?').run(createdIso, 't-external');

      const resExternal = await removeVideoTask(
        { db: ws.db, vaultRoot: ws.vaultRoot, trashItem: trashSpy },
        { taskId: 't-external', actor: 'agent', deleteVideo: true, nowMs }
      );
      expect(resExternal).toMatchObject({ ok: true, video_result: 'retained_external' });
      expect(trashSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(externalAbs)).toBe(true);
    } finally {
      ws.cleanup();
    }
  });
});

describe('VaultRelPathMigration study_desk_items sync', () => {
  it('migrates directory and single-file note_rel_path accurately without touching prefix-similar siblings', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-stage2b-mig-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'studydesk.db');
    const store = new FlashcardsStore(dbPath);
    store.init();
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE study_desk_items (
          id TEXT PRIMARY KEY,
          note_rel_path TEXT,
          task_id TEXT,
          pack_id TEXT,
          distilled_at TEXT,
          source_key TEXT,
          hidden INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO study_desk_items VALUES
          ('dir-exact', 'notes/课程/lesson1.md', 't1', 'p1', '2026-12-30', 's1', 0),
          ('dir-nested', 'notes/课程/sub/a%_b.md', 't2', 'p2', '2026-12-30', 's2', 1),
          ('dir-sibling', 'notes/课程2/lesson1.md', 't3', 'p3', '2026-12-30', 's3', 0),
          ('file-exact', 'notes/单文件/note.md', 't4', 'p4', '2026-12-30', 's4', 0),
          ('file-similar', 'notes/单文件/note.md.bak', 't5', 'p5', '2026-12-30', 's5', 0);
      `);
      const migration = new VaultRelPathMigration(dbPath);

      expect(
        migration.migrateRelPath({
          oldRelPath: 'notes/课程',
          newRelPath: 'notes/归档/新课程',
          isDirectory: true,
          opId: 'op-dir-1'
        })
      ).toEqual({ ok: true });

      expect(
        migration.migrateRelPath({
          oldRelPath: 'notes/单文件/note.md',
          newRelPath: 'notes/重命名/renamed.md',
          isDirectory: false,
          opId: 'op-file-1'
        })
      ).toEqual({ ok: true });

      // Idempotent replay
      expect(
        migration.migrateRelPath({
          oldRelPath: 'notes/课程',
          newRelPath: 'notes/归档/新课程',
          isDirectory: true,
          opId: 'op-dir-1'
        })
      ).toEqual({ ok: true });

      const rows = db
        .prepare('SELECT id, note_rel_path, task_id, pack_id, hidden FROM study_desk_items ORDER BY id')
        .all();
      expect(rows).toEqual([
        { id: 'dir-exact', note_rel_path: 'notes/归档/新课程/lesson1.md', task_id: 't1', pack_id: 'p1', hidden: 0 },
        { id: 'dir-nested', note_rel_path: 'notes/归档/新课程/sub/a%_b.md', task_id: 't2', pack_id: 'p2', hidden: 1 },
        { id: 'dir-sibling', note_rel_path: 'notes/课程2/lesson1.md', task_id: 't3', pack_id: 'p3', hidden: 0 },
        { id: 'file-exact', note_rel_path: 'notes/重命名/renamed.md', task_id: 't4', pack_id: 'p4', hidden: 0 },
        { id: 'file-similar', note_rel_path: 'notes/单文件/note.md.bak', task_id: 't5', pack_id: 'p5', hidden: 0 }
      ]);
    } finally {
      db.close();
    }
  });
});

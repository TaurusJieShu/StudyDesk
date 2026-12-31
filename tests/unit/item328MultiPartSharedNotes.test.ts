import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import type { PluginKernelContext, VideoDistillServiceApi } from '../../src/core/contracts';
import {
  matchVaultDistillNote,
  scanVaultDistillNotes
} from '../../src/entities/desk/sourceIdentity';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import {
  bindingMatchesTaskPack,
  NotesVault,
  parseDistillNoteBindings,
  parseFrontmatterLists
} from '../../src/entities/notes/notesVault';
import {
  containsForgedSystemBinding,
  splitDocument
} from '../../src/entities/notes/frontmatterCodec';
import { patchFrontmatterBytes } from '../../src/entities/notes/frontmatterPatch';
import {
  resolveVerifiedDistillNote,
  writeDistillNote
} from '../../src/entities/notes/distillNote';
import { createNotesApi, parseNoteWriteRequest } from '../../src/entities/notes/notesApi';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  inspectVaultPublishRecovery,
  recordExclusiveNoteLinked,
  recordExclusiveNoteProof,
  verifySharedBatchCompletion,
  verifyVaultCompletionForTask,
  writeVaultPublishIntent,
  writeVaultPublishReceipt
} from '../../src/plugins/video-distill/vaultPublishJournal';
import { draftHashForMarkdown } from '../../src/plugins/video-distill/aiDraft';
import {
  isPlaceholderDownloadTitle,
  resolveDownloadTitleUpgrade,
  safeDownloadLabel
} from '../../src/plugins/video-distill/service';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { createReceiver } from '../../src/main/receiver';
import { createNoteTools } from '../../scripts/notes-mcp-server.mjs';
import {
  buildPartUrlMap,
  collectBoundOtherDeskNotePaths,
  extractHeadingPartNumber,
  matchVerifiedDeskNote,
  parseFrontmatterSourceUrls,
  resolveCrossPartAnchor,
  scoreDistilledNotes
} from '../../src/renderer/src/features/studyDesk/distilledNoteMatching';
import { renderPaperMarkdown } from '../../src/renderer/src/ui/MarkdownRenderer';
import type { DistillTask } from '../../src/shared/tasks';
import type { StudyDeskItem } from '../../src/shared/studyDeskHomeContract';

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

const URL_P1 = 'https://www.bilibili.com/video/BV1KA411N7Px';
const URL_P1_EXPLICIT = 'https://www.bilibili.com/video/BV1KA411N7Px?p=1&vd_source=abc';
const URL_P2 = 'https://www.bilibili.com/video/BV1KA411N7Px?p=2';
const URL_P3 = 'https://www.bilibili.com/video/BV1KA411N7Px?p=3';

const PACK_P1 = '11111111111111111111111111111111';
const PACK_P2 = '22222222222222222222222222222222';
const PACK_P3 = '33333333333333333333333333333333';
const PACK_WRONG = '99999999999999999999999999999999';

function createTaskFixture(taskStore: TaskStore, overrides: {
  id: string;
  packId: string;
  sourceUrl: string;
  title: string;
  status?: DistillTask['status'];
}): DistillTask {
  const created = taskStore.createTask({
    id: overrides.id,
    kind: 'web_distill',
    status: overrides.status ?? 'ready_for_agent',
    title: overrides.title,
    subject: '深度学习',
    course: '07 自动求导',
    lesson: overrides.title,
    sourceUrl: overrides.sourceUrl,
    localPath: null,
    day: '2026-12-31',
    progress: 100,
    progressLabel: '素材已就绪',
    frameCount: 3,
    segmentCount: 5,
    durationSeconds: 600,
    coverageNote: '已覆盖',
    packId: overrides.packId,
    projectId: null,
    archivedAt: null,
    error: null
  });
  return taskStore.updateTask({ id: created.id, packId: overrides.packId }) ?? created;
}

describe('Item 328: Bilibili multi-part shared finished notes (N:1)', () => {
  it('supports N:1 frontmatter lists (inline & block), vault indexing, desk hydration, and legacy 1:1 notes', () => {
    const root = mkTmp('item328-idx-');
    const vaultRoot = path.join(root, 'vault');
    const dbPath = path.join(root, 'studydesk.db');
    const vault = new NotesVault(vaultRoot);
    vault.init();

    // 1. Write a 3-part shared note with inline arrays via NotesVault.
    const written = vault.writeNote({
      subject: '深度学习',
      course: '07 自动求导',
      lesson: '自动求导 P1-P3 汇总',
      kind: 'other',
      body: '## P1 理论\n\n概念说明 [03:10]\n\n## P2 代码\n\n反向传播实现\n\n## P3 QA\n\n答疑要点',
      extraFrontmatter: {
        distill_task_id: 'task_p1',
        distill_pack_id: PACK_P1,
        distill_task_ids: ['task_p1', 'task_p2', 'task_p3'],
        distill_pack_ids: [PACK_P1, PACK_P2, PACK_P3],
        distill_source_urls: [URL_P1, URL_P2, URL_P3]
      }
    });
    expect(written.ok).toBe(true);
    const sharedPath = written.path!;
    const sharedMarkdown = fs.readFileSync(path.join(vaultRoot, ...sharedPath.split('/')), 'utf8');

    // System binding protections cover the 3 new array keys.
    expect(containsForgedSystemBinding(sharedMarkdown)).toBe(true);
    const parts = splitDocument(Buffer.from(sharedMarkdown));
    for (const key of ['distill_task_ids', 'distill_pack_ids', 'distill_source_urls']) {
      expect(parts.properties.find((p) => p.key === key)?.isSystemBinding).toBe(true);
      const patched = patchFrontmatterBytes(Buffer.from(sharedMarkdown), [
        { op: 'delete_property', key }
      ]);
      expect(patched.ok).toBe(false);
    }

    // 2. Also write a hand-authored YAML block-list shared note in a separate lesson.
    const blockRelPath = 'notes/深度学习/08 优化器/优化器汇总.md';
    const blockAbs = path.join(vaultRoot, ...blockRelPath.split('/'));
    fs.mkdirSync(path.dirname(blockAbs), { recursive: true });
    const blockContent = [
      '---',
      'studydesk: note',
      'kind: "笔记"',
      'subject: "深度学习"',
      'course: "08 优化器"',
      'lesson: "优化器汇总"',
      'organized_by: "agent"',
      'distill_task_id: "task_b1"',
      'distill_pack_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
      'distill_task_ids:',
      '  - task_b1',
      '  - "task_b2"',
      'distill_pack_ids:',
      '  - aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '  - bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'distill_source_urls:',
      `  - "${URL_P1}"`,
      `  - "${URL_P2}"`,
      '---',
      '',
      '# 优化器汇总',
      '',
      '内容非空。',
      ''
    ].join('\n');
    fs.writeFileSync(blockAbs, blockContent, 'utf8');

    // 3. Also write a legacy scalar-only 1:1 note.
    const legacyWrite = vault.writeNote({
      subject: '深度学习',
      course: '01 线性代数',
      lesson: '矩阵乘法',
      kind: 'other',
      body: '# 矩阵乘法\n\n经典单任务笔记。',
      extraFrontmatter: {
        distill_task_id: 'task_legacy',
        distill_pack_id: 'cccccccccccccccccccccccccccccccc'
      }
    });
    expect(legacyWrite.ok).toBe(true);

    // 4. Write a note with duplicate conflicting scalar keys — must still be skipped by scanner.
    const badAbs = path.join(vaultRoot, 'notes/深度学习/冲突/坏笔记.md');
    fs.mkdirSync(path.dirname(badAbs), { recursive: true });
    fs.writeFileSync(
      badAbs,
      [
        '---',
        'studydesk: note',
        'distill_task_id: task_dup_a',
        'distill_task_id: task_dup_b',
        'distill_pack_id: dddddddddddddddddddddddddddddddd',
        '---',
        '',
        '冲突内容。'
      ].join('\n'),
      'utf8'
    );

    // Parser checks.
    expect(parseFrontmatterLists(sharedMarkdown).distill_task_ids).toEqual([
      'task_p1',
      'task_p2',
      'task_p3'
    ]);
    expect(parseDistillNoteBindings(blockContent)).toEqual({
      isStudyDeskNote: true,
      taskId: 'task_b1',
      packId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      taskIds: ['task_b1', 'task_b2'],
      packIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      sourceUrls: [URL_P1, URL_P2]
    });

    // Vault findDistillNotes checks.
    for (const tid of ['task_p1', 'task_p2', 'task_p3']) {
      const found = vault.findDistillNotes(tid);
      expect(found.map((entry) => entry.relPath)).toEqual([sharedPath]);
    }
    expect(vault.findDistillNotes('task_b2').map((entry) => entry.relPath)).toEqual([blockRelPath]);
    expect(vault.findDistillNotes('task_legacy').map((entry) => entry.relPath)).toEqual([
      legacyWrite.path
    ]);
    expect(vault.findDistillNotes('task_unrelated')).toEqual([]);

    // Scanner & matcher checks.
    const index = scanVaultDistillNotes(vaultRoot);
    for (const [tid, pid] of [
      ['task_p1', PACK_P1],
      ['task_p2', PACK_P2],
      ['task_p3', PACK_P3]
    ] as const) {
      const matched = matchVaultDistillNote(index, { taskId: tid, packId: pid });
      expect(matched.status).toBe('verified');
      expect(matched.note?.relPath).toBe(sharedPath);
    }
    // Wrong packId still reports pack_mismatch.
    const mismatch = matchVaultDistillNote(index, { taskId: 'task_p2', packId: PACK_WRONG });
    expect(mismatch.status).toBe('conflict');
    expect(mismatch.reason).toBe('pack_mismatch');
    // Block-list shared note works identically.
    expect(
      matchVaultDistillNote(index, {
        taskId: 'task_b2',
        packId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      }).status
    ).toBe('verified');
    // Legacy 1:1 note remains 100% compatible.
    expect(
      matchVaultDistillNote(index, {
        taskId: 'task_legacy',
        packId: 'cccccccccccccccccccccccccccccccc'
      }).note?.relPath
    ).toBe(legacyWrite.path);
    // Duplicate conflicting scalar keys are not indexed.
    expect(index.byTaskId.has('task_dup_a')).toBe(false);
    expect(index.byTaskId.has('task_dup_b')).toBe(false);

    // Desk hydration: all 3 parts resolve to the same shared note with no note_missing/conflict.
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot, backfillOnInit: false });
    desk.init();
    try {
      const p1 = createTaskFixture(taskStore, {
        id: 'task_p1',
        packId: PACK_P1,
        sourceUrl: URL_P1,
        title: '07 自动求导 P1',
        status: 'ready_for_agent'
      });
      const p2 = createTaskFixture(taskStore, {
        id: 'task_p2',
        packId: PACK_P2,
        sourceUrl: URL_P2,
        title: '07 自动求导 P2',
        status: 'ready_for_agent'
      });
      const p3 = createTaskFixture(taskStore, {
        id: 'task_p3',
        packId: PACK_P3,
        sourceUrl: URL_P3,
        title: '07 自动求导 P3',
        status: 'ready_for_agent'
      });
      desk.backfillExistingDistillSources();
      const listed = desk.listItems({ hidden: null });
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.items).toHaveLength(3);
        for (const row of listed.items) {
          expect(row.status).toBe('video_distilled');
        }
      }
      // Unhide the 3 backfilled fixture rows so getSnapshot() returns them as visible desk items.
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare('UPDATE study_desk_items SET hidden = 0').run();
      } finally {
        db.close();
      }
      const snapshot = desk.getSnapshot();
      for (const t of [p1, p2, p3]) {
        const item = snapshot.items.find((entry) => entry.taskId === t.id);
        expect(item).toBeDefined();
        expect(item!.status).toBe('video_distilled');
        expect(item!.noteRelPath).toBe(sharedPath);
        expect(item!.noteMissing).toBe(false);
        expect(item!.noteConflict).toBe(false);
      }

      // Renderer distilledNoteMatching keeps shared note visible for P1/P2/P3
      // and never puts it in boundOtherRelPaths.
      const boundOtherForP2 = collectBoundOtherDeskNotePaths(snapshot, URL_P2);
      expect(boundOtherForP2.has(sharedPath)).toBe(false);
      expect(matchVerifiedDeskNote(snapshot, URL_P2)?.relPath).toBe(sharedPath);
      expect(matchVerifiedDeskNote(snapshot, URL_P3)?.relPath).toBe(sharedPath);

      const notesList = vault.listNotes();
      const fallbackMatch = scoreDistilledNotes(
        notesList,
        {
          currentCourseUrl: URL_P2,
          courseTitle: '07 自动求导',
          lessonLabel: '自动求导 P1-P3 汇总',
          boundOtherRelPaths: boundOtherForP2
        },
        null
      );
      expect(fallbackMatch.preferredRelPath).toBe(sharedPath);

      // Single-part note P1 must still NOT auto-fallback onto P2.
      const singleP1 = vault.writeNote({
        subject: '深度学习',
        course: '09 卷积',
        lesson: 'P1 基础',
        kind: 'other',
        body: '# P1 基础\n\n单 P 内容。'
      });
      expect(singleP1.ok).toBe(true);
      const singleFallback = scoreDistilledNotes(
        vault.listNotes(),
        {
          currentCourseUrl: URL_P2,
          courseTitle: '09 卷积',
          lessonLabel: 'P1 基础',
          boundOtherRelPaths: new Set<string>()
        },
        null
      );
      expect(singleFallback.preferredRelPath).toBeNull();

      // External taskless write must still refuse to overwrite shared note.
      const externalAttempt = vault.writeNote({
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '自动求导 P1-P3 汇总',
        kind: 'other',
        body: '# 被覆盖的内容',
        overwrite: true,
        preserveDistillBinding: true
      });
      expect(externalAttempt.ok).toBe(false);
      expect(externalAttempt.conflict).toBe(true);

      // Shared note with desk item pointing to P1/P2/P3 preserves verify semantics.
      const syntheticDeskSnapshot = {
        items: [
          {
            id: 'desk_1',
            kind: 'web_video',
            hidden: false,
            noteConflict: false,
            sourceUrl: URL_P1,
            noteRelPath: sharedPath,
            taskId: 'task_p1',
            packId: PACK_P1
          } as StudyDeskItem,
          {
            id: 'desk_2',
            kind: 'web_video',
            hidden: false,
            noteConflict: false,
            sourceUrl: URL_P2,
            noteRelPath: sharedPath,
            taskId: 'task_p2',
            packId: PACK_P2
          } as StudyDeskItem
        ]
      };
      expect(collectBoundOtherDeskNotePaths(syntheticDeskSnapshot, URL_P2).has(sharedPath)).toBe(
        false
      );
    } finally {
      desk.close();
      taskStore.close();
    }
  });

  it('supports write_note + mark_task_distilled multi-source loop via receiver and MCP tools with strict 409 guards', async () => {
    const root = mkTmp('item328-mcp-');
    const vaultRoot = path.join(root, 'vault');
    const storeRoot = path.join(root, 'store');
    const dbPath = path.join(root, 'studydesk.db');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.mkdirSync(storeRoot, { recursive: true });

    const studyStore = new StudyStore(storeRoot);
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot, backfillOnInit: false });
    desk.init();
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const p1 = createTaskFixture(taskStore, {
      id: 'task_mp_p1',
      packId: PACK_P1,
      sourceUrl: URL_P1_EXPLICIT,
      title: '07 自动求导 p01 理论'
    });
    const p2 = createTaskFixture(taskStore, {
      id: 'task_mp_p2',
      packId: PACK_P2,
      sourceUrl: URL_P2,
      title: '07 自动求导 p02 反向传播'
    });
    const p3 = createTaskFixture(taskStore, {
      id: 'task_mp_p3',
      packId: PACK_P3,
      sourceUrl: URL_P3,
      title: '07 自动求导 p03 QA'
    });
    const unrelated = createTaskFixture(taskStore, {
      id: 'task_other',
      packId: PACK_WRONG,
      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '无关课程'
    });
    desk.backfillExistingDistillSources();
    const listedMcp = desk.listItems({ hidden: null });
    if (listedMcp.ok) {
      for (const row of listedMcp.items) {
        if (row.hidden) desk.updateItem({ id: row.id, hidden: false });
      }
    }

    const notesApi = createNotesApi({
      store: studyStore,
      vaultRoot,
      defaultDay: () => '2026-12-31',
      exportRoot: path.join(root, 'exports'),
      apiBase: () => 'http://127.0.0.1:0',
      getTask: (id) => taskStore.getTask(id),
      onDistillNotePublished: (task, relPath) => {
        taskStore.recordPublishedDistillNote({
          taskId: task.id,
          noteRelPath: relPath,
          packId: task.packId ?? null
        });
      }
    });

    const token = 'test-token-item328';
    const receiver = await createReceiver({
      token,
      port: 0,
      host: '127.0.0.1',
      onCapture: () => ({ error: 'unused' }),
      notes: notesApi,
      tasks: taskStore,
      notesVault: vault
    });

    const mcp = createNoteTools({ apiUrl: receiver.url, token });
    const sharedBody = [
      '# 07 自动求导（P1-P3 汇总）',
      '',
      '## P1 理论',
      '导数定义与链式法则 [03:10]。',
      '',
      '## P2 代码',
      '反向传播张量梯度实现 [P2 04:15]。',
      '',
      '## P3 QA',
      '高阶导数与内存释放 [P3 01:02:03]。'
    ].join('\n');

    try {
      // Seed a user manual note — must NEVER be overwritten by multi-source write_note.
      const manualWrite = vault.writeNote({
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '手工笔记',
        kind: 'other',
        body: '# 用户手工笔记\n\n绝对不可覆盖。'
      });
      expect(manualWrite.ok).toBe(true);
      const overwriteManual = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '手工笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: p2.id, pack_id: PACK_P2 }],
        body: sharedBody
      });
      expect(overwriteManual.isError).toBe(true);
      expect(overwriteManual.structuredContent?.status).toBe(409);

      // Write an unrelated task's note — must NOT be overwritten by P1/P2/P3.
      const unrelatedWrite = writeDistillNote(vault, unrelated, {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '无关成品',
        body: '# 无关任务笔记'
      });
      expect(unrelatedWrite.ok).toBe(true);
      const overwriteUnrelated = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '无关成品',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: p2.id, pack_id: PACK_P2 }],
        body: sharedBody
      });
      expect(overwriteUnrelated.isError).toBe(true);
      expect(overwriteUnrelated.structuredContent?.status).toBe(409);

      // Mismatched additional pack_id is rejected with 409.
      const badPack = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '汇总笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: p2.id, pack_id: PACK_WRONG }],
        body: sharedBody
      });
      expect(badPack.isError).toBe(true);
      expect(badPack.structuredContent?.status).toBe(409);

      // Unrelated task already bound to another note cannot join a different shared note.
      const conflictBound = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '汇总笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: unrelated.id, pack_id: PACK_WRONG }],
        body: sharedBody
      });
      expect(conflictBound.isError).toBe(true);
      expect(conflictBound.structuredContent?.status).toBe(409);
      expect(String(conflictBound.structuredContent?.error)).toContain(unrelated.id);

      // Happy path: write 3-part shared note once with additional_sources (including duplicate P1 dedupe).
      const writtenRes = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '汇总笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [
          { task_id: p1.id, pack_id: PACK_P1 },
          { task_id: p2.id, pack_id: PACK_P2 },
          { taskId: p3.id, packId: PACK_P3 }
        ],
        body: sharedBody
      });
      expect(writtenRes.isError).toBeFalsy();
      const writtenJson = JSON.parse(writtenRes.content[0]!.text) as { ok: boolean; path: string };
      expect(writtenJson.ok).toBe(true);
      const sharedRelPath = writtenJson.path;
      const diskContent = fs.readFileSync(
        path.join(vaultRoot, ...sharedRelPath.split('/')),
        'utf8'
      );
      expect(parseDistillNoteBindings(diskContent)).toEqual({
        isStudyDeskNote: true,
        taskId: p1.id,
        packId: PACK_P1,
        taskIds: [p1.id, p2.id, p3.id],
        packIds: [PACK_P1, PACK_P2, PACK_P3],
        sourceUrls: [URL_P1, URL_P2, URL_P3]
      });

      // Idempotent retry with camelCase additionalSources reuses existing file.
      const retryRes = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '汇总笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additionalSources: [
          { taskId: p2.id, packId: PACK_P2 },
          { taskId: p3.id, packId: PACK_P3 }
        ],
        body: sharedBody
      });
      expect(retryRes.isError).toBeFalsy();
      const retryJson = JSON.parse(retryRes.content[0]!.text) as {
        ok: boolean;
        reused?: boolean;
        path: string;
      };
      expect(retryJson.ok).toBe(true);
      expect(retryJson.reused).toBe(true);
      expect(retryJson.path).toBe(sharedRelPath);

      // Different body on same shared note is rejected with 409.
      const diffBody = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '汇总笔记',
        taskId: p1.id,
        packId: PACK_P1,
        additional_sources: [
          { task_id: p2.id, pack_id: PACK_P2 },
          { task_id: p3.id, pack_id: PACK_P3 }
        ],
        body: `${sharedBody}\n\n额外变更。`
      });
      expect(diffBody.isError).toBe(true);
      expect(diffBody.structuredContent?.status).toBe(409);

      // Verification helpers accept P1, P2, P3 and reject wrong pack.
      expect(resolveVerifiedDistillNote(vault, p2, sharedRelPath).ok).toBe(true);
      expect(resolveVerifiedDistillNote(vault, { id: p2.id, packId: PACK_WRONG }, sharedRelPath).ok).toBe(
        false
      );
      expect(verifyVaultCompletionForTask({ vault, task: p3, notePath: sharedRelPath }).error).toBeNull();

      // Atomic batch failure: if P3 packId is wrong, NONE of P1/P2/P3 flip to distilled.
      const badBatchMark = await mcp.callTool('mark_task_distilled', {
        task_id: p1.id,
        pack_id: PACK_P1,
        note_path: sharedRelPath,
        additional_sources: [
          { task_id: p2.id, pack_id: PACK_P2 },
          { task_id: p3.id, pack_id: PACK_WRONG }
        ]
      });
      expect(badBatchMark.isError).toBe(true);
      expect(badBatchMark.structuredContent?.status).toBe(409);
      expect(taskStore.getTask(p1.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(p2.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(p3.id)?.status).toBe('ready_for_agent');

      // Single-task completion on P2 using snake_case task_id/pack_id + note_path succeeds.
      const markP2 = await mcp.callTool('mark_task_distilled', {
        task_id: p2.id,
        pack_id: PACK_P2,
        note_path: sharedRelPath
      });
      expect(markP2.isError).toBeFalsy();
      expect(taskStore.getTask(p2.id)?.status).toBe('distilled');

      // Batch completion across P1 + P2 (already distilled) + P3 completes cleanly.
      const batchMark = await mcp.callTool('mark_task_distilled', {
        taskId: p1.id,
        packId: PACK_P1,
        note_path: sharedRelPath,
        additional_sources: [
          { task_id: p2.id, pack_id: PACK_P2 },
          { task_id: p3.id, pack_id: PACK_P3 }
        ]
      });
      expect(batchMark.isError).toBeFalsy();
      const batchJson = JSON.parse(batchMark.content[0]!.text) as {
        ok: boolean;
        results: Array<{ taskId: string; status: string; alreadyDistilled: boolean; notePath?: string }>;
      };
      expect(batchJson.ok).toBe(true);
      expect(batchJson.results.map((r) => [r.taskId, r.status, r.alreadyDistilled])).toEqual([
        [p1.id, 'distilled', false],
        [p2.id, 'distilled', true],
        [p3.id, 'distilled', false]
      ]);
      for (const tid of [p1.id, p2.id, p3.id]) {
        expect(taskStore.getTask(tid)?.status).toBe('distilled');
        const item = desk.getSnapshot().items.find((entry) => entry.taskId === tid);
        expect(item?.status).toBe('video_distilled');
        expect(item?.noteRelPath).toBe(sharedRelPath);
      }

      // Check parseNoteWriteRequest rejects ambiguous dual fields or non-array additional_sources.
      expect(
        parseNoteWriteRequest({
          subject: 's',
          course: 'c',
          lesson: 'l',
          body: 'b',
          taskId: p1.id,
          additional_sources: [],
          additionalSources: []
        })
      ).toBeNull();
      expect(
        parseNoteWriteRequest({
          subject: 's',
          course: 'c',
          lesson: 'l',
          body: 'b',
          taskId: p1.id,
          additional_sources: 'not-an-array'
        })
      ).toBeNull();
      expect(
        parseNoteWriteRequest({
          subject: 's',
          course: 'c',
          lesson: 'l',
          body: 'b',
          additional_sources: [{ task_id: p2.id }]
        })
      ).toBeNull();
    } finally {
      await receiver.close();
      desk.close();
      taskStore.close();
      studyStore.close();
    }
  });

  it('accepts shared multi-P notes in vaultPublishJournal recovery check for sibling tasks', () => {
    const root = mkTmp('item328-journal-');
    const vaultRoot = path.join(root, 'vault');
    const draftsDir = path.join(root, 'drafts');
    fs.mkdirSync(draftsDir, { recursive: true });
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const body = '# 多 P 共享笔记\n\n核验发布日志。';
    const relPath = vault.noteRelPath('深度学习', '07 自动求导', '共享稿', 'other');
    const intent = writeVaultPublishIntent(draftsDir, {
      taskId: 'task_j2',
      packId: PACK_P2,
      draftHash: draftHashForMarkdown(body),
      generationSeq: 0,
      relPath,
      source: 'mcp',
      vault
    });
    const written = vault.writeNote(
      {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '共享稿',
        kind: 'other',
        body,
        extraFrontmatter: {
          distill_task_id: 'task_j1',
          distill_pack_id: PACK_P1,
          distill_task_ids: ['task_j1', 'task_j2'],
          distill_pack_ids: [PACK_P1, PACK_P2],
          distill_source_urls: [URL_P1, URL_P2]
        }
      },
      (proof) => recordExclusiveNoteProof(draftsDir, intent, proof, vault),
      (proof) => recordExclusiveNoteLinked(draftsDir, intent, proof)
    );
    expect(written.ok).toBe(true);
    writeVaultPublishReceipt(vault, draftsDir, relPath, 'task_j2', { livePackId: PACK_P2 });
    const recovery = inspectVaultPublishRecovery({
      vault,
      draftsDir,
      taskId: 'task_j2',
      livePackId: PACK_P2,
      taskStatus: 'ready_for_agent'
    });
    expect(recovery.state).toBe('recoverable');
    const wrongRecovery = inspectVaultPublishRecovery({
      vault,
      draftsDir,
      taskId: 'task_j2',
      livePackId: PACK_WRONG,
      taskStatus: 'ready_for_agent'
    });
    expect(wrongRecovery.state).toBe('conflict');
  });

  it('preserves · P<N> in safeDownloadLabel and upgrades placeholder titles without overwriting user titles', () => {
    expect(safeDownloadLabel(URL_P1)).toBe('www.bilibili.com/video/BV1KA411N7Px');
    expect(safeDownloadLabel(URL_P1_EXPLICIT)).toBe('www.bilibili.com/video/BV1KA411N7Px');
    expect(safeDownloadLabel(URL_P2)).toBe('www.bilibili.com/video/BV1KA411N7Px · P2');
    expect(safeDownloadLabel(URL_P3)).toBe('www.bilibili.com/video/BV1KA411N7Px · P3');

    expect(isPlaceholderDownloadTitle('BV1KA411N7Px', URL_P1)).toBe(true);
    expect(isPlaceholderDownloadTitle('BV1KA411N7Px · P2', URL_P2)).toBe(true);
    expect(isPlaceholderDownloadTitle('www.bilibili.com/video/BV1KA411N7Px · P2', URL_P2)).toBe(true);
    expect(isPlaceholderDownloadTitle('www.bilibili.com/video/BV1KA411N7Px', URL_P2)).toBe(true);
    expect(isPlaceholderDownloadTitle('07 自动求导（我的手填标题）', URL_P2)).toBe(false);

    // Placeholder title (even if passed as explicitTitle by MCP parsed.label) upgrades title/course/lesson.
    const upgraded = resolveDownloadTitleUpgrade({
      url: URL_P2,
      initialTitle: 'BV1KA411N7Px · P2',
      explicitTitle: true,
      initialCourse: 'BV1KA411N7Px · P2',
      initialLesson: 'BV1KA411N7Px · P2',
      metadataTitle: '07 自动求导 p02 反向传播'
    });
    expect(upgraded).toEqual({
      title: '07 自动求导 p02 反向传播',
      course: '07 自动求导 p02 反向传播',
      lesson: '07 自动求导 p02 反向传播',
      upgraded: true
    });

    // User-typed explicit title must NOT be overwritten.
    const preserved = resolveDownloadTitleUpgrade({
      url: URL_P2,
      initialTitle: '反向传播精讲（我的版本）',
      explicitTitle: true,
      initialCourse: '深度学习自修',
      initialLesson: '第 7 讲 P2',
      metadataTitle: '07 自动求导 p02 反向传播'
    });
    expect(preserved).toEqual({
      title: '反向传播精讲（我的版本）',
      course: '深度学习自修',
      lesson: '第 7 讲 P2',
      upgraded: false
    });
  });

  it('resolves cross-P time anchors from distill_source_urls, explicit P<N>, and P<N> headings while keeping single-P unchanged', () => {
    const inlineMd = [
      '---',
      'studydesk: note',
      `distill_source_urls: ["${URL_P1}", "${URL_P2}", "${URL_P3}"]`,
      '---',
      '## P1 理论',
      '详见 [05:20]',
      '## P2 代码实现',
      '回看 [P1 03:10] 与 P2 t=04:15',
      '### P3 QA 答疑',
      '结尾 [P3 01:02:03]'
    ].join('\n');
    const blockMd = [
      '---',
      'studydesk: note',
      'distill_source_urls:',
      `  - ${URL_P1}`,
      `  - ${URL_P2}`,
      `  - ${URL_P3}`,
      '---',
      '# 汇总'
    ].join('\n');

    expect(parseFrontmatterSourceUrls(inlineMd)).toEqual([URL_P1, URL_P2, URL_P3]);
    expect(parseFrontmatterSourceUrls(blockMd)).toEqual([URL_P1, URL_P2, URL_P3]);

    const partMap = buildPartUrlMap(parseFrontmatterSourceUrls(inlineMd), URL_P2);
    expect(partMap.get(1)).toBe(URL_P1);
    expect(partMap.get(2)).toBe(URL_P2);
    expect(partMap.get(3)).toBe(URL_P3);

    expect(extractHeadingPartNumber('P1 理论')).toBe(1);
    expect(extractHeadingPartNumber('P2 代码实现')).toBe(2);
    expect(extractHeadingPartNumber('P3 QA 答疑')).toBe(3);
    expect(extractHeadingPartNumber('第二部分（P2）')).toBe(2);
    expect(extractHeadingPartNumber('P1-P3 总览')).toBeNull();

    // Viewing from P2 page:
    expect(
      resolveCrossPartAnchor({
        token: '[P1 03:10]',
        currentCourseUrl: URL_P2,
        partUrlMap: partMap,
        sectionPartNumber: 2
      })
    ).toEqual({ seconds: 190, partNumber: 1, courseUrl: URL_P1 });

    expect(
      resolveCrossPartAnchor({
        token: '[05:20]',
        currentCourseUrl: URL_P2,
        partUrlMap: partMap,
        sectionPartNumber: extractHeadingPartNumber('P1 理论')
      })
    ).toEqual({ seconds: 320, partNumber: 1, courseUrl: URL_P1 });

    expect(
      resolveCrossPartAnchor({
        token: '[P3 01:02:03]',
        currentCourseUrl: URL_P2,
        partUrlMap: partMap,
        sectionPartNumber: 2
      })
    ).toEqual({ seconds: 3723, partNumber: 3, courseUrl: URL_P3 });

    expect(
      resolveCrossPartAnchor({
        token: 'P2 t=04:15',
        currentCourseUrl: URL_P1,
        partUrlMap: partMap,
        sectionPartNumber: 1
      })
    ).toEqual({ seconds: 255, partNumber: 2, courseUrl: URL_P2 });

    // Ordinary single-P note (no distill_source_urls): zero side effects.
    const emptyMap = buildPartUrlMap([], URL_P2);
    expect(emptyMap.size).toBe(0);
    expect(
      resolveCrossPartAnchor({
        token: '[05:20]',
        currentCourseUrl: URL_P2,
        partUrlMap: emptyMap,
        sectionPartNumber: 1
      })
    ).toEqual({ seconds: 320, partNumber: null, courseUrl: URL_P2 });

    // Real renderPaperMarkdown behavior: heading context + explicit P<N> + overview reset.
    const renderedMd = [
      '---',
      'studydesk: note',
      `distill_source_urls: ["${URL_P1}", "${URL_P2}", "${URL_P3}"]`,
      '---',
      '## P1-P3 总览',
      '总览 [00:30]',
      '## P1 理论',
      '详见 [05:20]',
      '### 细节',
      '继承 [06:00]',
      '## P2 代码实现',
      '跨 P 回看 [P1 03:10] 与 P2 t=04:15 及 t=09:00',
      '### P3 QA 答疑',
      '结尾 [P3 01:02:03]',
      '## 总结',
      '回到当前页 [01:00]'
    ].join('\n');
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        renderPaperMarkdown(renderedMd, {
          currentCourseUrl: URL_P2,
          partUrlMap: partMap,
          stripYamlFrontmatter: true,
          onSeek: () => {}
        })
      )
    );
    const anchors = [...html.matchAll(/<button[^>]*class="md-time-anchor"[^>]*>([^<]*)<\/button>/g)].map(
      (match) => {
        const tag = match[0];
        const sec = /data-anchor-seconds="(\d+)"/.exec(tag)?.[1] ?? '';
        const part = /data-anchor-part="(\d+)"/.exec(tag)?.[1] ?? '';
        const url = /data-anchor-url="([^"]*)"/.exec(tag)?.[1]?.replace(/&amp;/g, '&') ?? '';
        return { sec: Number(sec), part: part ? Number(part) : null, url, label: match[1] };
      }
    );
    expect(anchors).toEqual([
      { sec: 30, part: null, url: '', label: '0:30 ↗' },
      { sec: 320, part: 1, url: URL_P1, label: '5:20 ↗' },
      { sec: 360, part: 1, url: URL_P1, label: '6:00 ↗' },
      { sec: 190, part: 1, url: URL_P1, label: 'P1 3:10 ↗' },
      { sec: 255, part: 2, url: URL_P2, label: 'P2 4:15 ↗' },
      { sec: 540, part: 2, url: URL_P2, label: '9:00 ↗' },
      { sec: 3723, part: 3, url: URL_P3, label: 'P3 1:02:03 ↗' },
      { sec: 60, part: null, url: '', label: '1:00 ↗' }
    ]);
  });

  // -------------------------------------------------------------------------
  // Astra R1 regression coverage (1 P0 + 5 P1 + 4 P2)
  // -------------------------------------------------------------------------

  it('P0-1: blocks taskless MCP write_note overwrite on manual notes (with or without empty additional_sources)', async () => {
    const root = mkTmp('item328-p0-1-');
    const vaultRoot = path.join(root, 'vault');
    const storeRoot = path.join(root, 'store');
    const dbPath = path.join(root, 'studydesk.db');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.mkdirSync(storeRoot, { recursive: true });

    const studyStore = new StudyStore(storeRoot);
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const vault = new NotesVault(vaultRoot);
    vault.init();
    const notesApi = createNotesApi({
      store: studyStore,
      vaultRoot,
      defaultDay: () => '2026-12-31',
      exportRoot: path.join(root, 'exports'),
      apiBase: () => 'http://127.0.0.1:0',
      getTask: (id) => taskStore.getTask(id)
    });
    const token = 'token-p0-1';
    const receiver = await createReceiver({
      token,
      port: 0,
      host: '127.0.0.1',
      onCapture: () => ({ error: 'unused' }),
      notes: notesApi,
      tasks: taskStore,
      notesVault: vault
    });
    const mcp = createNoteTools({ apiUrl: receiver.url, token });
    try {
      const relPath = vault.noteRelPath('数学', '高等数学', '手工成品笔记', 'other');
      const absPath = path.join(vaultRoot, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      const original = '# 我的手工成品笔记\n\n绝对不能被无任务 write_note 覆盖。\n';
      fs.writeFileSync(absPath, original, 'utf8');

      const withoutArray = await mcp.callTool('write_note', {
        subject: '数学',
        course: '高等数学',
        lesson: '手工成品笔记',
        body: '# 企图覆盖',
        overwrite: true
      });
      expect(withoutArray.isError).toBe(true);
      expect(withoutArray.structuredContent?.status).toBe(409);
      expect(fs.readFileSync(absPath, 'utf8')).toBe(original);

      const withEmptyArray = await mcp.callTool('write_note', {
        subject: '数学',
        course: '高等数学',
        lesson: '手工成品笔记',
        body: '# 企图借空数组覆盖',
        overwrite: true,
        additional_sources: []
      });
      expect(withEmptyArray.isError).toBe(true);
      expect(withEmptyArray.structuredContent?.status).toBe(409);
      expect(fs.readFileSync(absPath, 'utf8')).toBe(original);

      // Even on a non-existent target, taskless write with additional_sources: [] is rejected.
      const freshTarget = vault.noteRelPath('数学', '高等数学', '新路径空数组', 'other');
      const freshRes = await mcp.callTool('write_note', {
        subject: '数学',
        course: '高等数学',
        lesson: '新路径空数组',
        body: '# 不应写入',
        additional_sources: []
      });
      expect(freshRes.isError).toBe(true);
      expect(freshRes.structuredContent?.status).toBe(409);
      expect(fs.existsSync(path.join(vaultRoot, ...freshTarget.split('/')))).toBe(false);

      // Direct vault.writeNote with preserveDistillBinding also refuses overwrite on manual files.
      const directAttempt = vault.writeNote({
        subject: '数学',
        course: '高等数学',
        lesson: '手工成品笔记',
        kind: 'other',
        body: '# 绕过尝试',
        overwrite: true,
        preserveDistillBinding: true
      });
      expect(directAttempt.ok).toBe(false);
      expect(directAttempt.conflict).toBe(true);
      expect(fs.readFileSync(absPath, 'utf8')).toBe(original);
    } finally {
      await receiver.close();
      taskStore.close();
      studyStore.close();
    }
  });

  it('P1-1: enforces strict positional (taskIds[i], packIds[i]) pairing and rejects cross mismatches', () => {
    const root = mkTmp('item328-p1-1-');
    const vaultRoot = path.join(root, 'vault');
    const draftsDir = path.join(root, 'drafts');
    fs.mkdirSync(draftsDir, { recursive: true });
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const body = '# 交叉配对测试\n\n正文非空。';
    const relPath = vault.noteRelPath('深度学习', '07 自动求导', '配对核验', 'other');
    const intent = writeVaultPublishIntent(draftsDir, {
      taskId: 'task_x1',
      packId: PACK_P2,
      draftHash: draftHashForMarkdown(body),
      generationSeq: 0,
      relPath,
      source: 'mcp',
      vault
    });
    const written = vault.writeNote(
      {
        subject: '深度学习',
        course: '07 自动求导',
        lesson: '配对核验',
        kind: 'other',
        body,
        extraFrontmatter: {
          distill_task_id: 'task_x1',
          distill_pack_id: PACK_P1,
          distill_task_ids: ['task_x1', 'task_x2'],
          distill_pack_ids: [PACK_P1, PACK_P2],
          distill_source_urls: [URL_P1, URL_P2]
        }
      },
      (proof) => recordExclusiveNoteProof(draftsDir, intent, proof, vault),
      (proof) => recordExclusiveNoteLinked(draftsDir, intent, proof)
    );
    expect(written.ok).toBe(true);

    // Valid positional pairs succeed; swapped pairs fail with pack_mismatch everywhere.
    const index = scanVaultDistillNotes(vaultRoot);
    expect(matchVaultDistillNote(index, { taskId: 'task_x1', packId: PACK_P1 }).status).toBe(
      'verified'
    );
    expect(matchVaultDistillNote(index, { taskId: 'task_x2', packId: PACK_P2 }).status).toBe(
      'verified'
    );
    for (const [tid, pid] of [
      ['task_x1', PACK_P2],
      ['task_x2', PACK_P1]
    ] as const) {
      const deskMatch = matchVaultDistillNote(index, { taskId: tid, packId: pid });
      expect(deskMatch.status).toBe('conflict');
      expect(deskMatch.reason).toBe('pack_mismatch');

      const verified = resolveVerifiedDistillNote(vault, { id: tid, packId: pid }, relPath);
      expect(verified.ok).toBe(false);
      if (!verified.ok) expect(verified.error).toContain('pack_mismatch');
    }

    const journalMismatch = inspectVaultPublishRecovery({
      vault,
      draftsDir,
      taskId: 'task_x1',
      livePackId: PACK_P2,
      taskStatus: 'ready_for_agent'
    });
    expect(journalMismatch.state).toBe('conflict');
    if (journalMismatch.state === 'conflict') {
      expect(journalMismatch.reason).toContain('pack_mismatch');
    }

    // Two tasks sharing the same packId keep aligned packIds of equal length (no dedupe shift).
    const samePackWrite = writeDistillNote(
      vault,
      { id: 'task_sp1', packId: PACK_P1, status: 'ready_for_agent', sourceUrl: URL_P1 },
      { subject: '深度学习', course: '07 自动求导', lesson: '同包双任务', body: '# 同包双任务\n\n内容。' },
      PACK_P1,
      undefined,
      undefined,
      {
        additionalTasks: [
          { id: 'task_sp2', packId: PACK_P1, status: 'ready_for_agent', sourceUrl: URL_P2 }
        ]
      }
    );
    expect(samePackWrite.ok).toBe(true);
    const samePackMd = fs.readFileSync(path.join(vaultRoot, ...samePackWrite.path!.split('/')), 'utf8');
    const samePackBindings = parseDistillNoteBindings(samePackMd);
    expect(samePackBindings.hasConflict).toBeUndefined();
    expect(samePackBindings.taskIds).toEqual(['task_sp1', 'task_sp2']);
    expect(samePackBindings.packIds).toEqual([PACK_P1, PACK_P1]);
    expect(bindingMatchesTaskPack(samePackBindings, 'task_sp2', PACK_P1)).toBe(true);
    expect(bindingMatchesTaskPack(samePackBindings, 'task_sp2', PACK_P2)).toBe(false);

    // Mismatched lengths or scalar/index-0 contradictions are rejected as conflicts.
    const lengthMismatchAbs = path.join(vaultRoot, 'notes/深度学习/异常/长度不等.md');
    fs.mkdirSync(path.dirname(lengthMismatchAbs), { recursive: true });
    fs.writeFileSync(
      lengthMismatchAbs,
      [
        '---',
        'studydesk: note',
        'distill_task_id: task_len1',
        `distill_pack_id: ${PACK_P1}`,
        'distill_task_ids: [task_len1, task_len2]',
        `distill_pack_ids: [${PACK_P1}]`,
        '---',
        '',
        '长度不一致。'
      ].join('\n'),
      'utf8'
    );
    expect(parseDistillNoteBindings(fs.readFileSync(lengthMismatchAbs, 'utf8')).hasConflict).toBe(
      true
    );
    const scalarMismatchAbs = path.join(vaultRoot, 'notes/深度学习/异常/标量矛盾.md');
    fs.writeFileSync(
      scalarMismatchAbs,
      [
        '---',
        'studydesk: note',
        'distill_task_id: task_sc2',
        `distill_pack_id: ${PACK_P1}`,
        'distill_task_ids: [task_sc1, task_sc2]',
        `distill_pack_ids: [${PACK_P1}, ${PACK_P2}]`,
        '---',
        '',
        '标量与下标0矛盾。'
      ].join('\n'),
      'utf8'
    );
    expect(parseDistillNoteBindings(fs.readFileSync(scalarMismatchAbs, 'utf8')).hasConflict).toBe(
      true
    );
    const refreshedIndex = scanVaultDistillNotes(vaultRoot);
    expect(refreshedIndex.byTaskId.has('task_len1')).toBe(false);
    expect(refreshedIndex.byTaskId.has('task_sc1')).toBe(false);
    expect(
      resolveVerifiedDistillNote(
        vault,
        { id: 'task_len1', packId: PACK_P1 },
        'notes/深度学习/异常/长度不等.md'
      ).ok
    ).toBe(false);
  });

  it('P1-2: batch mark_task_distilled requires one unique shared note across all sources including already-distilled items', async () => {
    const root = mkTmp('item328-p1-2-');
    const vaultRoot = path.join(root, 'vault');
    const storeRoot = path.join(root, 'store');
    const dbPath = path.join(root, 'studydesk.db');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.mkdirSync(storeRoot, { recursive: true });

    const studyStore = new StudyStore(storeRoot);
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot, backfillOnInit: false });
    desk.init();
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const a = createTaskFixture(taskStore, {
      id: 'task_b_a',
      packId: PACK_P1,
      sourceUrl: URL_P1,
      title: 'A 讲'
    });
    const b = createTaskFixture(taskStore, {
      id: 'task_b_b',
      packId: PACK_P2,
      sourceUrl: URL_P2,
      title: 'B 讲'
    });
    const noteA = writeDistillNote(vault, a, {
      subject: '深度学习',
      course: '课程',
      lesson: 'A 独立笔记',
      body: '# A\n\n独立笔记 A。'
    });
    const noteB = writeDistillNote(vault, b, {
      subject: '深度学习',
      course: '课程',
      lesson: 'B 独立笔记',
      body: '# B\n\n独立笔记 B。'
    });
    expect(noteA.ok && noteB.ok).toBe(true);

    const token = 'token-p1-2';
    const receiver = await createReceiver({
      token,
      port: 0,
      host: '127.0.0.1',
      onCapture: () => ({ error: 'unused' }),
      notes: createNotesApi({
        store: studyStore,
        vaultRoot,
        defaultDay: () => '2026-12-31',
        exportRoot: path.join(root, 'exports'),
        apiBase: () => 'http://127.0.0.1:0',
        getTask: (id) => taskStore.getTask(id)
      }),
      tasks: taskStore,
      notesVault: vault
    });
    const mcp = createNoteTools({ apiUrl: receiver.url, token });
    try {
      // Separate notes for A and B without note_path must be rejected.
      const splitNotes = await mcp.callTool('mark_task_distilled', {
        taskId: a.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: b.id, pack_id: PACK_P2 }]
      });
      expect(splitNotes.isError).toBe(true);
      expect(splitNotes.structuredContent?.status).toBe(409);
      expect(taskStore.getTask(a.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(b.id)?.status).toBe('ready_for_agent');

      // Mark B distilled individually (keeps single-task idempotency), then pass A's note_path.
      const markB = await mcp.callTool('mark_task_distilled', {
        taskId: b.id,
        packId: PACK_P2,
        note_path: noteB.path
      });
      expect(markB.isError).toBeFalsy();
      expect(taskStore.getTask(b.id)?.status).toBe('distilled');

      const mismatchAlreadyDistilled = await mcp.callTool('mark_task_distilled', {
        taskId: a.id,
        packId: PACK_P1,
        note_path: noteA.path,
        additional_sources: [{ task_id: b.id, pack_id: PACK_P2 }]
      });
      expect(mismatchAlreadyDistilled.isError).toBe(true);
      expect(mismatchAlreadyDistilled.structuredContent?.status).toBe(409);
      expect(taskStore.getTask(a.id)?.status).toBe('ready_for_agent');

      // Single-task retry on already-distilled B stays idempotent.
      const idempotentB = await mcp.callTool('mark_task_distilled', {
        taskId: b.id,
        packId: PACK_P2
      });
      expect(idempotentB.isError).toBeFalsy();

      // Multiple candidate non-draft notes for A (even when shared note also exists) reject ambiguity.
      const c = createTaskFixture(taskStore, {
        id: 'task_b_c',
        packId: PACK_P3,
        sourceUrl: URL_P3,
        title: 'C 讲'
      });
      const sharedRel = vault.noteRelPath('深度学习', '课程', 'A-C 共享', 'other');
      vault.writeNote({
        subject: '深度学习',
        course: '课程',
        lesson: 'A-C 共享',
        kind: 'other',
        body: '# A-C 共享\n\n内容非空。',
        extraFrontmatter: {
          distill_task_id: a.id,
          distill_pack_id: PACK_P1,
          distill_task_ids: [a.id, c.id],
          distill_pack_ids: [PACK_P1, PACK_P3],
          distill_source_urls: [URL_P1, URL_P3]
        }
      });
      expect(fs.existsSync(path.join(vaultRoot, ...sharedRel.split('/')))).toBe(true);
      const ambiguousRes = await mcp.callTool('mark_task_distilled', {
        taskId: a.id,
        packId: PACK_P1,
        additional_sources: [{ task_id: c.id, pack_id: PACK_P3 }]
      });
      expect(ambiguousRes.isError).toBe(true);
      expect(ambiguousRes.structuredContent?.status).toBe(409);
      expect(taskStore.getTask(a.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(c.id)?.status).toBe('ready_for_agent');
    } finally {
      await receiver.close();
      desk.close();
      taskStore.close();
      studyStore.close();
    }
  });

  it('P1-3: wraps batch completion and credentials in one SQLite transaction and rolls back on failure before emitting events', async () => {
    const root = mkTmp('item328-p1-3-');
    const vaultRoot = path.join(root, 'vault');
    const storeRoot = path.join(root, 'store');
    const dbPath = path.join(root, 'studydesk.db');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.mkdirSync(storeRoot, { recursive: true });

    const studyStore = new StudyStore(storeRoot);
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot, backfillOnInit: false });
    desk.init();
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const t1 = createTaskFixture(taskStore, {
      id: 'task_tx_1',
      packId: PACK_P1,
      sourceUrl: URL_P1,
      title: 'TX P1'
    });
    const t2 = createTaskFixture(taskStore, {
      id: 'task_tx_2',
      packId: PACK_P2,
      sourceUrl: URL_P2,
      title: 'TX P2'
    });
    desk.backfillExistingDistillSources();
    const shared = writeDistillNote(
      vault,
      t1,
      { subject: '深度学习', course: '事务课', lesson: '共享稿', body: '# 事务\n\n内容。' },
      PACK_P1,
      undefined,
      undefined,
      { additionalTasks: [t2] }
    );
    expect(shared.ok).toBe(true);

    const emitted: string[] = [];
    const ctx = {
      store: studyStore,
      tasks: taskStore,
      vaultRoot,
      events: {
        emit: (event: string, payload?: unknown) => {
          if (event === 'tasks:changed') {
            emitted.push(String((payload as { taskId?: string })?.taskId ?? ''));
          }
        },
        on: () => () => {}
      },
      log: () => {},
      getDay: () => '2026-12-31'
    } as unknown as PluginKernelContext;
    const service = {
      cancelTask: () => ({ ok: true })
    } as unknown as VideoDistillServiceApi;
    const handler = createVideoDistillRoutes(service, ctx);

    const dispatchPatch = async (payload: Record<string, unknown>) => {
      const req = Readable.from([JSON.stringify(payload)]) as unknown as http.IncomingMessage;
      req.method = 'PATCH';
      req.headers = { 'content-type': 'application/json' };
      let status = 200;
      let rawBody = '';
      const res = {
        statusCode: 200,
        setHeader: () => {},
        writeHead: (code: number) => {
          status = code;
        },
        end: (chunk?: string | Buffer) => {
          rawBody = chunk ? chunk.toString() : '';
        }
      } as unknown as http.ServerResponse;
      await handler(req, res, new URL(`http://127.0.0.1/api/tasks/${t1.id}`));
      return { status, body: JSON.parse(rawBody || '{}') as Record<string, unknown> };
    };

    try {
      // Simulate 2nd updateTask throwing — 1st task must roll back and zero events emit.
      const originalUpdate = taskStore.updateTask.bind(taskStore);
      const throwSpy = vi
        .spyOn(taskStore, 'updateTask')
        .mockImplementationOnce((input) => originalUpdate(input))
        .mockImplementationOnce(() => {
          throw new Error('injected second update failure');
        });
      const failedThrow = await dispatchPatch({
        status: 'distilled',
        expectedPackId: PACK_P1,
        note_path: shared.path,
        additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
      });
      throwSpy.mockRestore();
      expect(failedThrow.status).toBe(500);
      expect(failedThrow.body.ok).toBe(false);
      expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');
      expect(emitted).toEqual([]);

      // Simulate 2nd updateTask returning null — 1st task must roll back and zero events emit.
      const nullSpy = vi
        .spyOn(taskStore, 'updateTask')
        .mockImplementationOnce((input) => originalUpdate(input))
        .mockImplementationOnce(() => null);
      const failedNull = await dispatchPatch({
        status: 'distilled',
        expectedPackId: PACK_P1,
        note_path: shared.path,
        additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
      });
      nullSpy.mockRestore();
      expect(failedNull.status).toBe(500);
      expect(failedNull.body.ok).toBe(false);
      expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');
      expect(emitted).toEqual([]);

      // Simulate credential write failure on 2nd task via SQLite trigger — full rollback.
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TRIGGER fail_tx_2_cred BEFORE UPDATE ON study_desk_items
        WHEN NEW.task_id = '${t2.id}' AND NEW.distilled_at IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'injected credential write failure');
        END;
      `);
      rawDb.close();
      const failedCred = await dispatchPatch({
        status: 'distilled',
        expectedPackId: PACK_P1,
        note_path: shared.path,
        additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
      });
      expect(failedCred.status).toBe(500);
      expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
      expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');
      expect(emitted).toEqual([]);

      const cleanupDb = new DatabaseSync(dbPath);
      cleanupDb.exec('DROP TRIGGER IF EXISTS fail_tx_2_cred;');
      cleanupDb.close();

      // Happy path commits both tasks and credentials, then emits change events.
      const okRes = await dispatchPatch({
        status: 'distilled',
        expectedPackId: PACK_P1,
        note_path: shared.path,
        additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
      });
      expect(okRes.status).toBe(200);
      expect(okRes.body.ok).toBe(true);
      expect(taskStore.getTask(t1.id)?.status).toBe('distilled');
      expect(taskStore.getTask(t2.id)?.status).toBe('distilled');
      expect(emitted).toEqual([t1.id, t2.id]);
    } finally {
      desk.close();
      taskStore.close();
      studyStore.close();
    }
  });

  it('P1-4: skips comments inside YAML block lists and rejects duplicate conflicting scalar keys consistently', () => {
    const root = mkTmp('item328-p1-4-');
    const vaultRoot = path.join(root, 'vault');
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const commentedRel = 'notes/深度学习/注释测试/多源含注释.md';
    const commentedAbs = path.join(vaultRoot, ...commentedRel.split('/'));
    fs.mkdirSync(path.dirname(commentedAbs), { recursive: true });
    const commentedMd = [
      '---',
      'studydesk: note',
      'distill_task_id: "task_c1"',
      `distill_pack_id: "${PACK_P1}"`,
      'distill_task_ids:',
      '  - task_c1',
      '  # indented comment between list items',
      '',
      '# column-0 comment between list items',
      '  - task_c2',
      'distill_pack_ids:',
      `  - "${PACK_P1}"`,
      '  # pack comment',
      `  - "${PACK_P2}"`,
      'distill_source_urls:',
      `  - "${URL_P1}"`,
      '  # url comment',
      `  - "${URL_P2}"`,
      '---',
      '',
      '# 含注释共享稿',
      '',
      '正文内容。',
      ''
    ].join('\n');
    fs.writeFileSync(commentedAbs, commentedMd, 'utf8');

    expect(parseFrontmatterLists(commentedMd).distill_task_ids).toEqual(['task_c1', 'task_c2']);
    expect(parseFrontmatterLists(commentedMd).distill_pack_ids).toEqual([PACK_P1, PACK_P2]);
    expect(parseFrontmatterSourceUrls(commentedMd)).toEqual([URL_P1, URL_P2]);
    const codecParts = splitDocument(Buffer.from(commentedMd));
    expect(codecParts.properties.find((p) => p.key === 'distill_task_ids')?.items).toEqual([
      'task_c1',
      'task_c2'
    ]);
    expect(parseDistillNoteBindings(commentedMd)).toEqual({
      isStudyDeskNote: true,
      taskId: 'task_c1',
      packId: PACK_P1,
      taskIds: ['task_c1', 'task_c2'],
      packIds: [PACK_P1, PACK_P2],
      sourceUrls: [URL_P1, URL_P2]
    });

    // Attempting to write a new note using task_c2 as additional source must be blocked.
    const dupWrite = writeDistillNote(
      vault,
      { id: 'task_c3', packId: PACK_P3, status: 'ready_for_agent', sourceUrl: URL_P3 },
      { subject: '深度学习', course: '注释测试', lesson: '新路径重复写入', body: '# 重复\n\n不应写入。' },
      PACK_P3,
      undefined,
      undefined,
      {
        additionalTasks: [
          { id: 'task_c2', packId: PACK_P2, status: 'ready_for_agent', sourceUrl: URL_P2 }
        ]
      }
    );
    expect(dupWrite.ok).toBe(false);
    expect(dupWrite.conflict).toBe(true);
    expect(dupWrite.existingRelPath).toBe(commentedRel);

    // Duplicate scalar keys are rejected by both notesVault and sourceIdentity (never pick last value).
    const dupScalarRel = 'notes/深度学习/注释测试/重复标量.md';
    const dupScalarAbs = path.join(vaultRoot, ...dupScalarRel.split('/'));
    const dupScalarMd = [
      '---',
      'studydesk: note',
      'distill_task_id: "task_ds_a"',
      'distill_task_id: "task_ds_b"',
      `distill_pack_id: "${PACK_P1}"`,
      '---',
      '',
      '冲突内容。'
    ].join('\n');
    fs.writeFileSync(dupScalarAbs, dupScalarMd, 'utf8');
    const dupBindings = parseDistillNoteBindings(dupScalarMd);
    expect(dupBindings.hasConflict).toBe(true);
    expect(resolveVerifiedDistillNote(vault, { id: 'task_ds_b', packId: PACK_P1 }, dupScalarRel).ok).toBe(
      false
    );
    const index = scanVaultDistillNotes(vaultRoot);
    expect(index.byTaskId.has('task_ds_a')).toBe(false);
    expect(index.byTaskId.has('task_ds_b')).toBe(false);
    const overwriteDup = vault.writeNote({
      subject: '深度学习',
      course: '注释测试',
      lesson: '重复标量',
      kind: 'other',
      body: '# 覆盖冲突文件',
      overwrite: true,
      preserveDistillBinding: true
    });
    expect(overwriteDup.ok).toBe(false);
    expect(overwriteDup.conflict).toBe(true);
  });

  it('P1-5: filters out file:// URIs and local filesystem paths from distill_source_urls', () => {
    const root = mkTmp('item328-p1-5-');
    const vaultRoot = path.join(root, 'vault');
    const vault = new NotesVault(vaultRoot);
    vault.init();

    const written = writeDistillNote(
      vault,
      { id: 'task_web', packId: PACK_P1, status: 'ready_for_agent', sourceUrl: URL_P1 },
      { subject: '深度学习', course: '混合来源', lesson: '无路径泄露', body: '# 混合\n\n正文。' },
      PACK_P1,
      undefined,
      undefined,
      {
        additionalTasks: [
          {
            id: 'task_local_uri',
            packId: PACK_P2,
            status: 'ready_for_agent',
            sourceUrl: 'file:///Users/example/private/test.mp4'
          },
          {
            id: 'task_win_path',
            packId: PACK_P3,
            status: 'ready_for_agent',
            sourceUrl: 'C:\\Users\\example\\private\\lecture.mp4'
          },
          {
            id: 'task_posix_path',
            packId: PACK_WRONG,
            status: 'ready_for_agent',
            sourceUrl: '/Users/example/private/clip.mp4'
          },
          {
            id: 'task_unc_path',
            packId: '9'.repeat(32),
            status: 'ready_for_agent',
            sourceUrl: '\\\\server\\share\\video.mp4'
          }
        ]
      }
    );
    expect(written.ok).toBe(true);
    const md = fs.readFileSync(path.join(vaultRoot, ...written.path!.split('/')), 'utf8');
    expect(md).not.toContain('file://');
    expect(md).not.toContain('/Users/example');
    expect(md).not.toContain('C:\\Users');
    expect(md).not.toContain('\\\\server');
    expect(parseDistillNoteBindings(md).sourceUrls).toEqual([URL_P1]);
  });

  it('P2-1: validates duplicate primary additional_sources packId against DB before deduplicating', async () => {
    const root = mkTmp('item328-p2-1-');
    const vaultRoot = path.join(root, 'vault');
    const storeRoot = path.join(root, 'store');
    const dbPath = path.join(root, 'studydesk.db');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.mkdirSync(storeRoot, { recursive: true });

    const studyStore = new StudyStore(storeRoot);
    const taskStore = new TaskStore({ dbPath });
    taskStore.init();
    const vault = new NotesVault(vaultRoot);
    vault.init();
    const t1 = createTaskFixture(taskStore, {
      id: 'task_dup_primary',
      packId: PACK_P1,
      sourceUrl: URL_P1,
      title: '主任务'
    });
    const token = 'token-p2-1';
    const receiver = await createReceiver({
      token,
      port: 0,
      host: '127.0.0.1',
      onCapture: () => ({ error: 'unused' }),
      notes: createNotesApi({
        store: studyStore,
        vaultRoot,
        defaultDay: () => '2026-12-31',
        exportRoot: path.join(root, 'exports'),
        apiBase: () => 'http://127.0.0.1:0',
        getTask: (id) => taskStore.getTask(id)
      }),
      tasks: taskStore,
      notesVault: vault
    });
    const mcp = createNoteTools({ apiUrl: receiver.url, token });
    try {
      // Primary omits packId, additional_sources repeats primary taskId with WRONG packId.
      const badWrite = await mcp.callTool('write_note', {
        subject: '深度学习',
        course: '校验顺序',
        lesson: '主任务错包',
        taskId: t1.id,
        additional_sources: [{ task_id: t1.id, pack_id: PACK_WRONG }],
        body: '# 不应写入'
      });
      expect(badWrite.isError).toBe(true);
      expect(badWrite.structuredContent?.status).toBe(409);

      // Write valid note, then verify mark_task_distilled also catches duplicate primary WRONG packId.
      const okWrite = writeDistillNote(vault, t1, {
        subject: '深度学习',
        course: '校验顺序',
        lesson: '主任务错包',
        body: '# 合法稿\n\n内容。'
      });
      expect(okWrite.ok).toBe(true);
      const badMark = await mcp.callTool('mark_task_distilled', {
        taskId: t1.id,
        note_path: okWrite.path,
        additional_sources: [{ task_id: t1.id, pack_id: PACK_WRONG }]
      });
      expect(badMark.isError).toBe(true);
      expect(badMark.structuredContent?.status).toBe(409);
      expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
    } finally {
      await receiver.close();
      taskStore.close();
      studyStore.close();
    }
  });

  it('P2-2: enables P<N> time anchors only for valid multi-P maps and keeps unmapped parts plain text', () => {
    // 1. Single-P note (no partUrlMap): [P2 04:15] and P2 03:11 remain plain text.
    const singleMd = '单 P 笔记 [P2 04:15] 与 P2 03:11 以及正常锚点 [01:20]';
    const singleHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        renderPaperMarkdown(singleMd, {
          currentCourseUrl: URL_P1,
          stripYamlFrontmatter: true,
          onSeek: () => {}
        })
      )
    );
    const singleButtons = [
      ...singleHtml.matchAll(/<button[^>]*class="md-time-anchor"[^>]*>([^<]*)<\/button>/g)
    ].map((m) => m[1]);
    expect(singleButtons).toEqual(['1:20 ↗']);
    expect(singleHtml).toContain('[P2 04:15]');
    expect(singleHtml).toContain('P2 03:11');

    expect(
      resolveCrossPartAnchor({
        token: '[P2 04:15]',
        currentCourseUrl: URL_P1,
        partUrlMap: new Map([[1, URL_P1]])
      })
    ).toBeNull();

    // 2. Multi-P note mapping only P1 and P2: P3 anchors stay plain text (including P3 t=04:15).
    const twoPartMap = buildPartUrlMap([URL_P1, URL_P2], URL_P1);
    expect(
      resolveCrossPartAnchor({
        token: '[P3 04:15]',
        currentCourseUrl: URL_P1,
        partUrlMap: twoPartMap
      })
    ).toBeNull();
    const multiHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        renderPaperMarkdown(
          '已知 [P1 01:00] 与 [P2 02:00]；未知 [P3 04:15]、P3 03:11、P3 t=04:15',
          {
            currentCourseUrl: URL_P1,
            partUrlMap: twoPartMap,
            stripYamlFrontmatter: true,
            onSeek: () => {}
          }
        )
      )
    );
    const multiButtons = [
      ...multiHtml.matchAll(/<button[^>]*class="md-time-anchor"[^>]*>([^<]*)<\/button>/g)
    ].map((m) => m[1]);
    expect(multiButtons).toEqual(['P1 1:00 ↗', 'P2 2:00 ↗']);
    expect(multiHtml).toContain('[P3 04:15]');
    expect(multiHtml).toContain('P3 03:11');
    expect(multiHtml).toContain('P3 t=04:15');
  });

  it('P2-3: preserves non-Bilibili manual titles like BV12345678 and 视频 without metadata overwrite', () => {
    const youtubeUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    expect(isPlaceholderDownloadTitle('BV12345678', youtubeUrl)).toBe(false);
    expect(isPlaceholderDownloadTitle('视频', youtubeUrl)).toBe(false);
    expect(isPlaceholderDownloadTitle('BV9999999999', URL_P2)).toBe(false);
    expect(isPlaceholderDownloadTitle('BV1KA411N7Px · P3', URL_P2)).toBe(false);

    for (const manual of ['BV12345678', '视频']) {
      expect(
        resolveDownloadTitleUpgrade({
          url: youtubeUrl,
          initialTitle: manual,
          explicitTitle: true,
          initialCourse: manual,
          initialLesson: manual,
          metadataTitle: 'Real YouTube Title'
        })
      ).toEqual({
        title: manual,
        course: manual,
        lesson: manual,
        upgraded: false
      });
    }

    // System auto-generated fallback ('视频' with explicitTitle: false) still upgrades.
    expect(
      resolveDownloadTitleUpgrade({
        url: youtubeUrl,
        initialTitle: '视频',
        explicitTitle: false,
        initialCourse: '视频',
        initialLesson: '视频',
        metadataTitle: 'Real YouTube Title'
      })
    ).toEqual({
      title: 'Real YouTube Title',
      course: 'Real YouTube Title',
      lesson: 'Real YouTube Title',
      upgraded: true
    });
  });

  it('P2-4: exposes additionalSources camelCase alias in MCP schemas and enforces mutual exclusion', async () => {
    const mcp = createNoteTools({ apiUrl: 'http://127.0.0.1:0', token: 'unused' });
    const list = mcp.tools as Array<{
      name: string;
      inputSchema: {
        properties?: Record<string, unknown>;
        additionalProperties?: boolean;
      };
    }>;
    for (const toolName of ['write_note', 'mark_task_distilled']) {
      const tool = list.find((entry) => entry.name === toolName);
      expect(tool).toBeDefined();
      expect(tool!.inputSchema.additionalProperties).toBe(false);
      expect(tool!.inputSchema.properties).toHaveProperty('additional_sources');
      expect(tool!.inputSchema.properties).toHaveProperty('additionalSources');
    }

    const bothWrite = await mcp.callTool('write_note', {
      subject: '数学',
      course: '线代',
      lesson: '互斥',
      taskId: 'task_1',
      body: '# 正文',
      additional_sources: [{ task_id: 'task_2' }],
      additionalSources: [{ task_id: 'task_2' }]
    });
    expect(bothWrite.isError).toBe(true);
    expect(bothWrite.content[0]?.text).toContain('不能同时传入 additional_sources 和 additionalSources');

    const bothMark = await mcp.callTool('mark_task_distilled', {
      taskId: 'task_1',
      additional_sources: [{ task_id: 'task_2' }],
      additionalSources: [{ task_id: 'task_2' }]
    });
    expect(bothMark.isError).toBe(true);
    expect(bothMark.content[0]?.text).toContain('不能同时传入 additional_sources 和 additionalSources');
  });

  describe('Astra R2 regressions', () => {
    it('P1-1: never skips empty YAML block list items and rejects malformed multi-source pairings', () => {
      const root = mkTmp('item328-r2-p1-1-');
      const vaultRoot = path.join(root, 'vault');
      const dbPath = path.join(root, 'studydesk.db');
      const storeRoot = path.join(root, 'store');
      fs.mkdirSync(storeRoot, { recursive: true });
      const vault = new NotesVault(vaultRoot);
      vault.init();
      const taskStore = new TaskStore({ dbPath });
      taskStore.init();

      try {
        const t1 = createTaskFixture(taskStore, {
          id: 'task_r2_empty_1',
          packId: PACK_P1,
          sourceUrl: URL_P1,
          title: 'R2 P1'
        });
        const t2 = createTaskFixture(taskStore, {
          id: 'task_r2_empty_2',
          packId: PACK_P2,
          sourceUrl: URL_P2,
          title: 'R2 P2'
        });
        const t3 = createTaskFixture(taskStore, {
          id: 'task_r2_empty_3',
          packId: '',
          sourceUrl: URL_P3,
          title: 'R2 P3'
        });

        // Non-system block list preserves positional empty slots instead of compressing.
        const nonSystemMd = [
          '---',
          'tags:',
          '  - alpha',
          '  - # missing',
          '  - beta',
          '---',
          '',
          '正文。'
        ].join('\n');
        expect(parseFrontmatterLists(nonSystemMd).tags).toEqual(['alpha', '', 'beta']);

        // System pack list with `- # missing` must NOT compress [p1, <empty>, p2] to [p1, p2].
        const shiftedRel = 'notes/深度学习/空项移位/共享稿.md';
        const shiftedAbs = path.join(vaultRoot, ...shiftedRel.split('/'));
        fs.mkdirSync(path.dirname(shiftedAbs), { recursive: true });
        const shiftedMd = [
          '---',
          'studydesk: note',
          `distill_task_id: "${t1.id}"`,
          `distill_pack_id: "${PACK_P1}"`,
          'distill_task_ids:',
          `  - ${t1.id}`,
          `  - ${t2.id}`,
          'distill_pack_ids:',
          `  - ${PACK_P1}`,
          '  - # missing',
          `  - ${PACK_P2}`,
          '---',
          '',
          '# 移位共享稿',
          '',
          '正文内容。',
          ''
        ].join('\n');
        fs.writeFileSync(shiftedAbs, shiftedMd, 'utf8');

        expect(parseDistillNoteBindings(shiftedMd).hasConflict).toBe(true);
        expect(resolveVerifiedDistillNote(vault, t1, shiftedRel).ok).toBe(false);
        expect(resolveVerifiedDistillNote(vault, t1).ok).toBe(false);
        expect(
          verifySharedBatchCompletion({
            vault,
            targets: [
              { task: t1, expectedPackId: PACK_P1 },
              { task: t2, expectedPackId: PACK_P2 }
            ],
            notePath: shiftedRel
          }).ok
        ).toBe(false);
        expect(
          verifySharedBatchCompletion({
            vault,
            targets: [
              { task: t1, expectedPackId: PACK_P1 },
              { task: t2, expectedPackId: PACK_P2 }
            ]
          }).ok
        ).toBe(false);
        const index = scanVaultDistillNotes(vaultRoot);
        expect(index.byTaskId.has(t1.id)).toBe(false);
        expect(index.byTaskId.has(t2.id)).toBe(false);

        // Bare `- ` item is also rejected even when task count equals raw item count (with a pack-less task).
        const bareEmptyRel = 'notes/深度学习/空项移位/裸横线.md';
        const bareEmptyAbs = path.join(vaultRoot, ...bareEmptyRel.split('/'));
        const bareEmptyMd = [
          '---',
          'studydesk: note',
          `distill_task_id: "${t1.id}"`,
          `distill_pack_id: "${PACK_P1}"`,
          'distill_task_ids:',
          `  - ${t1.id}`,
          `  - ${t3.id}`,
          `  - ${t2.id}`,
          'distill_pack_ids:',
          `  - ${PACK_P1}`,
          '  - ',
          `  - ${PACK_P2}`,
          '---',
          '',
          '# 裸横线共享稿',
          '',
          '正文内容。',
          ''
        ].join('\n');
        fs.writeFileSync(bareEmptyAbs, bareEmptyMd, 'utf8');
        expect(parseDistillNoteBindings(bareEmptyMd).hasConflict).toBe(true);
        expect(resolveVerifiedDistillNote(vault, t3, bareEmptyRel).ok).toBe(false);
        expect(scanVaultDistillNotes(vaultRoot).byTaskId.has(t3.id)).toBe(false);
      } finally {
        taskStore.close();
      }
    });

    it('P1-2: rejects organized_by: ai-draft notes on both explicit note_path and auto lookup (single and batch)', async () => {
      const root = mkTmp('item328-r2-p1-2-');
      const vaultRoot = path.join(root, 'vault');
      const storeRoot = path.join(root, 'store');
      const dbPath = path.join(root, 'studydesk.db');
      fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
      fs.mkdirSync(storeRoot, { recursive: true });

      const studyStore = new StudyStore(storeRoot);
      const taskStore = new TaskStore({ dbPath });
      taskStore.init();
      const vault = new NotesVault(vaultRoot);
      vault.init();

      const t1 = createTaskFixture(taskStore, {
        id: 'task_r2_draft_1',
        packId: PACK_P1,
        sourceUrl: URL_P1,
        title: '草稿 P1'
      });
      const t2 = createTaskFixture(taskStore, {
        id: 'task_r2_draft_2',
        packId: PACK_P2,
        sourceUrl: URL_P2,
        title: '草稿 P2'
      });
      const draftRel = 'notes/深度学习/草稿结单/共享草稿.md';
      const draftAbs = path.join(vaultRoot, ...draftRel.split('/'));
      fs.mkdirSync(path.dirname(draftAbs), { recursive: true });
      const draftMd = [
        '---',
        'studydesk: note',
        'organized_by: ai-draft',
        `distill_task_id: "${t1.id}"`,
        `distill_pack_id: "${PACK_P1}"`,
        'distill_task_ids:',
        `  - "${t1.id}"`,
        `  - "${t2.id}"`,
        'distill_pack_ids:',
        `  - "${PACK_P1}"`,
        `  - "${PACK_P2}"`,
        '---',
        '',
        '# AI 预整理共享草稿',
        '',
        '这是一份通过 lint 的正文，但仍是 AI 草稿。',
        ''
      ].join('\n');
      fs.writeFileSync(draftAbs, draftMd, 'utf8');

      const token = 'token-r2-p1-2';
      const receiver = await createReceiver({
        token,
        port: 0,
        host: '127.0.0.1',
        onCapture: () => ({ error: 'unused' }),
        notes: createNotesApi({
          store: studyStore,
          vaultRoot,
          defaultDay: () => '2026-12-31',
          exportRoot: path.join(root, 'exports'),
          apiBase: () => 'http://127.0.0.1:0',
          getTask: (id) => taskStore.getTask(id)
        }),
        tasks: taskStore,
        notesVault: vault
      });

      try {
        // Direct verification helpers reject draft when nonDraftOnly is enabled (both auto and explicit paths).
        expect(resolveVerifiedDistillNote(vault, t1, undefined, { nonDraftOnly: true }).ok).toBe(false);
        expect(resolveVerifiedDistillNote(vault, t1, draftRel, { nonDraftOnly: true }).ok).toBe(false);
        expect(verifyVaultCompletionForTask({ vault, task: t1 }).error).toContain('ai-draft');
        expect(verifyVaultCompletionForTask({ vault, task: t1, notePath: draftRel }).error).toContain(
          'ai-draft'
        );
        expect(
          verifySharedBatchCompletion({
            vault,
            targets: [
              { task: t1, expectedPackId: PACK_P1 },
              { task: t2, expectedPackId: PACK_P2 }
            ]
          }).ok
        ).toBe(false);
        expect(
          verifySharedBatchCompletion({
            vault,
            targets: [
              { task: t1, expectedPackId: PACK_P1 },
              { task: t2, expectedPackId: PACK_P2 }
            ],
            notePath: draftRel
          }).ok
        ).toBe(false);

        // Receiver HTTP endpoint rejects both single and batch with explicit note_path.
        const singleRes = await fetch(`${receiver.url}/api/tasks/${t1.id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            status: 'distilled',
            expectedPackId: PACK_P1,
            note_path: draftRel
          })
        });
        expect(singleRes.status).toBe(409);
        const batchRes = await fetch(`${receiver.url}/api/tasks/${t1.id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            status: 'distilled',
            expectedPackId: PACK_P1,
            note_path: draftRel,
            additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
          })
        });
        expect(batchRes.status).toBe(409);
        expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
        expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');
      } finally {
        await receiver.close();
        taskStore.close();
        studyStore.close();
      }
    });

    it('P1-3: refuses multi-task batch completion before any write when completeDistillTasksBatch is missing', async () => {
      const root = mkTmp('item328-r2-p1-3-');
      const vaultRoot = path.join(root, 'vault');
      const storeRoot = path.join(root, 'store');
      const dbPath = path.join(root, 'studydesk.db');
      fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
      fs.mkdirSync(storeRoot, { recursive: true });

      const studyStore = new StudyStore(storeRoot);
      const taskStore = new TaskStore({ dbPath });
      taskStore.init();
      const vault = new NotesVault(vaultRoot);
      vault.init();

      const t1 = createTaskFixture(taskStore, {
        id: 'task_r2_notx_1',
        packId: PACK_P1,
        sourceUrl: URL_P1,
        title: 'NoTx P1'
      });
      const t2 = createTaskFixture(taskStore, {
        id: 'task_r2_notx_2',
        packId: PACK_P2,
        sourceUrl: URL_P2,
        title: 'NoTx P2'
      });
      const shared = writeDistillNote(
        vault,
        t1,
        { subject: '深度学习', course: '无事务测试', lesson: '共享稿', body: '# 无事务\n\n正文。' },
        PACK_P1,
        undefined,
        undefined,
        { additionalTasks: [t2] }
      );
      expect(shared.ok).toBe(true);

      const updateSpy = vi.fn((input: Parameters<TaskStore['updateTask']>[0]) =>
        taskStore.updateTask(input)
      );
      const recordSpy = vi.fn((input: Parameters<TaskStore['recordPublishedDistillNote']>[0]) =>
        taskStore.recordPublishedDistillNote(input)
      );
      // Store adapter intentionally omits `completeDistillTasksBatch`.
      const nonTxStore = {
        init: () => {},
        close: () => {},
        createTask: (input: Parameters<TaskStore['createTask']>[0]) => taskStore.createTask(input),
        getTask: (id: string) => taskStore.getTask(id),
        listTasks: (filter?: Parameters<TaskStore['listTasks']>[0]) => taskStore.listTasks(filter),
        updateTask: updateSpy,
        deleteTask: (id: string) => taskStore.deleteTask(id),
        recordPublishedDistillNote: recordSpy
      };

      const emitted: string[] = [];
      const routeHandler = createVideoDistillRoutes(
        { cancelTask: () => ({ ok: true }) } as unknown as VideoDistillServiceApi,
        {
          store: studyStore,
          tasks: nonTxStore,
          vaultRoot,
          events: {
            emit: (event: string, payload?: unknown) => {
              if (event === 'tasks:changed') {
                emitted.push(String((payload as { taskId?: string })?.taskId ?? ''));
              }
            },
            on: () => () => {}
          },
          log: () => {},
          getDay: () => '2026-12-31'
        } as unknown as PluginKernelContext
      );

      const dispatchRoutePatch = async (payload: Record<string, unknown>) => {
        const req = Readable.from([JSON.stringify(payload)]) as unknown as http.IncomingMessage;
        req.method = 'PATCH';
        req.headers = { 'content-type': 'application/json' };
        let status = 200;
        let rawBody = '';
        const res = {
          statusCode: 200,
          setHeader: () => {},
          writeHead: (code: number) => {
            status = code;
          },
          end: (chunk?: string | Buffer) => {
            rawBody = chunk ? chunk.toString() : '';
          }
        } as unknown as http.ServerResponse;
        await routeHandler(req, res, new URL(`http://127.0.0.1/api/tasks/${t1.id}`));
        return { status, body: JSON.parse(rawBody || '{}') as Record<string, unknown> };
      };

      const token = 'token-r2-p1-3';
      const receiver = await createReceiver({
        token,
        port: 0,
        host: '127.0.0.1',
        onCapture: () => ({ error: 'unused' }),
        notes: createNotesApi({
          store: studyStore,
          vaultRoot,
          defaultDay: () => '2026-12-31',
          exportRoot: path.join(root, 'exports'),
          apiBase: () => 'http://127.0.0.1:0',
          getTask: (id) => taskStore.getTask(id)
        }),
        tasks: nonTxStore,
        notesVault: vault
      });

      try {
        const routeRes = await dispatchRoutePatch({
          status: 'distilled',
          expectedPackId: PACK_P1,
          note_path: shared.path,
          additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
        });
        expect(routeRes.status).toBe(501);
        expect(routeRes.body.ok).toBe(false);
        expect(updateSpy).not.toHaveBeenCalled();
        expect(recordSpy).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
        expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
        expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');

        const receiverRes = await fetch(`${receiver.url}/api/tasks/${t1.id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            status: 'distilled',
            expectedPackId: PACK_P1,
            note_path: shared.path,
            additional_sources: [{ task_id: t2.id, pack_id: PACK_P2 }]
          })
        });
        expect(receiverRes.status).toBe(501);
        const receiverBody = (await receiverRes.json()) as { ok: boolean };
        expect(receiverBody.ok).toBe(false);
        expect(updateSpy).not.toHaveBeenCalled();
        expect(recordSpy).not.toHaveBeenCalled();
        expect(taskStore.getTask(t1.id)?.status).toBe('ready_for_agent');
        expect(taskStore.getTask(t2.id)?.status).toBe('ready_for_agent');
      } finally {
        await receiver.close();
        taskStore.close();
        studyStore.close();
      }
    });

    it('P1-4: normalizes quoted/case-variant system keys in sourceIdentity and rejects conflicted ai-draft replacement', () => {
      const root = mkTmp('item328-r2-p1-4-');
      const vaultRoot = path.join(root, 'vault');
      const vault = new NotesVault(vaultRoot);
      vault.init();

      // 1. Mixed plain + quoted uppercase duplicate scalar key rejected by both notesVault and sourceIdentity.
      const quotedDupRel = 'notes/深度学习/键名规范化/大写冲突.md';
      const quotedDupAbs = path.join(vaultRoot, ...quotedDupRel.split('/'));
      fs.mkdirSync(path.dirname(quotedDupAbs), { recursive: true });
      const quotedDupMd = [
        '---',
        'studydesk: note',
        'distill_task_id: t1',
        '"DISTILL_TASK_ID": other',
        `distill_pack_id: "${PACK_P1}"`,
        '---',
        '',
        '# 大写引号冲突',
        '',
        '不应被案头或 Vault 核验。',
        ''
      ].join('\n');
      fs.writeFileSync(quotedDupAbs, quotedDupMd, 'utf8');
      expect(parseDistillNoteBindings(quotedDupMd).hasConflict).toBe(true);

      // 2. JSON unicode-escaped quoted key duplicate and quoted uppercase list key duplicate.
      const escapedDupRel = 'notes/深度学习/键名规范化/转义冲突.md';
      const escapedDupAbs = path.join(vaultRoot, ...escapedDupRel.split('/'));
      const escapedDupMd = [
        '---',
        'studydesk: note',
        'distill_task_id: t_esc',
        '"\\u0064istill_task_id": t_esc_other',
        `distill_pack_id: "${PACK_P1}"`,
        '---',
        '',
        '# 转义冲突',
        '',
        '不应被核验。',
        ''
      ].join('\n');
      fs.writeFileSync(escapedDupAbs, escapedDupMd, 'utf8');
      expect(parseDistillNoteBindings(escapedDupMd).hasConflict).toBe(true);

      const listDupRel = 'notes/深度学习/键名规范化/列表冲突.md';
      const listDupAbs = path.join(vaultRoot, ...listDupRel.split('/'));
      const listDupMd = [
        '---',
        'studydesk: note',
        'distill_task_id: t_list1',
        `distill_pack_id: "${PACK_P1}"`,
        'distill_task_ids: [t_list1, t_list2]',
        '"DISTILL_TASK_IDS": [t_list3, t_list4]',
        `distill_pack_ids: ["${PACK_P1}", "${PACK_P2}"]`,
        '---',
        '',
        '# 列表键冲突',
        '',
        '不应被核验。',
        ''
      ].join('\n');
      fs.writeFileSync(listDupAbs, listDupMd, 'utf8');
      expect(parseDistillNoteBindings(listDupMd).hasConflict).toBe(true);

      const index = scanVaultDistillNotes(vaultRoot);
      expect(index.byTaskId.has('t1')).toBe(false);
      expect(index.byTaskId.has('other')).toBe(false);
      expect(index.byTaskId.has('t_esc')).toBe(false);
      expect(index.byTaskId.has('t_esc_other')).toBe(false);
      expect(index.byTaskId.has('t_list1')).toBe(false);
      expect(index.byTaskId.has('t_list3')).toBe(false);

      // 3. Conflicted AI draft must be rejected BEFORE supersedeAiDraft replacement or archiving.
      const draftRel = vault.noteRelPath('深度学习', '键名规范化', '冲突草稿', 'other', 1);
      const draftAbs = path.join(vaultRoot, ...draftRel.split('/'));
      fs.mkdirSync(path.dirname(draftAbs), { recursive: true });
      const conflictedDraftMd = [
        '---',
        'studydesk: note',
        'organized_by: ai-draft',
        'distill_task_id: t1',
        'distill_task_id: t2',
        `distill_pack_id: "${PACK_P1}"`,
        '---',
        '',
        '# 冲突草稿',
        '',
        '原始字节必须保持不变。',
        ''
      ].join('\n');
      fs.writeFileSync(draftAbs, conflictedDraftMd, 'utf8');

      const archiveSpy = vi.fn();
      const writeAttempt = writeDistillNote(
        vault,
        { id: 't1', packId: PACK_P1, status: 'ready_for_agent', sourceUrl: URL_P1 },
        { subject: '深度学习', course: '键名规范化', lesson: '冲突草稿', body: '# 新成品\n\n不应覆盖。' },
        PACK_P1,
        undefined,
        undefined,
        { supersedeAiDraft: true, onSupersedeAiDraft: archiveSpy }
      );
      expect(writeAttempt.ok).toBe(false);
      expect(writeAttempt.conflict).toBe(true);
      expect(archiveSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(draftAbs, 'utf8')).toBe(conflictedDraftMd);

      const directSupersede = vault.supersedeAiDraftNote(
        { subject: '深度学习', course: '键名规范化', lesson: '冲突草稿', body: '# 新成品\n\n不应覆盖。' },
        { archive: archiveSpy }
      );
      expect(directSupersede.ok).toBe(false);
      expect(directSupersede.conflict).toBe(true);
      expect(archiveSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(draftAbs, 'utf8')).toBe(conflictedDraftMd);
    });

    it('P2-2: returns null and keeps plain text for plain timestamps under an unmapped ## P<N> section', () => {
      const twoPartMap = buildPartUrlMap([URL_P1, URL_P2], URL_P1);
      expect(
        resolveCrossPartAnchor({
          token: '[04:15]',
          currentCourseUrl: URL_P1,
          partUrlMap: twoPartMap,
          sectionPartNumber: 3
        })
      ).toBeNull();
      expect(
        resolveCrossPartAnchor({
          token: 't=04:15',
          currentCourseUrl: URL_P1,
          partUrlMap: twoPartMap,
          sectionPartNumber: 3
        })
      ).toBeNull();

      const md = [
        '## P3 补充答疑',
        '',
        '未映射章节内的 [04:15] 与 t=05:10 不得跳回 P1。',
        '',
        '### 小节',
        '',
        '子标题下 [06:00] 同样保持纯文本。',
        '',
        '## P2 实现',
        '',
        '已映射章节 [01:20] 正常跳 P2。',
        '',
        '## 结语',
        '',
        '无分 P 标题恢复当前页 [02:00]。'
      ].join('\n');
      const html = renderToStaticMarkup(
        createElement(
          'div',
          null,
          renderPaperMarkdown(md, {
            currentCourseUrl: URL_P1,
            partUrlMap: twoPartMap,
            stripYamlFrontmatter: true,
            onSeek: () => {}
          })
        )
      );
      const buttons = [
        ...html.matchAll(/<button[^>]*class="md-time-anchor"([^>]*)>([^<]*)<\/button>/g)
      ].map((m) => ({ attrs: m[1] ?? '', label: m[2] ?? '' }));
      expect(buttons.map((b) => b.label)).toEqual(['1:20 ↗', '2:00 ↗']);
      expect(buttons[0]!.attrs).toContain(`data-anchor-part="2"`);
      expect(buttons[0]!.attrs).toContain(`data-anchor-url="${URL_P2}"`);
      expect(html).toContain('[04:15]');
      expect(html).toContain('t=05:10');
      expect(html).toContain('[06:00]');
    });

    it('P2-3: parses Bilibili URL titles and preserves same-BV different-part manual URL titles', () => {
      // Different explicit part on the same BV must NOT be treated as a placeholder.
      expect(isPlaceholderDownloadTitle(URL_P3, URL_P2)).toBe(false);
      expect(isPlaceholderDownloadTitle(URL_P1, URL_P2)).toBe(false);
      expect(isPlaceholderDownloadTitle('https://www.bilibili.com/video/BV1KA411N7Px?p=1', URL_P2)).toBe(
        false
      );
      expect(isPlaceholderDownloadTitle('www.bilibili.com/video/BV1KA411N7Px?p=3', URL_P2)).toBe(
        false
      );
      expect(isPlaceholderDownloadTitle('https://www.bilibili.com/video/BV1KA411N7Px/?p=3', URL_P2)).toBe(
        false
      );
      expect(
        isPlaceholderDownloadTitle('https://www.bilibili.com/video/BV1KA411N7Px?p=2&p=3', URL_P2)
      ).toBe(false);
      expect(isPlaceholderDownloadTitle(URL_P2, URL_P1)).toBe(false);
      expect(isPlaceholderDownloadTitle(URL_P1, URL_P1)).toBe(true);
      expect(isPlaceholderDownloadTitle('https://www.bilibili.com/video/BV1KA411N7Px · P2', URL_P2)).toBe(
        true
      );
      expect(isPlaceholderDownloadTitle('https://www.bilibili.com/video/BV1KA411N7Px · P1', URL_P2)).toBe(
        false
      );

      // Same BV and same part (including tracking params) IS still a placeholder.
      expect(isPlaceholderDownloadTitle(URL_P2, URL_P2)).toBe(true);
      expect(
        isPlaceholderDownloadTitle(
          'https://www.bilibili.com/video/BV1KA411N7Px?p=2&spm_id_from=333.788',
          URL_P2
        )
      ).toBe(true);

      expect(
        resolveDownloadTitleUpgrade({
          url: URL_P2,
          initialTitle: URL_P1,
          explicitTitle: true,
          initialCourse: URL_P1,
          initialLesson: URL_P1,
          metadataTitle: 'P2 Metadata Title'
        })
      ).toEqual({
        title: URL_P1,
        course: 'www.bilibili.com/video/BV1KA411N7Px',
        lesson: URL_P1,
        upgraded: false
      });

      expect(
        resolveDownloadTitleUpgrade({
          url: URL_P2,
          initialTitle: URL_P3,
          explicitTitle: true,
          initialCourse: URL_P3,
          initialLesson: URL_P3,
          metadataTitle: 'P2 Metadata Title'
        })
      ).toEqual({
        title: URL_P3,
        course: 'www.bilibili.com/video/BV1KA411N7Px',
        lesson: URL_P3,
        upgraded: false
      });

      expect(
        resolveDownloadTitleUpgrade({
          url: URL_P2,
          initialTitle: URL_P2,
          explicitTitle: true,
          initialCourse: URL_P2,
          initialLesson: URL_P2,
          metadataTitle: 'P2 Metadata Title'
        })
      ).toEqual({
        title: 'P2 Metadata Title',
        course: 'P2 Metadata Title',
        lesson: 'P2 Metadata Title',
        upgraded: true
      });
    });
  });
});

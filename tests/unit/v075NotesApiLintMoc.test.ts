import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNotesApi, type NotesApi } from '../../src/entities/notes/notesApi';
import { StudyStore } from '../../src/entities/store/studyStore';

const SUBJECT = '数据结构';
const COURSE = '数据结构（第 3 版）';
const OTHER_COURSE = '算法设计';
const LESSON_122 = '12.2 二叉树的中序遍历';
const LESSON_131 = '13.1 二叉树的遍历';
const PREVIEW_REL_122 = `notes/${SUBJECT}/${COURSE}/${LESSON_122}-预习.md`;
const REVIEW_REL_122 = `notes/${SUBJECT}/${COURSE}/${LESSON_122}-复习.md`;
const PREVIEW_REL_131 = `notes/${SUBJECT}/${COURSE}/${LESSON_131}-预习.md`;
const MOC_REL = `notes/${SUBJECT}/${COURSE}/_MOC.md`;
const ASSET_REL = 'assets/12.2 二叉树的中序遍历/遍历示例.png';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

let tmpRoot = '';
let store: StudyStore;
let vaultRoot = '';
let api: NotesApi;
let noteWriteEvents = 0;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w50-notes-api-'));
  vaultRoot = path.join(tmpRoot, 'vault');
  store = new StudyStore(path.join(tmpRoot, 'store'));
  store.init();
  noteWriteEvents = 0;
  api = createNotesApi({
    store,
    vaultRoot,
    defaultDay: () => '2026-12-25',
    exportRoot: path.join(tmpRoot, 'exports'),
    apiBase: () => 'http://127.0.0.1:47821',
    onNoteWritten: () => {
      noteWriteEvents += 1;
    }
  });
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function vaultAbs(relPath: string): string {
  return path.join(vaultRoot, ...relPath.split('/'));
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

type WriteInput = Parameters<NotesApi['writeNote']>[0];

function previewInput(overrides: Partial<WriteInput> = {}): WriteInput {
  return {
    subject: SUBJECT,
    course: COURSE,
    lesson: LESSON_122,
    kind: 'preview',
    body: '# 12.2 二叉树的中序遍历 · 预习\n\n中序遍历口诀：左子树 → 根 → 右子树。',
    organizedBy: 'unit-test',
    ...overrides
  };
}

function seedConceptAsset(): void {
  const asset = api.writeAsset({
    subject: SUBJECT,
    course: COURSE,
    assetPath: '12.2 二叉树的中序遍历/遍历示例.png',
    buffer: TINY_PNG
  });
  expect(asset.ok).toBe(true);
  expect(asset.link).toBe(ASSET_REL);
}

function seedCourseNotes(): void {
  const preview = api.writeNote(
    previewInput({
      body: '# 12.2 二叉树的中序遍历 · 预习\n\n中序遍历：左子树 → 根 → 右子树。'
    })
  );
  expect(preview.ok).toBe(true);
  const review = api.writeNote({
    subject: SUBJECT,
    course: COURSE,
    lesson: LESSON_122,
    kind: 'review',
    body: '# 12.2 二叉树的中序遍历 · 复习\n\n## 回忆骨架\n\n- 中序遍历：左、根、右（t=00:03）。'
  });
  expect(review.ok).toBe(true);
  const next = api.writeNote({
    subject: SUBJECT,
    course: COURSE,
    lesson: LESSON_131,
    kind: 'preview',
    body: '# 13.1 二叉树的遍历 · 预习\n\n前置知识：[[12.2 二叉树的中序遍历-预习]]。'
  });
  expect(next.ok).toBe(true);
}

describe('notesApi.writeNote production lint (Astra P2-2)', () => {
  it('runs lintNoteDraft on write and returns non-blocking lint findings for preview t=01:20', () => {
    const result = api.writeNote(previewInput({ body: '# 预习\n\n老师在 t=01:20 处给出定义。' }));
    expect(result.ok).toBe(true);
    expect(result.path).toBe(PREVIEW_REL_122);
    expect(Object.keys(result.lint).sort()).toEqual(['errors', 'ok', 'warnings']);
    expect(result.lint.ok).toBe(false);
    expect(result.lint.warnings).toEqual([]);
    expect(result.lint.errors[0]).toMatchObject({
      code: 'preview.raw_timestamp',
      severity: 'error',
      line: 3
    });
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_122))).toBe(true);
    expect(fs.readFileSync(vaultAbs(PREVIEW_REL_122), 'utf8')).toContain('t=01:20');
    expect(noteWriteEvents).toBe(1);
  });

  it('strictLint: true blocks the write with structured lint errors and leaves the Vault untouched', () => {
    const result = api.writeNote(
      previewInput({ body: '# 预习\n\n老师在 t=01:20 处给出定义。', strictLint: true })
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('NOTE_LINT_BLOCKED');
    expect(result.error).toContain('lint');
    expect(result.path).toBeUndefined();
    expect(result.lint.ok).toBe(false);
    expect(result.lint.errors.map((finding) => finding.code)).toContain('preview.raw_timestamp');
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_122))).toBe(false);
    expect(noteWriteEvents).toBe(0);
  });

  it('strictLint: true writes a clean preview note and reports lint.ok', () => {
    const result = api.writeNote(previewInput({ strictLint: true }));
    expect(result.ok).toBe(true);
    expect(result.lint).toEqual({ ok: true, errors: [], warnings: [] });
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_122))).toBe(true);
    expect(noteWriteEvents).toBe(1);
  });

  it('checks real Vault assets: existing concept diagram passes strictLint, missing one blocks', () => {
    seedConceptAsset();
    const bodyWithAsset = [
      '# 预习',
      '',
      '![遍历示例：二叉树结构示意图](<assets/12.2 二叉树的中序遍历/遍历示例.png>)'
    ].join('\n');
    const ok = api.writeNote(
      previewInput({ body: bodyWithAsset, strictLint: true, allowConceptDiagrams: true })
    );
    expect(ok.ok).toBe(true);
    expect(ok.lint).toEqual({ ok: true, errors: [], warnings: [] });

    const missingBody = [
      '# 预习',
      '',
      '![遍历示例：二叉树结构示意图](<assets/12.2 二叉树的中序遍历/不存在.png>)'
    ].join('\n');
    const blocked = api.writeNote(
      previewInput({
        lesson: '12.3 树的遍历',
        body: missingBody,
        strictLint: true,
        allowConceptDiagrams: true
      })
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.lint.errors.map((finding) => finding.code)).toContain('asset.missing');
    expect(fs.existsSync(vaultAbs(`notes/${SUBJECT}/${COURSE}/12.3 树的遍历-预习.md`))).toBe(false);
  });

  it('keeps the historical non-blocking return when strictLint is omitted', () => {
    const body = '# 预习\n\n见 t=00:30。\n\n![示例图](assets/missing.png)';
    const result = api.writeNote(previewInput({ body }));
    expect(result.ok).toBe(true);
    expect(result.lint.ok).toBe(false);
    expect(result.lint.errors.map((finding) => finding.code)).toEqual(
      expect.arrayContaining([
        'preview.raw_timestamp',
        'preview.image_not_allowed',
        'asset.missing'
      ])
    );
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_122))).toBe(true);
    expect(noteWriteEvents).toBe(1);
  });

  it('lints review notes for heading structure and open issues, blocking only under strictLint', () => {
    const missingHeading = api.writeNote({
      subject: SUBJECT,
      course: COURSE,
      lesson: LESSON_122,
      kind: 'review',
      body: '只有正文，没有标题。',
      strictLint: true,
      openIssueIds: ['iss_open_001']
    });
    expect(missingHeading.ok).toBe(false);
    expect(missingHeading.lint.errors.map((finding) => finding.code)).toContain(
      'review.missing_heading'
    );
    expect(missingHeading.lint.warnings.map((finding) => finding.code)).toContain(
      'review.dropped_open_issue'
    );

    const cleanReview = api.writeNote({
      subject: SUBJECT,
      course: COURSE,
      lesson: LESSON_122,
      kind: 'review',
      body: '# 12.2 复习\n\n## 未决项\n\n- iss_open_001：[待证] 还需复核。',
      strictLint: true,
      openIssueIds: ['iss_open_001']
    });
    expect(cleanReview.ok).toBe(true);
    expect(cleanReview.path).toBe(REVIEW_REL_122);
    expect(cleanReview.lint).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('preserves existing conflict semantics and still attaches lint to rejected writes', () => {
    const first = api.writeNote(previewInput());
    expect(first.ok).toBe(true);
    const before = fs.readFileSync(vaultAbs(PREVIEW_REL_122), 'utf8');
    const duplicate = api.writeNote(previewInput({ body: '# 新版\n\n见 t=00:10。' }));
    expect(duplicate.ok).toBe(false);
    expect(duplicate.conflict).toBe(true);
    expect(duplicate.error).toContain('exists');
    expect(duplicate.lint.errors.map((finding) => finding.code)).toContain('preview.raw_timestamp');
    expect(fs.readFileSync(vaultAbs(PREVIEW_REL_122), 'utf8')).toBe(before);
    expect(noteWriteEvents).toBe(1);
  });

  it('lints the markdown alias body and blocks strictLint failures', () => {
    const result = api.writeNote({
      subject: SUBJECT,
      course: COURSE,
      lesson: LESSON_131,
      kind: 'preview',
      markdown: '# 13.1 二叉树的遍历 · 预习\n\n见 [03:45]。',
      strictLint: true
    });
    expect(result.ok).toBe(false);
    expect(result.lint.errors[0]).toMatchObject({ code: 'preview.raw_timestamp', line: 3 });
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_131))).toBe(false);
  });
});

describe('notesApi.lintNote dry run', () => {
  it('discovers real Vault assets and writes nothing', () => {
    seedConceptAsset();
    const courseDir = vaultAbs(`notes/${SUBJECT}/${COURSE}`);
    const before = fs.readdirSync(courseDir).sort();
    const report = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      lesson: LESSON_122,
      kind: 'preview',
      body: [
        '# 预习',
        '',
        '![遍历示例：二叉树结构示意图](<assets/12.2 二叉树的中序遍历/遍历示例.png>)'
      ].join('\n'),
      allowConceptDiagrams: true
    });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.availableAssets).toEqual(['assets/12.2 二叉树的中序遍历/遍历示例.png']);
    expect(fs.readdirSync(courseDir).sort()).toEqual(before);
    expect(fs.existsSync(vaultAbs(PREVIEW_REL_122))).toBe(false);
  });

  it('detects broken relative image links against real Vault files', () => {
    seedConceptAsset();
    const report = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: [
        '# 预习',
        '',
        '![遍历示例：二叉树结构示意图](<assets/12.2 二叉树的中序遍历/遍历示例.png>)',
        '![遍历示例：树结构示意图](assets/missing-diagram.png)'
      ].join('\n'),
      allowConceptDiagrams: true
    });
    expect(report.ok).toBe(false);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ code: 'asset.missing', severity: 'error', line: 4 });
    expect(report.errors[0]?.message).toContain('assets/missing-diagram.png');
  });

  it('only discovers assets from the requested course directory', () => {
    const otherAsset = api.writeAsset({
      subject: SUBJECT,
      course: OTHER_COURSE,
      assetPath: '二叉树/树示例.png',
      buffer: TINY_PNG
    });
    expect(otherAsset.ok).toBe(true);
    const report = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: '# 预习\n\n![树结构示意图](assets/二叉树/树示例.png)',
      allowConceptDiagrams: true
    });
    expect(report.ok).toBe(false);
    expect(report.availableAssets).toEqual([]);
    expect(report.errors.map((finding) => finding.code)).toEqual(['asset.missing']);
  });

  it('flags preview timestamps and raw frame dumps, and gates images on allowConceptDiagrams', () => {
    const raw = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: [
        '# 预习',
        '',
        '老师在 t=01:20 处给出定义。',
        '![第一个采样帧](assets/20261224-224421-092f.png)'
      ].join('\n')
    });
    expect(raw.ok).toBe(false);
    const rawCodes = raw.errors.map((finding) => finding.code);
    expect(rawCodes).toContain('preview.raw_timestamp');
    expect(rawCodes).toContain('preview.raw_frame_dump');
    expect(rawCodes).not.toContain('preview.image_not_allowed');

    const conceptBody = '# 预习\n\n![树结构示意图](assets/树示例.png)';
    const rejected = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: conceptBody,
      availableAssets: ['assets/树示例.png']
    });
    expect(rejected.errors.map((finding) => finding.code)).toEqual(['preview.image_not_allowed']);
    const allowed = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: conceptBody,
      allowConceptDiagrams: true,
      availableAssets: ['assets/树示例.png']
    });
    expect(allowed.ok).toBe(true);
  });

  it('validates review heading structure and open issues', () => {
    const noHeading = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'review',
      body: '正文没有标题。',
      openIssueIds: ['iss_open_001']
    });
    expect(noHeading.ok).toBe(false);
    expect(noHeading.errors.map((finding) => finding.code)).toEqual(['review.missing_heading']);
    expect(noHeading.warnings.map((finding) => finding.code)).toEqual([
      'review.dropped_open_issue'
    ]);

    const clean = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'review',
      body: '# 复习\n\n## 未决项\n\n- iss_open_001 待证。',
      openIssueIds: ['iss_open_001']
    });
    expect(clean).toEqual({ ok: true, errors: [], warnings: [], availableAssets: [] });
  });

  it('merges caller-provided availableAssets with Vault discovery and dedupes', () => {
    seedConceptAsset();
    const report = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'review',
      body: [
        '# 复习',
        '',
        '![遍历示例：二叉树结构示意图](<assets/12.2 二叉树的中序遍历/遍历示例.png>)',
        '![补充示意图](assets/extra-diagram.png)'
      ].join('\n'),
      availableAssets: [
        'assets/extra-diagram.png',
        'assets/12.2 二叉树的中序遍历/遍历示例.png',
        'assets/extra-diagram.png'
      ]
    });
    expect(report.ok).toBe(true);
    expect(report.availableAssets).toEqual([
      'assets/12.2 二叉树的中序遍历/遍历示例.png',
      'assets/extra-diagram.png'
    ]);
  });

  it('never throws on malformed markdown or blank subject/course', () => {
    const blank = api.lintNote({ subject: '   ', course: '   ', kind: 'preview', body: '   ' });
    expect(blank.ok).toBe(false);
    expect(blank.errors.map((finding) => finding.code)).toContain('body.empty');
    expect(blank.availableAssets).toEqual([]);

    const unclosed = api.lintNote({
      subject: SUBJECT,
      course: COURSE,
      kind: 'preview',
      body: ['# 预习', '', '```text', 't=01:20 在代码块里'].join('\n')
    });
    expect(unclosed.ok).toBe(true);
    expect(unclosed.warnings[0]).toMatchObject({ code: 'markdown.unclosed_code_fence' });
  });
});

describe('notesApi.buildCourseMoc', () => {
  it('dry-run builds an Obsidian-native MOC with wikilinks from actual Vault notes', () => {
    seedCourseNotes();
    const moc = api.buildCourseMoc({ subject: SUBJECT, course: COURSE });
    expect(moc.ok).toBe(true);
    expect(moc.written).toBe(false);
    expect(moc.relPath).toBe(MOC_REL);
    expect(moc.absPath).toBe(vaultAbs(MOC_REL));
    expect(moc.noteCount).toBe(3);
    expect(fs.existsSync(moc.absPath)).toBe(false);
    expect(moc.markdown.startsWith('---\n')).toBe(true);
    expect(moc.markdown).toContain('type: course_moc');
    expect(moc.markdown).toContain(`subject: "${SUBJECT}"`);
    expect(moc.markdown).toContain(`course: "${COURSE}"`);
    expect(moc.markdown).toContain('## 讲次索引');
    expect(moc.markdown).toContain('[[12.2 二叉树的中序遍历-预习\\|12.2 二叉树的中序遍历 · 预习]]');
    expect(moc.markdown).toContain('[[12.2 二叉树的中序遍历-复习\\|12.2 二叉树的中序遍历 · 复习]]');
    expect(moc.markdown).toContain('[[13.1 二叉树的遍历-预习\\|13.1 二叉树的遍历 · 预习]]');
    expect(moc.markdown).toContain('## 跨讲概念链接');
    expect(moc.markdown).toContain(
      '[[12.2 二叉树的中序遍历-预习|12.2 二叉树的中序遍历 · 预习]]：被 [[13.1 二叉树的遍历-预习|13.1 二叉树的遍历 · 预习]] 引用'
    );
    expect(moc.bytes).toBe(Buffer.byteLength(moc.markdown, 'utf8'));
    expect(moc.hash).toBe(sha256(moc.markdown));
  });

  it('write: true atomically writes _MOC.md and never mutates lecture notes', () => {
    seedCourseNotes();
    const lecturePaths = [PREVIEW_REL_122, REVIEW_REL_122, PREVIEW_REL_131];
    const lectureBefore = new Map(
      lecturePaths.map((relPath) => [relPath, fs.readFileSync(vaultAbs(relPath), 'utf8')])
    );
    const moc = api.buildCourseMoc({
      subject: SUBJECT,
      course: COURSE,
      write: true,
      generatedAt: '2026-12-25'
    });
    expect(moc.ok).toBe(true);
    expect(moc.written).toBe(true);
    expect(moc.relPath).toBe(MOC_REL);
    expect(moc.absPath).toBe(vaultAbs(MOC_REL));
    const written = fs.readFileSync(moc.absPath, 'utf8');
    expect(written).toBe(moc.markdown);
    expect(written).toContain('updated_at: 2026-12-25');
    expect(written).toContain('[[12.2 二叉树的中序遍历-预习\\|12.2 二叉树的中序遍历 · 预习]]');
    expect(moc.bytes).toBe(Buffer.byteLength(written, 'utf8'));
    expect(moc.hash).toBe(sha256(written));
    for (const [relPath, content] of lectureBefore) {
      expect(fs.readFileSync(vaultAbs(relPath), 'utf8')).toBe(content);
    }
    const courseDir = vaultAbs(`notes/${SUBJECT}/${COURSE}`);
    const entries = fs.readdirSync(courseDir);
    expect(entries).toContain('_MOC.md');
    expect(
      entries.filter((name) => name.startsWith('.tmp') || name.startsWith('.studydesk-tmp'))
    ).toEqual([]);
    expect(noteWriteEvents).toBe(4);
  });

  it('excludes an existing _MOC.md from noteCount and stays deterministic on rebuild', () => {
    seedCourseNotes();
    const first = api.buildCourseMoc({
      subject: SUBJECT,
      course: COURSE,
      write: true,
      generatedAt: '2026-12-25'
    });
    expect(first.noteCount).toBe(3);
    const second = api.buildCourseMoc({
      subject: SUBJECT,
      course: COURSE,
      write: true,
      generatedAt: '2026-12-25'
    });
    expect(second.ok).toBe(true);
    expect(second.noteCount).toBe(3);
    expect(second.markdown).toBe(first.markdown);
    expect(second.markdown).not.toContain('[[_MOC]]');
    expect(second.markdown).not.toContain('_MOC.md');
  });

  it('scopes notes to the requested subject and course', () => {
    expect(api.writeNote(previewInput()).ok).toBe(true);
    const other = api.writeNote({
      subject: SUBJECT,
      course: OTHER_COURSE,
      lesson: '第 1 讲',
      kind: 'preview',
      body: '# 算法设计 · 预习\n\n动态规划。'
    });
    expect(other.ok).toBe(true);
    const courseMoc = api.buildCourseMoc({ subject: SUBJECT, course: COURSE });
    expect(courseMoc.noteCount).toBe(1);
    expect(courseMoc.markdown).toContain('12.2 二叉树的中序遍历-预习');
    expect(courseMoc.markdown).not.toContain('算法设计');
    const otherMoc = api.buildCourseMoc({ subject: SUBJECT, course: OTHER_COURSE });
    expect(otherMoc.noteCount).toBe(1);
    expect(otherMoc.markdown).toContain('第 1 讲-预习');
  });

  it('handles empty courses gracefully and rejects unsafe MOC segments', () => {
    const empty = api.buildCourseMoc({ subject: SUBJECT, course: '空课程' });
    expect(empty.ok).toBe(true);
    expect(empty.noteCount).toBe(0);
    expect(empty.written).toBe(false);
    expect(empty.markdown).toContain('共 0 篇笔记');
    expect(empty.markdown).toContain('目前还没有跨讲概念链接。');
    expect(fs.existsSync(empty.absPath)).toBe(false);

    const blank = api.buildCourseMoc({ subject: '  ', course: COURSE, write: true });
    expect(blank.ok).toBe(false);
    expect(blank.error).toContain('学科');
    const traversal = api.buildCourseMoc({
      subject: SUBJECT,
      course: '../escape',
      write: true
    });
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toContain('路径分隔符');
    expect(fs.existsSync(path.join(tmpRoot, 'escape'))).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, 'vault', 'escape'))).toBe(false);
  });

  it('passes open issues into the MOC and renders date-only updated_at deterministically', () => {
    seedCourseNotes();
    const first = api.buildCourseMoc({
      subject: SUBJECT,
      course: COURSE,
      generatedAt: '2026-12-25T23:59:59.000Z',
      openIssues: [{ id: 'ISS-1', summary: '待证结论', severity: 'high', lesson: LESSON_122 }]
    });
    const second = api.buildCourseMoc({
      subject: SUBJECT,
      course: COURSE,
      generatedAt: '2026-12-25',
      openIssues: [{ id: 'ISS-1', summary: '待证结论', severity: 'high', lesson: LESSON_122 }]
    });
    expect(first.ok).toBe(true);
    expect(first.markdown).toBe(second.markdown);
    expect(first.markdown).toContain('**ISS-1**');
    expect(first.markdown).toContain('待证结论');
    expect(first.markdown).toContain('## 待证与未决问题');
    expect(first.markdown).toContain('updated_at: 2026-12-25');
    expect(first.markdown).not.toContain('T23:59:59');
  });
});

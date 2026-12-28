import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildNotePrompt } from '../notes/notePrompt';
import { formatClock, packIdFor } from '../vpm/pack';
import { isSameLessonUrl } from '../../shared/url';
import {
  buildSessionMaterial,
  groupDayLessons,
  type MaterialLessonSummary,
  type MaterialScope,
  type SessionMaterial
} from './sessionMaterial';
import type { StudyStore } from './studyStore';

export interface ExportPackInput {
  store: StudyStore;
  vaultRoot: string;
  day: string;
  subject: string;
  course: string;
  lesson: string;
  /** Optional lesson URL filter so only that lesson's cards are exported. */
  courseUrl?: string;
  /** Optional explicit VPM pack ID for unambiguous single-lesson export (M12). */
  packId?: string;
  /** Optional taskId → authoritative packId resolver for task-level packs. */
  resolveTaskPackId?: (taskId: string) => string | null | undefined;
  /** Explicit consent to export all lessons on a multi-lesson day (M12). */
  includeAllDay?: boolean;
  /**
   * Explicit consent to write the user's private foreground (in-class) note
   * into session.json and transcript.md. Default false, matching
   * `export_review_bundle`'s privacy baseline.
   */
  includeForegroundNote?: boolean;
  exportRoot: string;
  apiBase: string;
  now?: Date;
}

export interface ExportPackResult {
  ok: boolean;
  /** Stable user-facing path (`<exportRoot>/<day> <lesson>`), pointing at the latest version. */
  dir?: string;
  /** Immutable versioned directory containing the stable course short ID. */
  versionDir?: string;
  version?: string;
  shortId?: string;
  files?: string[];
  cardCount?: number;
  promptPath?: string;
  promptText?: string;
  code?: string;
  courses?: MaterialLessonSummary[];
  error?: string;
}

function safeFolderName(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
    .replace(/\.+$/, '');
  return cleaned || 'lesson';
}

function timelineLabelFor(card: SessionMaterial['cards'][number]): string {
  if (card.timebase === 'captions_absolute') return '字幕绝对时间（视频时间轴，不重复偏移）';
  if (card.audioWindowStartKnown) {
    return `视频绝对秒（audioWindowStart=${card.audioWindowStart}s${
      card.audioDurationSeconds !== null
        ? `，audioDurationSeconds=${card.audioDurationSeconds}s`
        : ''
    }）`;
  }
  return '⚠ 音频窗起点未知（旧版数据）：以下为窗口内相对秒，不代表讲次时间';
}

export function renderTranscriptMarkdown(
  material: SessionMaterial,
  options: { foregroundNoteExcluded?: boolean } = {}
): string {
  const lines: string[] = [
    `# 素材逐句转写 · ${material.day}`,
    '',
    `- 学科：${material.subject}`,
    `- 课程：${material.course}`,
    `- 讲次：${material.lesson}`,
    `- 素材卡：${material.cards.length} 张（这是证据，不是成品笔记）`,
    `- 导出范围：${
      material.scope.kind === 'all_day'
        ? '整日全部课程（显式 include_all_day）'
        : material.scope.kind === 'pack'
          ? `单个讲次（pack_id=${material.scope.packId}）`
          : `单个讲次（course_url=${material.scope.courseUrl ?? '未记录'}）`
    }`,
    ''
  ];
  if (material.foregroundNote && material.foregroundNote.trim()) {
    lines.push('## 前台 Markdown 笔记（用户现场记录）', '', material.foregroundNote.trim(), '');
  } else if (options.foregroundNoteExcluded === true) {
    lines.push(
      '> 用户私密随堂笔记（foreground_note）默认不写入素材包；仅当调用方显式传 include_foreground_note=true 才包含。',
      ''
    );
  }
  material.cards.forEach((card, index) => {
    lines.push(`## 素材 ${index + 1} · 锚点 ${card.anchor}（视频 ${card.anchorSeconds}s）`);
    lines.push('');
    lines.push(
      `- 图片：\`${card.image.path}\`${card.image.pixels ? `（${card.image.pixels.width}×${card.image.pixels.height}px）` : ''}`
    );
    lines.push(`- 我的一句话：${card.note || '（空）'}`);
    lines.push(`- 课程：${card.course || '（未知）'} · ${card.courseUrl || '（无 URL）'}`);
    lines.push(`- 时间基准：${timelineLabelFor(card)}`);
    lines.push('');
    if (card.transcript.length > 0) {
      lines.push('老师原话（证据层，按句带时间；ASR 错字不代表老师讲错）：');
      lines.push('');
      for (const segment of card.transcript) {
        lines.push(`- [${formatClock(segment.time)}] ${segment.text}`);
      }
      lines.push('');
    } else {
      lines.push('（这张素材没有逐句转写；只有截图与一句话。）');
      lines.push('');
    }
    if (card.captions.length > 0) {
      lines.push('字幕（原文，本身是视频绝对时间）：');
      lines.push('');
      for (const caption of card.captions) lines.push(`- ${caption}`);
      lines.push('');
    }
  });
  return lines.join('\n');
}

type ScopeResolution =
  | {
      ok: true;
      courseUrl: string;
      packId: string;
      scope: MaterialScope;
      shortId: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
      courses: MaterialLessonSummary[];
    };

function describeLessons(lessons: MaterialLessonSummary[]): string {
  return lessons
    .map(
      (lesson) =>
        `${lesson.course}${lesson.courseUrl ? `（${lesson.courseUrl}）` : ''} · pack_id=${lesson.packId} · ${lesson.cardCount} 张卡`
    )
    .join('；');
}

/**
 * M12: resolve an explicit single-lesson scope. Multi-lesson days must be
 * disambiguated via `packId` / `courseUrl` (or a unique course name), or the
 * caller must explicitly opt into `includeAllDay: true`.
 */
function resolveExportScope(
  input: ExportPackInput,
  lessons: MaterialLessonSummary[]
): ScopeResolution {
  const packIdInput = typeof input.packId === 'string' ? input.packId.trim() : '';
  const courseUrlInput = typeof input.courseUrl === 'string' ? input.courseUrl.trim() : '';

  if (packIdInput) {
    const found = lessons.find((lesson) => lesson.packId === packIdInput);
    if (!found) {
      return {
        ok: false,
        code: 'scope_not_found',
        error: `pack_id=${packIdInput} 不属于 ${input.day} 的素材。可选课程：${describeLessons(lessons)}`,
        courses: lessons
      };
    }
    return {
      ok: true,
      courseUrl: found.courseUrl,
      packId: found.packId,
      scope: { kind: 'pack', courseUrl: found.courseUrl || null, packId: found.packId },
      shortId: found.packId.slice(0, 8)
    };
  }

  if (courseUrlInput) {
    const found = lessons.find(
      (lesson) => lesson.courseUrl && isSameLessonUrl(lesson.courseUrl, courseUrlInput)
    );
    if (!found) {
      return {
        ok: false,
        code: 'scope_not_found',
        error: `course_url=${courseUrlInput} 在 ${input.day} 没有匹配的素材。可选课程：${describeLessons(lessons)}`,
        courses: lessons
      };
    }
    return {
      ok: true,
      courseUrl: found.courseUrl,
      packId: found.packId,
      scope: { kind: 'course', courseUrl: found.courseUrl || null, packId: found.packId },
      shortId: found.packId.slice(0, 8)
    };
  }

  if (lessons.length <= 1) {
    const only = lessons[0];
    const fallbackPackId = packIdFor(input.day, only?.course ?? input.course, '');
    const packId = only?.packId ?? fallbackPackId;
    return {
      ok: true,
      courseUrl: only?.courseUrl ?? '',
      packId: only?.packId ?? '',
      scope: only
        ? { kind: 'course', courseUrl: only.courseUrl || null, packId: only.packId }
        : { kind: 'all_day', courseUrl: null, packId: null },
      shortId: packId.slice(0, 8)
    };
  }

  if (input.includeAllDay === true) {
    const allDayId = packIdFor(input.day, '__all_day__', '');
    return {
      ok: true,
      courseUrl: '',
      packId: '',
      scope: { kind: 'all_day', courseUrl: null, packId: null },
      shortId: allDayId.slice(0, 8)
    };
  }

  const courseName = typeof input.course === 'string' ? input.course.trim() : '';
  const matched = courseName ? lessons.filter((lesson) => lesson.course.trim() === courseName) : [];
  if (matched.length === 1) {
    const found = matched[0]!;
    return {
      ok: true,
      courseUrl: found.courseUrl,
      packId: found.packId,
      scope: { kind: 'course', courseUrl: found.courseUrl || null, packId: found.packId },
      shortId: found.packId.slice(0, 8)
    };
  }

  return {
    ok: false,
    code: 'multiple_courses',
    error:
      `${input.day} 有 ${lessons.length} 门不同课程，未提供 pack_id / course_url，拒绝静默混导整日所有课。` +
      `请从 courses 里选一门（传 pack_id 或 course_url）后重试，或显式传 include_all_day=true 才导出整日。可选课程：${describeLessons(
        lessons
      )}`,
    courses: lessons
  };
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function nextVersionNumber(versionsDir: string): number {
  let max = 0;
  try {
    for (const entry of fs.readdirSync(versionsDir)) {
      const match = /^v(\d+)$/.exec(entry);
      if (match?.[1]) max = Math.max(max, Number(match[1]));
    }
  } catch {
    // versions dir does not exist yet
  }
  return max + 1;
}

/**
 * M13: atomically point `<day> <lesson>` at the freshly completed version
 * directory. Existing complete packages (and any user-added files) are never
 * deleted — a legacy non-symlink directory is moved aside for preservation.
 */
function switchCurrentPointer(legacyDir: string, versionDir: string): void {
  const parent = path.dirname(legacyDir);
  const relativeTarget = path.relative(parent, versionDir) || versionDir;
  const existing = lstatOrNull(legacyDir);
  if (existing && !existing.isSymbolicLink()) {
    const preserved = path.join(
      path.dirname(versionDir),
      `legacy-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    );
    fs.renameSync(legacyDir, preserved);
  }
  const tempLink = path.join(
    parent,
    `.current-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.symlinkSync(relativeTarget, tempLink, 'dir');
    fs.renameSync(tempLink, legacyDir);
    return;
  } catch {
    try {
      fs.rmSync(tempLink, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
  // Fallback for filesystems without symlink permission: copy into place,
  // swapping via rename (old target is already preserved above).
  const stagingLegacy = path.join(
    parent,
    `.legacy-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  fs.cpSync(versionDir, stagingLegacy, { recursive: true });
  const current = lstatOrNull(legacyDir);
  if (current?.isSymbolicLink()) fs.rmSync(legacyDir, { force: true });
  fs.renameSync(stagingLegacy, legacyDir);
}

export function exportMaterialPack(input: ExportPackInput): ExportPackResult {
  if (input.store.listDay(input.day).length === 0) {
    return { ok: false, error: `${input.day} 还没有素材卡片，先按 S 记几张再导出` };
  }
  const lessons = groupDayLessons(
    input.store,
    input.day,
    input.resolveTaskPackId ? { resolveTaskPackId: input.resolveTaskPackId } : {}
  );
  const scope = resolveExportScope(input, lessons);
  if (!scope.ok) {
    return { ok: false, code: scope.code, error: scope.error, courses: scope.courses };
  }
  const material = buildSessionMaterial({
    store: input.store,
    vaultRoot: input.vaultRoot,
    day: input.day,
    subject: input.subject,
    course: input.course,
    lesson: input.lesson,
    courseUrl: scope.courseUrl,
    packId: scope.packId,
    ...(input.resolveTaskPackId ? { resolveTaskPackId: input.resolveTaskPackId } : {}),
    scope: scope.scope,
    now: input.now
  });
  if (material.cards.length === 0) {
    return { ok: false, error: `${input.day} 还没有素材卡片，先按 S 记几张再导出` };
  }
  const includeForegroundNote = input.includeForegroundNote === true;
  const hadForegroundNote = Boolean(material.foregroundNote && material.foregroundNote.trim());
  const exportedMaterial: SessionMaterial = { ...material };
  if (!includeForegroundNote) delete exportedMaterial.foregroundNote;

  const folderName = `${input.day} ${safeFolderName(input.lesson)}`;
  const legacyDir = path.join(input.exportRoot, folderName);
  const versionRoot = path.join(input.exportRoot, `${folderName} [${scope.shortId}]`);
  const versionsDir = path.join(versionRoot, 'versions');
  const staging = path.join(
    versionRoot,
    `.staging-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  let stagingActive = true;
  try {
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(path.join(staging, 'assets', input.day), { recursive: true });
    const copiedAssets: string[] = [];
    for (const card of material.cards) {
      const source = input.store.resolveAsset(card.image.path);
      const sourceStat = fs.statSync(source);
      const imageName = path.basename(card.image.path) || `${card.id}.png`;
      const target = path.join(staging, 'assets', input.day, imageName);
      fs.copyFileSync(source, target);
      const targetStat = fs.statSync(target);
      if (!targetStat.isFile() || targetStat.size !== sourceStat.size) {
        throw new Error(`资源拷贝校验失败：${card.image.path}`);
      }
      copiedAssets.push(path.posix.join('assets', input.day, imageName));
    }

    const files: string[] = ['session.json', 'transcript.md', 'prompt.md', ...copiedAssets];
    const sessionJson = `${JSON.stringify(exportedMaterial, null, 2)}\n`;
    const transcriptText = `${renderTranscriptMarkdown(exportedMaterial, {
      foregroundNoteExcluded: !includeForegroundNote && hadForegroundNote
    })}\n`;
    const promptText = buildNotePrompt({
      day: input.day,
      subject: input.subject,
      course: input.course,
      lesson: input.lesson,
      cardCount: material.cards.length,
      packDir: legacyDir,
      notePath: material.noteTargets.note,
      packId: material.scope.packId
    });
    fs.writeFileSync(path.join(staging, 'session.json'), sessionJson, 'utf8');
    fs.writeFileSync(path.join(staging, 'transcript.md'), transcriptText, 'utf8');
    fs.writeFileSync(path.join(staging, 'prompt.md'), `${promptText}\n`, 'utf8');
    for (const name of ['session.json', 'transcript.md', 'prompt.md']) {
      const stat = fs.statSync(path.join(staging, name));
      if (!stat.isFile() || stat.size === 0) throw new Error(`导出文件校验失败：${name}`);
    }

    const versionNumber = nextVersionNumber(versionsDir);
    const version = `v${versionNumber}`;
    const versionDir = path.join(versionsDir, version);
    fs.renameSync(staging, versionDir);
    stagingActive = false;
    if (!fs.existsSync(path.join(versionDir, 'session.json'))) {
      throw new Error(`版本目录写入后校验失败：${versionDir}`);
    }
    switchCurrentPointer(legacyDir, versionDir);
    if (!fs.existsSync(path.join(legacyDir, 'session.json'))) {
      throw new Error(`切换最新版本指针后校验失败：${legacyDir}`);
    }
    return {
      ok: true,
      dir: legacyDir,
      versionDir,
      version,
      shortId: scope.shortId,
      files,
      cardCount: material.cards.length,
      promptPath: path.join(legacyDir, 'prompt.md'),
      promptText
    };
  } catch (error) {
    if (stagingActive) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

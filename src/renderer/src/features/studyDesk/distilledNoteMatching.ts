import type { NoteSummary } from '../../../../entities/notes/notesVault';
import type { CardSeekTarget } from '../../../../shared/ipc';
import { canonicalizeLessonUrl } from '../../../../shared/url';
import { buildVaultAssetProtocolUrl } from '../../../../shared/vaultWorkspace';
import type { StudyDeskItem, StudyDeskSnapshot } from '../../../../shared/studyDeskHomeContract';

/**
 * Read-only bridge to the current lesson's verified finished notes. The main
 * process already indexes `study_desk_items.note_rel_path` against a Vault
 * scan, so the workbench never re-scans the whole Vault on lesson switches.
 */
export interface DistilledNoteDeskItemSource {
  sourceUrl: string | null;
  noteRelPath: string | null;
  taskId?: string | null;
  packId?: string | null;
  distilledAt?: string | null;
}

export interface DistilledNoteCandidate {
  relPath: string;
  title: string;
  course: string;
  lesson: string;
  updatedAt: string;
  taskId: string | null;
  packId: string | null;
  /** True when a `study_desk_items.note_rel_path` credential verifies this note. */
  verified: boolean;
  /** Match strength for manual fallback ordering (not part of the public UI). */
  strength?: number;
}

export interface DistilledNoteMatch {
  candidates: DistilledNoteCandidate[];
  preferredRelPath: string | null;
  matchedFromDesk: boolean;
}

export function noteFileName(relPath: string): string {
  const segments = relPath.replace(/\\/g, '/').split('/');
  return (segments[segments.length - 1] ?? relPath).replace(/\.md$/i, '');
}

export function noteDisplayTitle(note: Pick<NoteSummary, 'title' | 'lesson' | 'relPath'>): string {
  const title = note.title.trim();
  if (title) return title;
  const lesson = note.lesson.trim();
  if (lesson) return lesson;
  return noteFileName(note.relPath);
}

function noteTime(note: Pick<NoteSummary, 'updatedAt'>): number {
  const parsed = Date.parse(note.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function byNewest(
  left: Pick<NoteSummary, 'updatedAt' | 'relPath'>,
  right: Pick<NoteSummary, 'updatedAt' | 'relPath'>
): number {
  return noteTime(right) - noteTime(left) || left.relPath.localeCompare(right.relPath);
}

function deskNotePath(item: DistilledNoteDeskItemSource): string | null {
  const relPath = (item.noteRelPath ?? '').trim();
  return relPath || null;
}

function lessonKeysForDeskItem(item: Pick<StudyDeskItem, 'sourceUrl'>): Set<string> {
  const keys = new Set<string>();
  const canonical = canonicalizeLessonUrl(item.sourceUrl ?? '');
  if (canonical) keys.add(canonical);
  const raw = (item.sourceUrl ?? '').trim();
  if (raw) keys.add(raw);
  return keys;
}

/**
 * Picks the current lesson's verified finished note from a desk snapshot.
 * Matching is only on the exact source URL / canonical lesson key, so the
 * other Bilibili parts (P1/P2/...) never borrow each other's notes.
 */
export function matchVerifiedDeskNote(
  snapshot: Pick<StudyDeskSnapshot, 'items'> | null | undefined,
  currentCourseUrl: string
): {
  item: StudyDeskItem;
  relPath: string;
  taskId: string | null;
  packId: string | null;
} | null {
  const canonical = canonicalizeLessonUrl(currentCourseUrl);
  if (!snapshot || !canonical) return null;
  const matches = snapshot.items.filter((item) => {
    if (item.kind === 'todo' || item.hidden || item.noteConflict) return false;
    if (!deskNotePath(item)) return false;
    return lessonKeysForDeskItem(item).has(canonical);
  });
  if (matches.length === 0) return null;
  matches.sort((left, right) => {
    const leftTime = Date.parse(left.distilledAt ?? left.updatedAt ?? '');
    const rightTime = Date.parse(right.distilledAt ?? right.updatedAt ?? '');
    const safeLeft = Number.isFinite(leftTime) ? leftTime : 0;
    const safeRight = Number.isFinite(rightTime) ? rightTime : 0;
    return safeRight - safeLeft || right.id.localeCompare(left.id);
  });
  const item = matches[0]!;
  const relPath = deskNotePath(item);
  if (!relPath) return null;
  return {
    item,
    relPath,
    taskId: item.taskId ?? null,
    packId: item.packId ?? null
  };
}

/**
 * Collects Vault note paths already bound to any OTHER visible desk item (e.g.
 * another Bilibili part or a different course). Those paths must never be
 * picked by weak/title fallback when the current lesson has no exact binding.
 */
export function collectBoundOtherDeskNotePaths(
  snapshot: Pick<StudyDeskSnapshot, 'items'> | null | undefined,
  currentCourseUrl: string
): Set<string> {
  const canonical = canonicalizeLessonUrl(currentCourseUrl);
  const currentRelPaths = new Set<string>();
  const bound = new Set<string>();
  if (!snapshot) return bound;
  for (const item of snapshot.items) {
    if (item.kind === 'todo' || item.hidden) continue;
    const relPath = deskNotePath(item);
    if (!relPath) continue;
    if (canonical && lessonKeysForDeskItem(item).has(canonical)) {
      currentRelPaths.add(relPath);
      continue;
    }
    bound.add(relPath);
  }
  // Shared N:1 notes bound to the current lesson must never be treated as
  // belonging solely to another part just because sibling parts reference the same file.
  for (const relPath of currentRelPaths) {
    bound.delete(relPath);
  }
  return bound;
}

function urlPartNumber(url: string): number | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
    const raw = parsed.searchParams.get('p');
    if (raw) {
      if (!/^[1-9]\d*$/.test(raw)) return null;
      const num = Number(raw);
      return Number.isFinite(num) && num >= 1 ? num : null;
    }
    if (isBilibili && /^\/video\/BV[0-9A-Za-z]{10}(?:\/|$)/i.test(parsed.pathname)) {
      return 1;
    }
    return null;
  } catch {
    return null;
  }
}

function noteExplicitPartNumbers(note: Pick<NoteSummary, 'lesson' | 'relPath'>): number[] | null {
  const text = `${note.lesson} ${note.relPath}`;
  const rangeMatch =
    /(?:^|[\s/_\-(（])P\s*(\d+)\s*[-–—~～]\s*(?:P\s*)?(\d+)(?=$|[\s/_\-)）·•,，、])/iu.exec(text);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start && end - start <= 200) {
      const parts: number[] = [];
      for (let p = start; p <= end; p += 1) parts.push(p);
      return parts;
    }
  }
  const listMatch =
    /(?:^|[\s/_\-(（])((?:P\s*\d+\s*[/、+&,]\s*)+P\s*\d+)(?=$|[\s/_\-)）·•])/iu.exec(text);
  if (listMatch?.[1]) {
    const nums = [...listMatch[1].matchAll(/P\s*(\d+)/giu)]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isFinite(n) && n >= 1);
    if (nums.length >= 2) return [...new Set(nums)];
  }
  const singleMatch = /(?:^|[\s/_\-(（])(?:[pP]\s*(\d+)|第\s*(\d+)\s*[讲节集话课])/u.exec(text);
  const raw = singleMatch?.[1] ?? singleMatch?.[2];
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 1 ? [num] : null;
}

function hasConflictingPart(
  note: Pick<NoteSummary, 'lesson' | 'relPath' | 'distillSourceUrls'>,
  currentCourseUrl: string
): boolean {
  const canonicalCurrent = canonicalizeLessonUrl(currentCourseUrl);
  if (canonicalCurrent && Array.isArray(note.distillSourceUrls) && note.distillSourceUrls.length > 0) {
    const boundUrls = note.distillSourceUrls.map((url) => canonicalizeLessonUrl(url));
    if (boundUrls.includes(canonicalCurrent)) return false;
  }
  const urlPart = urlPartNumber(currentCourseUrl);
  if (urlPart === null) return false;
  const noteParts = noteExplicitPartNumbers(note);
  return noteParts !== null && !noteParts.includes(urlPart);
}

export interface ScoreNoteOptions {
  currentCourseUrl: string;
  courseTitle?: string;
  lessonLabel?: string;
  /** Paths bound to other sources/parts in the desk snapshot (excluded from auto-fallback). */
  boundOtherRelPaths?: ReadonlySet<string>;
}

/**
 * Scores finished Vault notes for the current lesson. A verified desk binding
 * always wins; otherwise only an exact course+lesson match that is NOT bound
 * to another source/part (and has no conflicting part number) sets
 * `preferredRelPath`. Weak matches (course-only, folder-only, or same lesson
 * title in another course) stay in `candidates` for manual selection only.
 */
export function scoreDistilledNotes(
  notes: ReadonlyArray<NoteSummary>,
  options: ScoreNoteOptions,
  deskVerified: {
    relPath: string;
    taskId: string | null;
    packId: string | null;
  } | null,
  deskNote?: NoteSummary | null
): DistilledNoteMatch {
  const sorted = [...notes].sort(byNewest);
  if (deskVerified) {
    const note = sorted.find((entry) => entry.relPath === deskVerified.relPath);
    const resolved = note ?? deskNote ?? null;
    if (resolved) {
      return {
        candidates: [
          {
            relPath: resolved.relPath,
            title: noteDisplayTitle(resolved),
            course: resolved.course,
            lesson: resolved.lesson,
            updatedAt: resolved.updatedAt,
            taskId: deskVerified.taskId,
            packId: deskVerified.packId,
            verified: true
          }
        ],
        preferredRelPath: resolved.relPath,
        matchedFromDesk: true
      };
    }
  }
  const canonical = canonicalizeLessonUrl(options.currentCourseUrl);
  if (!canonical) {
    return { candidates: [], preferredRelPath: null, matchedFromDesk: false };
  }
  const courseTitle = (options.courseTitle ?? '').trim();
  const lessonLabel = (options.lessonLabel ?? '').trim();
  if (!courseTitle && !lessonLabel) {
    return { candidates: [], preferredRelPath: null, matchedFromDesk: false };
  }
  const boundOtherRelPaths = options.boundOtherRelPaths ?? new Set<string>();
  const candidates: DistilledNoteCandidate[] = [];
  const autoEligible: DistilledNoteCandidate[] = [];
  for (const note of sorted) {
    const isBoundElsewhere = boundOtherRelPaths.has(note.relPath);
    const partMismatch = hasConflictingPart(note, options.currentCourseUrl);
    const course = note.course.trim();
    const lesson = note.lesson.trim();
    const path = note.relPath.replace(/\\/g, '/');
    const exactLesson = lessonLabel !== '' && lesson === lessonLabel;
    const exactCourse = courseTitle !== '' && course === courseTitle;
    const pathHasCourse = courseTitle !== '' && path.includes(`/${courseTitle}/`);
    const pathHasLesson = lessonLabel !== '' && path.includes(`/${lessonLabel}`);
    if (!exactLesson && !(exactCourse && (pathHasLesson || pathHasCourse))) continue;
    const strength =
      (exactCourse ? 4 : 0) +
      (pathHasCourse ? 2 : 0) +
      (exactLesson ? 2 : 0) +
      (pathHasLesson ? 1 : 0);
    const candidate: DistilledNoteCandidate = {
      relPath: note.relPath,
      title: noteDisplayTitle(note),
      course: note.course,
      lesson: note.lesson,
      updatedAt: note.updatedAt,
      taskId: null,
      packId: null,
      verified: false,
      strength
    };
    candidates.push(candidate);
    if (!isBoundElsewhere && !partMismatch && exactCourse && exactLesson) {
      autoEligible.push(candidate);
    }
  }
  candidates.sort((left, right) => (right.strength ?? 0) - (left.strength ?? 0));
  autoEligible.sort((left, right) => (right.strength ?? 0) - (left.strength ?? 0));
  return {
    candidates,
    preferredRelPath: autoEligible[0]?.relPath ?? null,
    matchedFromDesk: false
  };
}

export type NotesPaneTab = 'notes' | 'distilled' | 'cards';

/**
 * Default tab rule (Jie): a lesson with a matched finished note opens the
 * distilled reader; a lesson without one stays on the companion notes tab.
 * Manual selection is stored per lesson, so it is never overwritten within
 * the same lesson.
 */
export function resolveDefaultNotesTab(
  hasMatchedDistilled: boolean,
  manualChoiceThisLesson: NotesPaneTab | null
): NotesPaneTab {
  if (manualChoiceThisLesson) return manualChoiceThisLesson;
  return hasMatchedDistilled ? 'distilled' : 'notes';
}

/**
 * Strips a stable lesson key from its canonical URL so Bilibili parts are
 * distinct keys. `?p=1` already canonicalizes to the base URL.
 */
export function lessonKeyForNotes(currentCourseUrl: string): string {
  return canonicalizeLessonUrl(currentCourseUrl);
}

const IGNORED_REF_SCHEMES = ['http://', 'https://', 'data:', 'studydesk-card:', 'mailto:'];
const SAFE_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i;

/**
 * Resolves a Vault-relative image from the finished note's own folder. The
 * main process already inlined readable raster files; this fallback keeps
 * relative paths from being clipped by the renderer's offline URL policy.
 */
export function resolveVaultNoteImageSrc(noteDir: string, rawSrc: string): string | null {
  const src = rawSrc.trim();
  if (!src || src.startsWith('#')) return null;
  const lowered = src.toLowerCase();
  if (IGNORED_REF_SCHEMES.some((prefix) => lowered.startsWith(prefix))) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
  if (!SAFE_IMAGE_EXT.test(src.split('#')[0] ?? '')) return null;
  let decoded = src;
  try {
    decoded = decodeURI(src);
  } catch {
    decoded = src;
  }
  const clean = decoded.replace(/^\.\//, '');
  const baseParts = noteDir.split('/').filter(Boolean);
  const stack = clean.startsWith('/') ? [] : [...baseParts];
  const srcParts = clean.replace(/^\/+/, '').split('/').filter(Boolean);
  for (const part of srcParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack[0] !== 'notes') return null;
  return buildVaultAssetProtocolUrl(stack.join('/'));
}

/**
 * Adds a fallback anchor timestamp for relative Vault images whose alt text
 * is a plain timestamp (e.g. `![1:23 截图](assets/x.png)`). MarkdownRenderer
 * already handles alt/title anchors for `data:` images; this keeps the same
 * click-to-seek behavior for inlined Vault assets.
 */
export function imageAnchorSnapshot(text: string): number | null {
  const match = /(\d{1,3}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (!match) return null;
  if (match[3] !== undefined) {
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (seconds >= 60) return null;
  return minutes * 60 + seconds;
}

export function buildSeekTarget(seconds: number, currentCourseUrl: string): CardSeekTarget {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return {
    seconds: safe,
    ...(currentCourseUrl ? { courseUrl: currentCourseUrl } : {})
  };
}

const FM_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

function unquoteYamlItem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function stripYamlCommentForUrl(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

/** Browser-safe parser for `distill_source_urls` in a finished note's YAML frontmatter. */
export function parseFrontmatterSourceUrls(markdown: string): string[] {
  const match = FM_RE.exec(markdown);
  if (match?.index !== 0) return [];
  const lines = (match[1] ?? '').split(/\r?\n/);
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const cleaned = value.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    urls.push(cleaned);
  };
  for (let i = 0; i < lines.length; i += 1) {
    const field = /^distill_source_urls\s*:\s*(.*)$/.exec(lines[i] ?? '');
    if (!field) continue;
    const inline = stripYamlCommentForUrl(field[1] ?? '');
    if (inline.startsWith('[') && inline.endsWith(']')) {
      const inner = inline.slice(1, -1).trim();
      if (!inner) return urls;
      let start = 0;
      let quote: "'" | '"' | null = null;
      for (let k = 0; k < inner.length; k += 1) {
        const ch = inner[k]!;
        if (quote === '"') {
          if (ch === '\\') k += 1;
          else if (ch === '"') quote = null;
          continue;
        }
        if (quote === "'") {
          if (ch === "'") {
            if (inner[k + 1] === "'") k += 1;
            else quote = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ',') {
          push(unquoteYamlItem(inner.slice(start, k)));
          start = k + 1;
        }
      }
      if (quote === null) push(unquoteYamlItem(inner.slice(start)));
      return urls;
    }
    if (!inline) {
      let indent: string | null = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j] ?? '';
        if (!next.trim() || /^[ \t]*#/.test(next)) continue;
        const item = /^([ \t]+)-[ \t]+(.*)$/.exec(next);
        if (!item) break;
        if (indent === null) indent = item[1]!;
        if (item[1] !== indent) break;
        push(unquoteYamlItem(stripYamlCommentForUrl(item[2] ?? '')));
      }
      return urls;
    }
  }
  return urls;
}

function bilibiliBvidAndPart(rawUrl: string): { bvid: string; part: number; canonicalUrl: string } | null {
  const canonicalUrl = canonicalizeLessonUrl(rawUrl);
  if (!canonicalUrl) return null;
  try {
    const parsed = new URL(canonicalUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) return null;
    const match = /^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/.exec(parsed.pathname);
    if (!match?.[1]) return null;
    const rawPart = parsed.searchParams.get('p');
    if (rawPart !== null && !/^[1-9]\d*$/.test(rawPart)) return null;
    const part = rawPart ? Number(rawPart) : 1;
    if (!Number.isSafeInteger(part) || part < 1) return null;
    return { bvid: match[1], part, canonicalUrl };
  } catch {
    return null;
  }
}

/**
 * Builds a `partNumber -> canonicalUrl` map from `distill_source_urls` (plus
 * `currentCourseUrl` as a same-BV fallback). Returns an empty map when no
 * multi-part URLs are declared so ordinary single-P notes behave identically.
 */
export function buildPartUrlMap(
  sourceUrls: ReadonlyArray<string>,
  currentCourseUrl?: string
): Map<number, string> {
  const map = new Map<number, string>();
  if (sourceUrls.length === 0) return map;
  let primaryBvid: string | null = null;
  for (const raw of sourceUrls) {
    const info = bilibiliBvidAndPart(raw);
    if (!info) continue;
    if (primaryBvid === null) primaryBvid = info.bvid;
    if (info.bvid !== primaryBvid) continue;
    if (!map.has(info.part)) map.set(info.part, info.canonicalUrl);
  }
  if (currentCourseUrl && primaryBvid) {
    const current = bilibiliBvidAndPart(currentCourseUrl);
    if (current && current.bvid === primaryBvid && !map.has(current.part)) {
      map.set(current.part, current.canonicalUrl);
    }
  }
  return map;
}

/**
 * Extracts a single explicit part number from a Markdown heading (e.g.
 * `## P2 代码实现`, `### P3 QA 答疑`, `## 第二部分（P2）`). Returns `null`
 * for overview headings that cover a range or list (`## P1-P3 总览`).
 */
export function extractHeadingPartNumber(headingText: string): number | null {
  const text = headingText.trim();
  if (!text) return null;
  if (
    /(?:^|[\s/_\-(（【])P\s*\d+\s*[-–—~～/、+&]\s*(?:P\s*)?\d+(?=$|[\s/_\-)）】·•,，、])/iu.test(
      text
    )
  ) {
    return null;
  }
  const found = new Set<number>();
  const patterns = [
    /(?:^|[\s([（【\-–—:：_·•])P\s*([1-9]\d*)(?=$|[\s)\]）】\-–—:：_·•、，,。])/giu,
    /分\s*P\s*([1-9]\d*)/giu,
    /第\s*([1-9]\d*)\s*P/giu
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const num = Number(match[1]);
      if (Number.isSafeInteger(num) && num >= 1) found.add(num);
    }
  }
  if (found.size !== 1) return null;
  return [...found][0]!;
}

function parseStrictSeconds(token: string): number | null {
  const cleaned = token.trim();
  if (!/^\d+:\d{2}(?::\d{2})?$/.test(cleaned)) return null;
  const parts = cleaned.split(':').map((part) => Number(part));
  if (parts.some((value) => !Number.isFinite(value) || value < 0)) return null;
  if (parts.length === 2) {
    if ((parts[1] ?? 0) >= 60) return null;
    return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  }
  if (parts.length === 3) {
    if ((parts[1] ?? 0) >= 60 || (parts[2] ?? 0) >= 60) return null;
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }
  return null;
}

/**
 * Resolves a text time anchor (explicit `[P2 04:15]` / `P2 04:15` / `P2 t=04:15`
 * or plain `[04:15]` / `t=04:15` inside a `## P<N>` section) to exact seconds
 * and target URL. Falls back to `currentCourseUrl` for single-P notes.
 */
export function resolveCrossPartAnchor(input: {
  token: string;
  currentCourseUrl?: string;
  partUrlMap?: ReadonlyMap<number, string>;
  sectionPartNumber?: number | null;
}): { seconds: number; partNumber: number | null; courseUrl?: string } | null {
  const token = input.token.trim();
  const hasMultiPartMap = Boolean(input.partUrlMap && input.partUrlMap.size >= 2);
  const explicitMatch = /^\[?\s*[pP]\s*([1-9]\d*)\s+(?:t=)?(\d+:\d{2}(?::\d{2})?)\s*\]?$/.exec(
    token
  );
  if (explicitMatch?.[1] && explicitMatch[2]) {
    if (!hasMultiPartMap) return null;
    const partNumber = Number(explicitMatch[1]);
    const seconds = parseStrictSeconds(explicitMatch[2]);
    if (seconds === null || !Number.isSafeInteger(partNumber) || partNumber < 1) return null;
    const mapped = input.partUrlMap!.get(partNumber);
    if (!mapped) return null;
    return {
      seconds,
      partNumber,
      courseUrl: mapped
    };
  }
  const plainMatch = /^(?:\[(?:t=)?(\d+:\d{2}(?::\d{2})?)\]|t=(\d+:\d{2}(?::\d{2})?))$/i.exec(
    token
  );
  const rawTime = plainMatch?.[1] ?? plainMatch?.[2];
  if (!rawTime) return null;
  const seconds = parseStrictSeconds(rawTime);
  if (seconds === null) return null;
  const sectionPart =
    hasMultiPartMap && typeof input.sectionPartNumber === 'number' && input.sectionPartNumber >= 1
      ? input.sectionPartNumber
      : null;
  const mapped = sectionPart !== null ? input.partUrlMap!.get(sectionPart) : undefined;
  if (sectionPart !== null && !mapped) return null;
  const courseUrl = mapped ?? input.currentCourseUrl;
  return {
    seconds,
    partNumber: mapped ? sectionPart : null,
    ...(courseUrl ? { courseUrl } : {})
  };
}

export function libraryNotesForPicker(notes: ReadonlyArray<NoteSummary>): NoteSummary[] {
  return [...notes]
    .filter((note) => note.relPath.trim().toLowerCase().endsWith('.md'))
    .sort(byNewest);
}

/**
 * Human-readable character count for finished notes: strips frontmatter and
 * image destinations (inlined base64 screenshots can be tens of thousands of
 * characters and must never masquerade as note text).
 */
export function countNoteCharacters(markdown: string): number {
  const withoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\s*\n?/, '');
  const withoutImageDestinations = withoutFrontmatter
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[\[([^\]]*)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  return withoutImageDestinations.replace(/\r/g, '').trim().length;
}

/**
 * Label of the current lesson's video for the companion secondary row.
 * `source_material` already contains the finished note's course label; the
 * desk item title is the closest available label before a note exists.
 */
export function companionLessonTitle(source: {
  courseTitle?: string;
  fallbackLabel?: string;
  deskTitle?: string | null;
}): string {
  const courseTitle = (source.courseTitle ?? '').trim();
  if (courseTitle) return courseTitle;
  const fallback = (source.fallbackLabel ?? '').trim();
  if (fallback) return fallback;
  return (source.deskTitle ?? '').trim();
}

/**
 * Builds a synthetic NoteSummary for a desk-verified note that is missing from
 * the renderer's cached note list (e.g. just written, watcher not yet fired).
 */
export function deskNoteSummary(input: {
  relPath: string;
  title?: string | null;
  courseTitle?: string | null;
  lessonLabel?: string | null;
  updatedAt?: string | null;
}): NoteSummary {
  const relPath = input.relPath.replace(/\\/g, '/');
  const parts = relPath.split('/');
  const course = (input.courseTitle ?? '').trim() || parts[2] || '';
  const lesson = (input.lessonLabel ?? '').trim() || noteFileName(relPath);
  return {
    relPath,
    kind: 'other',
    subject: parts[1] ?? '',
    course,
    lesson,
    title: (input.title ?? '').trim() || noteDisplayTitle({ title: '', lesson, relPath }),
    bytes: 0,
    updatedAt: input.updatedAt ?? new Date(0).toISOString()
  };
}

export function relativeNoteTitle(
  note: Pick<NoteSummary, 'relPath'>,
  notesDirPrefix = 'notes/'
): string {
  const normalized = note.relPath.replace(/\\/g, '/');
  const withoutPrefix = normalized.startsWith(notesDirPrefix)
    ? normalized.slice(notesDirPrefix.length)
    : normalized;
  return withoutPrefix.replace(/\.md$/i, '');
}

/**
 * Conservative default candidate used only while the desk snapshot is still
 * loading (cold cache). It never marks a note verified and disappears once
 * the snapshot resolves with no matching desk credential.
 */
export function provisionalDistilledCandidate(input: {
  loading: boolean;
  match: DistilledNoteMatch;
  notes: ReadonlyArray<NoteSummary>;
  courseTitle: string;
  lessonLabel: string;
  boundOtherRelPaths?: ReadonlySet<string>;
  currentCourseUrl?: string;
}): DistilledNoteCandidate | null {
  if (!input.loading || input.match.candidates.length > 0) return null;
  const title = (input.courseTitle ?? '').trim();
  const lesson = (input.lessonLabel ?? '').trim();
  if (!title || !lesson) return null;
  const boundOther = input.boundOtherRelPaths;
  const note = [...input.notes].sort(byNewest).find((entry) => {
    if (boundOther?.has(entry.relPath)) return false;
    if (input.currentCourseUrl && hasConflictingPart(entry, input.currentCourseUrl)) return false;
    const course = entry.course.trim();
    const lessonValue = entry.lesson.trim();
    const path = entry.relPath.replace(/\\/g, '/');
    return course === title && (lessonValue === lesson || path.includes(`/${lesson}`));
  });
  if (!note) return null;
  return {
    relPath: note.relPath,
    title: noteDisplayTitle(note),
    course: note.course,
    lesson: note.lesson,
    updatedAt: note.updatedAt,
    taskId: null,
    packId: null,
    verified: false
  };
}

export function distillPendingForLesson(
  tasks: ReadonlyArray<{
    kind: string;
    status: string;
    archivedAt: string | null;
    sourceUrl: string;
    title: string;
  }>,
  currentCourseUrl: string
): { title: string; status: string } | null {
  const canonical = canonicalizeLessonUrl(currentCourseUrl);
  if (!canonical) return null;
  const pending = tasks.find(
    (task) =>
      task.kind === 'web_distill' &&
      !task.archivedAt &&
      ['queued', 'preparing', 'ready_for_agent'].includes(task.status) &&
      canonicalizeLessonUrl(task.sourceUrl) === canonical
  );
  return pending ? { title: pending.title, status: pending.status } : null;
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NoteSummary } from './notesVault';

export const COURSE_MOC_FILENAME = '_MOC.md';

const MAX_SEGMENT_BYTES = 120;
const collator = new Intl.Collator('zh-CN', { numeric: true });

export interface CourseMocBacklink {
  fromRelPath: string;
  fromTitle: string;
}

export type CourseMocBacklinkIndex = Record<string, CourseMocBacklink[]>;

export interface BacklinkNoteInput {
  relPath: string;
  title: string;
  body: string;
}

export interface CourseMocIssue {
  id: string;
  title?: string;
  summary: string;
  severity?: string;
  lesson?: string;
}

export interface CourseMocInput {
  subject: string;
  course: string;
  notes: NoteSummary[];
  openIssues?: CourseMocIssue[];
  backlinks?: CourseMocBacklinkIndex;
  generatedAt?: string;
}

export interface CourseMocWriteResult {
  ok: boolean;
  relPath: string;
  absPath: string;
  bytes: number;
  hash: string;
  error?: string;
}

type FenceMarker = { char: string; length: number };

function compareText(a: string, b: string): number {
  return collator.compare(a, b);
}

function compareBacklinks(a: CourseMocBacklink, b: CourseMocBacklink): number {
  return compareText(a.fromRelPath, b.fromRelPath) || compareText(a.fromTitle, b.fromTitle);
}

function normalizeRelPath(relPath: string): string {
  return String(relPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function stemOf(relPath: string): string {
  const normalized = normalizeRelPath(relPath);
  const base = normalized.split('/').pop() ?? '';
  return base.replace(/\.md$/i, '');
}

function collapseInline(value: string): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLookupKey(value: string): string {
  return collapseInline(String(value ?? '').normalize('NFC'))
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.md$/i, '')
    .toLowerCase();
}

/**
 * Replaces inline code spans (`...`, ``...``, ...) with spaces so wikilinks
 * inside code are never picked up. Unmatched backtick runs stay literal.
 */
function stripInlineCode(line: string): string {
  let output = '';
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      output += line[index];
      index += 1;
      continue;
    }
    let run = 1;
    while (line[index + run] === '`') run += 1;
    let cursor = index + run;
    let closeAt = -1;
    while (cursor < line.length) {
      if (line[cursor] !== '`') {
        cursor += 1;
        continue;
      }
      let closeRun = 1;
      while (line[cursor + closeRun] === '`') closeRun += 1;
      if (closeRun === run) {
        closeAt = cursor;
        break;
      }
      cursor += closeRun;
    }
    if (closeAt === -1) {
      output += line.slice(index, index + run);
      index += run;
      continue;
    }
    output += ' '.repeat(closeAt + run - index);
    index = closeAt + run;
  }
  return output;
}

function normalizeWikiTarget(raw: string): string {
  const targetPart =
    String(raw ?? '')
      .replace(/\\\|/g, '|')
      .split('|')[0] ?? '';
  let target = targetPart;
  const headingIndex = target.indexOf('#');
  if (headingIndex >= 0) target = target.slice(0, headingIndex);
  target = target
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.md$/i, '');
  return target.normalize('NFC').trim();
}

/**
 * Extracts Obsidian wikilink targets (`[[Target]]`, `[[Target|Alias]]`,
 * `[[Target#Heading|Alias]]`), normalized and deduplicated in source order.
 * Fenced code blocks and inline code spans are ignored.
 */
export function extractWikilinks(markdown: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const lines = String(markdown ?? '').split(/\r?\n/);
  let fence: FenceMarker | null = null;
  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      const marker = close?.[1];
      if (marker && marker[0] === fence.char && marker.length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = open?.[1];
    if (marker) {
      const info = open?.[2] ?? '';
      if (!(marker[0] === '`' && info.includes('`'))) {
        fence = { char: marker[0] ?? '`', length: marker.length };
        continue;
      }
    }
    const visible = stripInlineCode(line);
    const pattern = /\[\[([^[\]]+)\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(visible)) !== null) {
      const target = normalizeWikiTarget(match[1] ?? '');
      if (!target || seen.has(target)) continue;
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

function lookupAliasesForNote(relPath: string, title: string): string[] {
  const normalizedPath = normalizeRelPath(relPath);
  const withoutExt = normalizedPath.replace(/\.md$/i, '');
  const afterNotes = withoutExt.startsWith('notes/') ? withoutExt.slice('notes/'.length) : '';
  const aliases = [
    normalizedPath,
    withoutExt,
    afterNotes,
    stemOf(normalizedPath),
    collapseInline(title)
  ];
  return aliases.filter((alias) => alias.length > 0);
}

function displayTitleFor(relPath: string, title: string): string {
  return collapseInline(title) || stemOf(relPath);
}

/**
 * Builds a backlink index keyed by target note stem/title/relPath, mapping to
 * the notes that reference them. Referencing notes are deduplicated and
 * sorted deterministically; self-links are ignored.
 */
export function buildBacklinkIndex(notes: BacklinkNoteInput[]): CourseMocBacklinkIndex {
  interface IndexedNote {
    relPath: string;
    title: string;
    body: string;
    aliases: string[];
  }
  const uniqueNotes: IndexedNote[] = [];
  const seenPaths = new Set<string>();
  const prepared = (notes ?? [])
    .filter((note) => Boolean(note) && typeof note.relPath === 'string')
    .map((note) => {
      const relPath = normalizeRelPath(note.relPath);
      return {
        relPath,
        title: displayTitleFor(relPath, note.title),
        body: typeof note.body === 'string' ? note.body : ''
      };
    })
    .filter((note) => note.relPath.length > 0)
    .sort(
      (a, b) =>
        compareText(a.relPath, b.relPath) ||
        compareText(a.title, b.title) ||
        compareText(a.body, b.body)
    );
  for (const note of prepared) {
    if (seenPaths.has(note.relPath)) continue;
    seenPaths.add(note.relPath);
    uniqueNotes.push({
      relPath: note.relPath,
      title: note.title,
      body: note.body,
      aliases: lookupAliasesForNote(note.relPath, note.title)
    });
  }

  const targetsByAlias = new Map<string, Set<string>>();
  for (const note of uniqueNotes) {
    for (const alias of note.aliases) {
      const key = normalizeLookupKey(alias);
      if (!key) continue;
      let targetPaths = targetsByAlias.get(key);
      if (!targetPaths) {
        targetPaths = new Set();
        targetsByAlias.set(key, targetPaths);
      }
      targetPaths.add(note.relPath);
    }
  }

  const backlinksByPath = new Map<string, Map<string, CourseMocBacklink>>();
  for (const note of uniqueNotes) {
    for (const target of extractWikilinks(note.body)) {
      const targetPaths = targetsByAlias.get(normalizeLookupKey(target));
      if (!targetPaths) continue;
      for (const targetPath of targetPaths) {
        if (targetPath === note.relPath) continue;
        let sources = backlinksByPath.get(targetPath);
        if (!sources) {
          sources = new Map();
          backlinksByPath.set(targetPath, sources);
        }
        if (!sources.has(note.relPath)) {
          sources.set(note.relPath, { fromRelPath: note.relPath, fromTitle: note.title });
        }
      }
    }
  }

  const outputTargets = new Map<string, Set<string>>();
  const addOutputKey = (key: string, relPath: string): void => {
    if (!key) return;
    let targetPaths = outputTargets.get(key);
    if (!targetPaths) {
      targetPaths = new Set();
      outputTargets.set(key, targetPaths);
    }
    targetPaths.add(relPath);
  };
  for (const note of uniqueNotes) {
    const withoutExt = note.relPath.replace(/\.md$/i, '');
    const afterNotes = withoutExt.startsWith('notes/') ? withoutExt.slice('notes/'.length) : '';
    addOutputKey(note.relPath, note.relPath);
    addOutputKey(withoutExt, note.relPath);
    addOutputKey(afterNotes, note.relPath);
    addOutputKey(stemOf(note.relPath), note.relPath);
    addOutputKey(note.title, note.relPath);
    for (const target of extractWikilinks(note.body)) {
      const matched = targetsByAlias.get(normalizeLookupKey(target));
      if (!matched) continue;
      for (const targetPath of matched) {
        if (targetPath === note.relPath) continue;
        addOutputKey(target, targetPath);
      }
    }
  }

  const index: CourseMocBacklinkIndex = {};
  const outputKeys = [...outputTargets.keys()].sort(compareText);
  for (const key of outputKeys) {
    const targetPaths = outputTargets.get(key);
    if (!targetPaths) continue;
    const merged = new Map<string, CourseMocBacklink>();
    for (const targetPath of targetPaths) {
      const sources = backlinksByPath.get(targetPath);
      if (!sources) continue;
      for (const [fromRelPath, backlink] of sources) {
        if (!merged.has(fromRelPath)) merged.set(fromRelPath, backlink);
      }
    }
    index[key] = [...merged.values()].sort(compareBacklinks);
  }
  return index;
}

function sanitizeWikiTarget(target: string): string {
  return String(target ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\|/g, '/')
    .trim();
}

function sanitizeWikiAlias(alias: string): string {
  return String(alias ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\[\[|\]\]/g, '')
    .replace(/[[\]|]/g, '/')
    .replace(/\/{2,}/g, '/')
    .trim();
}

function aliasFor(target: string, title: string): string {
  const alias = sanitizeWikiAlias(title);
  return alias && alias !== target ? alias : '';
}

function wikilinkForNote(note: NoteSummary, inTable = false): string {
  const target = sanitizeWikiTarget(stemOf(note.relPath));
  if (!target) return collapseInline(note.title) || note.relPath;
  const alias = aliasFor(target, note.title);
  if (!alias) return `[[${target}]]`;
  return `[[${target}${inTable ? '\\|' : '|'}${alias}]]`;
}

function wikilinkForBacklink(backlink: CourseMocBacklink): string {
  const target = sanitizeWikiTarget(stemOf(backlink.fromRelPath));
  if (!target) return collapseInline(backlink.fromTitle) || backlink.fromRelPath;
  const alias = aliasFor(target, backlink.fromTitle);
  return alias ? `[[${target}|${alias}]]` : `[[${target}]]`;
}

function tableCellText(value: string): string {
  return collapseInline(value).replace(/\|/g, '\\|');
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatMocDate(generatedAt?: string): string {
  const raw = typeof generatedAt === 'string' ? generatedAt.trim() : '';
  const dateOnly = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  if (dateOnly?.[1]) return dateOnly[1];
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return localDateString(parsed);
  }
  return localDateString(new Date());
}

function dedupeCourseNotes(notes: NoteSummary[]): NoteSummary[] {
  const seen = new Set<string>();
  const output: NoteSummary[] = [];
  for (const note of notes ?? []) {
    if (!note || typeof note.relPath !== 'string') continue;
    const relPath = normalizeRelPath(note.relPath);
    if (!relPath || seen.has(relPath)) continue;
    if (path.posix.basename(relPath) === COURSE_MOC_FILENAME) continue;
    seen.add(relPath);
    output.push({ ...note, relPath });
  }
  output.sort((a, b) => compareText(a.relPath, b.relPath));
  return output;
}

function lessonNameFor(note: NoteSummary): string {
  const lesson = collapseInline(note.lesson);
  if (lesson) return lesson;
  const title = collapseInline(note.title);
  if (title) return title;
  return stemOf(note.relPath) || '未命名讲次';
}

interface LessonGroup {
  lesson: string;
  preview: NoteSummary[];
  review: NoteSummary[];
  other: NoteSummary[];
}

interface ConceptEntry {
  key: string;
  display: string;
  link: string;
  targetRelPath?: string;
  targetLesson?: string;
  sources: CourseMocBacklink[];
}

function normalizeLessonKey(lesson: string): string {
  return collapseInline(lesson).toLowerCase();
}

function buildConceptEntries(
  notes: NoteSummary[],
  backlinks: CourseMocBacklinkIndex | undefined
): ConceptEntry[] {
  const notesByRelPath = new Map<string, NoteSummary>();
  const notesByLookup = new Map<string, NoteSummary>();
  for (const note of notes) {
    notesByRelPath.set(note.relPath, note);
    for (const alias of lookupAliasesForNote(note.relPath, note.title)) {
      const key = normalizeLookupKey(alias);
      if (key && !notesByLookup.has(key)) notesByLookup.set(key, note);
    }
  }

  const byGroup = new Map<string, ConceptEntry>();
  for (const [rawKey, rawSources] of Object.entries(backlinks ?? {})) {
    const key = collapseInline(rawKey);
    const normalized = normalizeLookupKey(key);
    if (!key || !normalized) continue;
    const note = notesByLookup.get(normalized);
    const groupKey = note ? `note:${note.relPath}` : `concept:${normalized}`;
    let entry = byGroup.get(groupKey);
    if (!entry) {
      const display = note ? displayTitleFor(note.relPath, note.title) : key;
      entry = {
        key: groupKey,
        display,
        link: note ? wikilinkForNote(note) : `[[${sanitizeWikiTarget(key)}]]`,
        targetRelPath: note?.relPath,
        targetLesson: note ? lessonNameFor(note) : undefined,
        sources: []
      };
      byGroup.set(groupKey, entry);
    }
    const sources = Array.isArray(rawSources) ? rawSources : [];
    for (const source of sources) {
      if (!source || typeof source.fromRelPath !== 'string') continue;
      const fromRelPath = normalizeRelPath(source.fromRelPath);
      if (!fromRelPath) continue;
      if (entry.targetRelPath && fromRelPath === entry.targetRelPath) continue;
      if (entry.sources.some((existing) => existing.fromRelPath === fromRelPath)) continue;
      const sourceNote = notesByRelPath.get(fromRelPath);
      const fromTitle =
        collapseInline(source.fromTitle) ||
        (sourceNote ? displayTitleFor(sourceNote.relPath, sourceNote.title) : '') ||
        stemOf(fromRelPath);
      entry.sources.push({ fromRelPath, fromTitle });
    }
  }

  return [...byGroup.values()]
    .filter((entry) => entry.sources.length > 0)
    .filter((entry) => {
      if (!entry.targetRelPath) return true;
      const targetLesson = normalizeLessonKey(entry.targetLesson ?? '');
      if (!targetLesson) return true;
      return entry.sources.some((source) => {
        const sourceNote = notesByRelPath.get(source.fromRelPath);
        if (!sourceNote) return true;
        return normalizeLessonKey(lessonNameFor(sourceNote)) !== targetLesson;
      });
    })
    .sort((a, b) => compareText(a.display, b.display) || compareText(a.key, b.key));
}

/**
 * Renders an Obsidian-native course MOC: YAML frontmatter, lecture index table
 * grouping note links by lesson, cross-lecture concept links, and the
 * 「待证与未决问题」 section preserving open issue IDs.
 */
export function buildCourseMocMarkdown(input: CourseMocInput): string {
  const subject = collapseInline(input.subject);
  const course = collapseInline(input.course);
  const updatedAt = formatMocDate(input.generatedAt);
  const notes = dedupeCourseNotes(input.notes ?? []);

  const groups = new Map<string, LessonGroup>();
  for (const note of notes) {
    const lesson = lessonNameFor(note);
    let group = groups.get(lesson);
    if (!group) {
      group = { lesson, preview: [], review: [], other: [] };
      groups.set(lesson, group);
    }
    if (note.kind === 'preview') group.preview.push(note);
    else if (note.kind === 'review') group.review.push(note);
    else group.other.push(note);
  }
  const sortedGroups = [...groups.values()].sort((a, b) => compareText(a.lesson, b.lesson));
  const columns: Array<{ kind: NoteSummary['kind']; label: string }> = [
    { kind: 'other', label: '笔记' },
    { kind: 'preview', label: '预习' },
    { kind: 'review', label: '复习' }
  ];
  const visibleColumns = sortedGroups.length
    ? columns.filter(({ kind }) => sortedGroups.some((group) => group[kind].length > 0))
    : columns.slice(0, 1);
  const rule = `| ${Array.from({ length: visibleColumns.length + 1 }, () => '---').join(' | ')} |`;

  const lines: string[] = [
    '---',
    'type: course_moc',
    `subject: ${yamlString(subject)}`,
    `course: ${yamlString(course)}`,
    'generated_by: studydesk',
    `updated_at: ${updatedAt}`,
    '---',
    '',
    `# ${course || '课程'} · 课程地图`,
    '',
    `> 学科：${subject || '未分类'} · 课程：${course || '未命名课程'} · 共 ${notes.length} 篇笔记`,
    '> 本页由 StudyDesk 汇总，可在 Obsidian 中直接点击讲次与概念链接。',
    '',
    '## 讲次索引',
    '',
    `| ${['讲次', ...visibleColumns.map(({ label }) => label)].join(' | ')} |`,
    rule
  ];
  for (const group of sortedGroups) {
    const links = visibleColumns.map(
      ({ kind }) => group[kind].map((note) => wikilinkForNote(note, true)).join('、') || '—'
    );
    lines.push(`| ${[tableCellText(group.lesson), ...links].join(' | ')} |`);
  }
  if (sortedGroups.length === 0) lines.push('| — | — |');

  lines.push('', '## 跨讲概念链接', '');
  const conceptEntries = buildConceptEntries(notes, input.backlinks);
  if (conceptEntries.length === 0) {
    lines.push('目前还没有跨讲概念链接。');
  } else {
    for (const entry of conceptEntries) {
      const sources = [...entry.sources].sort(compareBacklinks).map(wikilinkForBacklink).join('、');
      lines.push(`- ${entry.link}：被 ${sources} 引用`);
    }
  }

  lines.push('', '## 待证与未决问题', '');
  const seenIssueIds = new Set<string>();
  const issueLines: string[] = [];
  for (const issue of input.openIssues ?? []) {
    if (!issue) continue;
    const id = collapseInline(issue.id) || '未编号';
    if (seenIssueIds.has(id)) continue;
    seenIssueIds.add(id);
    const title = collapseInline(issue.title ?? '');
    const summary = collapseInline(issue.summary ?? '');
    const severity = collapseInline(issue.severity ?? '');
    const lesson = collapseInline(issue.lesson ?? '');
    let line = `- [ ] **${id}**`;
    if (title) line += ` · ${title}`;
    if (summary) line += `：${summary}`;
    const meta: string[] = [];
    if (severity) meta.push(`严重程度：${severity}`);
    if (lesson) meta.push(`关联讲次：${lesson}`);
    if (meta.length > 0) line += `（${meta.join(' · ')}）`;
    issueLines.push(line);
  }
  if (issueLines.length === 0) issueLines.push('目前没有待证与未决问题。');
  lines.push(...issueLines, '');
  return lines.join('\n');
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let output = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return output;
}

function safeMocSegment(raw: unknown, label: string): string {
  const original = typeof raw === 'string' ? raw : '';
  if (!original.trim()) throw new Error(`${label} 不能为空`);
  if (original.includes('\0') || original.includes('/') || original.includes('\\')) {
    throw new Error(`${label} 不能包含路径分隔符`);
  }
  const trimmed = original.trim();
  if (trimmed === '.' || trimmed === '..') throw new Error(`${label} 不能是 . 或 ..`);
  const cleaned = original
    .split('')
    .filter((char) => char >= ' ')
    .join('')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new Error(`${label} 不合法`);
  if (Buffer.byteLength(cleaned, 'utf8') <= MAX_SEGMENT_BYTES) return cleaned;
  const hash = crypto.createHash('sha256').update(original).digest('hex').slice(0, 8);
  const budget = Math.max(1, MAX_SEGMENT_BYTES - hash.length - 1);
  const base = truncateUtf8(cleaned, budget).trim() || 'x';
  return `${base}-${hash}`;
}

function isInsideRealRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

function ensureVaultRealRoot(vaultRoot: string): string {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) throw new Error('vaultRoot 不能为空');
  const resolvedRoot = path.resolve(vaultRoot);
  try {
    fs.lstatSync(resolvedRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    fs.mkdirSync(resolvedRoot, { recursive: true });
  }
  return fs.realpathSync(resolvedRoot);
}

function assertInsideRealRoot(realRoot: string, absPath: string): void {
  const resolvedPath = path.resolve(absPath);
  if (!isInsideRealRoot(realRoot, resolvedPath)) {
    throw new Error(`拒绝写入 Vault 之外的路径：${absPath}`);
  }
}

/**
 * Walks the target path from the real Vault root and rejects any existing
 * symlink component (including the target file itself). Existing ancestors
 * must stay inside the real Vault root; missing trailing components are safe
 * to create.
 */
function assertSafeWritePath(realRoot: string, segments: string[]): void {
  let cursor = realRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\')
    ) {
      throw new Error(`拒绝写入 Vault 之外的路径：${segments.join('/')}`);
    }
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝通过 Vault 内符号链接写入：${cursor}`);
    }
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !stat.isDirectory()) {
      throw new Error(`Vault 目标祖先不是目录：${cursor}`);
    }
    if (isLeaf && !stat.isFile()) {
      throw new Error(`Vault 目标不是普通文件：${cursor}`);
    }
    const realCursor = fs.realpathSync(cursor);
    if (!isInsideRealRoot(realRoot, realCursor)) {
      throw new Error(`拒绝写入 Vault 之外的路径：${cursor}`);
    }
  }
}

function ensureSafeDirectory(realRoot: string, dirAbs: string): void {
  const resolvedDir = path.resolve(dirAbs);
  if (!isInsideRealRoot(realRoot, resolvedDir)) {
    throw new Error(`拒绝写入 Vault 之外的路径：${dirAbs}`);
  }
  const relative = path.relative(realRoot, resolvedDir);
  const segments = relative.split(path.sep).filter(Boolean);
  let cursor = realRoot;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`拒绝写入 Vault 之外的路径：${dirAbs}`);
    }
    cursor = path.join(cursor, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`拒绝通过 Vault 内符号链接写入：${cursor}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Vault 目标祖先不是目录：${cursor}`);
      }
    } else {
      try {
        fs.mkdirSync(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const created = fs.lstatSync(cursor);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`拒绝通过 Vault 内符号链接写入：${cursor}`);
      }
    }
    const realCursor = fs.realpathSync(cursor);
    if (!isInsideRealRoot(realRoot, realCursor)) {
      throw new Error(`拒绝写入 Vault 之外的路径：${cursor}`);
    }
  }
}

function atomicWriteFile(realRoot: string, absPath: string, data: Buffer): void {
  const dir = path.dirname(absPath);
  assertInsideRealRoot(realRoot, absPath);
  ensureSafeDirectory(realRoot, dir);
  const relSegments = path.relative(realRoot, absPath).split(path.sep).filter(Boolean);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const temp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      assertSafeWritePath(realRoot, relSegments);
      fs.renameSync(temp, absPath);
      const finalReal = fs.realpathSync(absPath);
      if (!isInsideRealRoot(realRoot, finalReal)) {
        throw new Error(`拒绝写入 Vault 之外的路径：${absPath}`);
      }
      return;
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // best effort cleanup
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
      throw error;
    }
  }
  throw new Error(`无法创建临时文件：${absPath}`);
}

/**
 * Preflight for callers that own the notesApi write entry: verify the exact
 * `_MOC.md` target through the real Vault root before reading or writing.
 */
export function assertSafeCourseMocTarget(
  vaultRoot: string,
  subject: string,
  course: string
): void {
  const subjectSegment = safeMocSegment(subject, '学科');
  const courseSegment = safeMocSegment(course, '课程');
  const realRoot = ensureVaultRealRoot(vaultRoot);
  const relSegments = ['notes', subjectSegment, courseSegment, COURSE_MOC_FILENAME];
  const absPath = path.resolve(realRoot, ...relSegments);
  assertInsideRealRoot(realRoot, absPath);
  assertSafeWritePath(realRoot, relSegments);
}

/**
 * Writes the course MOC to `notes/<safeSubject>/<safeCourse>/_MOC.md` using an
 * atomic temp-file + rename. Path traversal outside `vaultRoot` is refused;
 * individual lecture notes are never touched.
 */
export function writeCourseMoc(vaultRoot: string, input: CourseMocInput): CourseMocWriteResult {
  try {
    if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) throw new Error('vaultRoot 不能为空');
    const subjectSegment = safeMocSegment(input?.subject, '学科');
    const courseSegment = safeMocSegment(input?.course, '课程');
    const lexicalRoot = path.resolve(vaultRoot);
    const vaultRealRoot = ensureVaultRealRoot(vaultRoot);
    const relPath = path.posix.join('notes', subjectSegment, courseSegment, COURSE_MOC_FILENAME);
    const relSegments = relPath.split('/');
    const absPath = path.resolve(lexicalRoot, ...relSegments);
    const realAbsPath = path.resolve(vaultRealRoot, ...relSegments);
    assertInsideRealRoot(vaultRealRoot, realAbsPath);
    assertSafeWritePath(vaultRealRoot, relSegments);
    const buffer = Buffer.from(buildCourseMocMarkdown(input), 'utf8');
    atomicWriteFile(vaultRealRoot, realAbsPath, buffer);
    return {
      ok: true,
      relPath,
      absPath,
      bytes: buffer.length,
      hash: crypto.createHash('sha256').update(buffer).digest('hex')
    };
  } catch (error) {
    return {
      ok: false,
      relPath: '',
      absPath: '',
      bytes: 0,
      hash: '',
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

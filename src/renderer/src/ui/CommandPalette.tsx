import '../styles/overlays-polish.css';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent as ReactCompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from 'react';
import type { NoteSummary } from '../../../entities/notes/notesVault';
import { formatAnchor } from '../../../entities/card/time';
import type { AppState, KbSearchResult, LessonNoteRecord } from '../../../shared/ipc';
import type { KbSearchHit } from '../../../shared/kb';
import {
  CORE_MODULES,
  isModuleVisible,
  type ModuleId,
  type OptionalModuleId
} from '../../../shared/modules';
import type { PluginHealth } from '../../../shared/plugin';
import { desktopShortcutLabels, type DesktopShortcutLabels } from '../../../shared/shortcutLabels';
import { formatLessonLabel } from '../../../shared/url';
import { parseStandaloneModule } from '../modules/parseStandaloneModule';
import {
  loadRecentNotes,
  pruneMissingRecentNotes,
  type RecentNote,
  type RecentNotesStorage
} from '../modules/vault/vaultRecentNotes';
import { getTopModalCount, isTopModal, useTopModal } from './topModalStack';
import {
  BookVaultIcon,
  DistillQueueIcon,
  DocumentIcon,
  NotesIcon,
  SearchIcon,
  SettingsIcon,
  SplitPaneIcon
} from './Icons';

export const COMMAND_PALETTE_MODAL_ID = 'command-palette';

export interface CommandPaletteProps {
  open: boolean;
  state: AppState | null;
  splitOrientation: 'horizontal' | 'vertical';
  onClose: () => void;
  onSelectModule: (id: ModuleId) => void;
  onOpenVaultNote: (relPath: string) => void;
  onOpenPdfDoc?: (docId: string, page?: number | null) => void;
  onOpenCourse: (url: string, seekSeconds?: number | null) => Promise<boolean>;
  onSearchKb: (query: string, limit?: number) => Promise<KbSearchResult>;
  onListLessonNotes: () => Promise<LessonNoteRecord[]>;
  onToggleSplitOrientation: () => void;
  onToggleSidebar: () => void;
  onOpenShortcutHelp?: () => void;
  onRevealPath: (targetPath: string) => void;
}

export type PaletteMode = 'empty' | 'command' | 'search';
export type PaletteGroup = '知识库命中' | '最近笔记' | '笔记库' | '伴看笔记' | '快捷操作';
export type PaletteEntryKind = 'kb' | 'vault' | 'recent' | 'lesson' | 'action';

export interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle: string;
  matchedTerms?: string[];
  badge?: string;
  kind: PaletteEntryKind;
  dangerous?: boolean;
  run: () => void;
}

export interface ParsedPaletteQuery {
  mode: PaletteMode;
  term: string;
}

export interface PaletteSelectable {
  id: string;
  dangerous?: boolean;
}

export interface PaletteCallbacks {
  onClose: () => void;
  onSelectModule: (id: ModuleId) => void;
  onOpenVaultNote: (relPath: string) => void;
  onOpenPdfDoc?: (docId: string, page?: number | null) => void;
  onOpenCourse: (url: string, seekSeconds?: number | null) => Promise<boolean>;
  onToggleSplitOrientation: () => void;
  onToggleSidebar: () => void;
  onOpenShortcutHelp?: () => void;
  onRevealPath: (targetPath: string) => void;
}

export interface BuildPaletteEntriesInput {
  query: string;
  notes: readonly NoteSummary[];
  lessonNotes: readonly LessonNoteRecord[];
  kbHits: readonly KbSearchHit[];
  recentNotes: readonly RecentNote[];
  vaultPath: string;
  hiddenModules: readonly OptionalModuleId[];
  plugins: readonly PluginHealth[];
  standaloneModule: ModuleId | null;
  splitOrientation: 'horizontal' | 'vertical';
  shortcuts: DesktopShortcutLabels;
  activeModule?: ModuleId | null;
  callbacks: PaletteCallbacks;
}

export interface PaletteKbSearchHandlers {
  onHits: (hits: KbSearchHit[], mode: 'embedding' | 'keyword' | null) => void;
  onSearching: (searching: boolean) => void;
}

export interface SchedulePaletteKbSearchInput {
  rawQuery: string;
  composing: boolean;
  seqRef: { current: number };
  onSearchKb: (query: string, limit?: number) => Promise<KbSearchResult>;
  handlers: PaletteKbSearchHandlers;
  debounceMs?: number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export type PaletteKeyIntent = 'ignore' | 'close' | 'next' | 'prev' | 'run';

const EMPTY_NOTES: readonly NoteSummary[] = [];
const EMPTY_HIDDEN_MODULES: readonly OptionalModuleId[] = [];
const EMPTY_PLUGINS: readonly PluginHealth[] = [];
const STANDALONE_MODULES = new Set<ModuleId>([
  'video',
  'notes',
  'tasks',
  'vault',
  'pdf',
  'practice'
]);
const DEFAULT_ACTION_ORDER = [
  'act:tasks',
  'act:pdf',
  'act:settings',
  'act:shortcuts',
  'act:split',
  'act:sidebar',
  'act:reveal-vault'
] as const;
const WORKBENCH_ACTION_ORDER = [
  'act:split',
  'act:sidebar',
  'act:tasks',
  'act:pdf',
  'act:settings',
  'act:shortcuts',
  'act:reveal-vault'
] as const;
const PAGE_ACTION_ORDER: Partial<Record<ModuleId, readonly string[]>> = {
  home: DEFAULT_ACTION_ORDER,
  workbench: WORKBENCH_ACTION_ORDER,
  video: WORKBENCH_ACTION_ORDER,
  notes: WORKBENCH_ACTION_ORDER,
  tasks: [
    'act:tasks',
    'act:shortcuts',
    'act:split',
    'act:sidebar',
    'act:pdf',
    'act:settings',
    'act:reveal-vault'
  ],
  vault: [
    'act:reveal-vault',
    'act:pdf',
    'act:tasks',
    'act:settings',
    'act:shortcuts',
    'act:split',
    'act:sidebar'
  ],
  pdf: [
    'act:pdf',
    'act:tasks',
    'act:settings',
    'act:shortcuts',
    'act:split',
    'act:sidebar',
    'act:reveal-vault'
  ],
  practice: DEFAULT_ACTION_ORDER,
  settings: [
    'act:settings',
    'act:tasks',
    'act:pdf',
    'act:shortcuts',
    'act:split',
    'act:sidebar',
    'act:reveal-vault'
  ],
  agent: DEFAULT_ACTION_ORDER
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderHighlightedText(text: string, terms?: string[]): ReactElement | string {
  const unique = Array.from(
    new Set((terms ?? []).map((t) => t.trim()).filter((t) => t.length >= 1))
  )
    .sort((a, b) => b.length - a.length)
    .slice(0, 8);
  if (unique.length === 0) return text;
  const pattern = new RegExp(`(${unique.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern);
  if (parts.length <= 1) return text;
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark key={idx} className="kb-match-mark">
            {part}
          </mark>
        ) : (
          <span key={idx}>{part}</span>
        )
      )}
    </>
  );
}

function cleanSnippet(raw: string): string {
  return raw
    .replace(/^---[\s\S]*?---\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

const KB_KIND_LABEL: Record<string, string> = {
  vault_note: '成品',
  lesson_note: '伴看',
  transcript: '转写',
  pdf_excerpt: '文档'
};

export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trim();
  if (!trimmed) return { mode: 'empty', term: '' };
  if (trimmed.startsWith('>')) {
    return { mode: 'command', term: trimmed.slice(1).trim().toLowerCase() };
  }
  return { mode: 'search', term: trimmed.toLowerCase() };
}

export function isPaletteImeEvent(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || event.keyCode === 229;
}

export function resolvePaletteKeyIntent(
  event: { key: string; isComposing?: boolean; keyCode?: number },
  composing = false
): PaletteKeyIntent {
  if (composing || isPaletteImeEvent(event)) return 'ignore';
  if (event.key === 'Escape') return 'close';
  if (event.key === 'ArrowDown') return 'next';
  if (event.key === 'ArrowUp') return 'prev';
  if (event.key === 'Enter') return 'run';
  return 'ignore';
}

export function shouldSearchPalette(parsed: ParsedPaletteQuery, composing: boolean): boolean {
  return parsed.mode === 'search' && !composing;
}

export function kbHitDedupeKey(
  hit: Pick<
    KbSearchHit,
    'id' | 'kind' | 'sourcePath' | 'lessonKey' | 'courseUrl' | 'docId' | 'page' | 'anchorSeconds'
  >
): string {
  const source =
    hit.kind === 'pdf_excerpt'
      ? `pdf:${hit.docId || hit.sourcePath || hit.id}`
      : hit.kind === 'vault_note'
        ? `vault:${hit.sourcePath || hit.id}`
        : hit.kind === 'lesson_note'
          ? `lesson:${hit.lessonKey || hit.sourcePath || hit.id}`
          : `transcript:${hit.sourcePath || hit.lessonKey || hit.courseUrl || hit.id}`;
  const anchor =
    hit.kind === 'pdf_excerpt'
      ? `page:${typeof hit.page === 'number' && Number.isFinite(hit.page) ? hit.page : 'none'}`
      : typeof hit.anchorSeconds === 'number' && Number.isFinite(hit.anchorSeconds)
        ? `time:${hit.anchorSeconds}`
        : 'none';
  return `${source}|${anchor}`;
}

export function dedupeKbHits(hits: readonly KbSearchHit[]): KbSearchHit[] {
  const seen = new Set<string>();
  const out: KbSearchHit[] = [];
  for (const hit of hits) {
    const key = kbHitDedupeKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

export function pickDefaultPaletteIndex(entries: readonly PaletteSelectable[]): number {
  return entries.findIndex((entry) => entry.dangerous !== true);
}

export function resolvePaletteActiveIndex(
  entries: readonly PaletteSelectable[],
  activeId: string | null
): number {
  if (entries.length === 0) return -1;
  if (activeId !== null) {
    const index = entries.findIndex((entry) => entry.id === activeId);
    if (index >= 0) return index;
  }
  return pickDefaultPaletteIndex(entries);
}

export function movePaletteSelection(
  entries: readonly PaletteSelectable[],
  activeId: string | null,
  delta: number
): string | null {
  const count = entries.length;
  if (count === 0) return null;
  const current = resolvePaletteActiveIndex(entries, activeId);
  const base = current < 0 ? 0 : current;
  const next = (((base + delta) % count) + count) % count;
  return entries[next]?.id ?? null;
}

export function selectionAfterQueryChange(
  previousQuery: string,
  nextQuery: string,
  selectedId: string | null
): string | null {
  return nextQuery === previousQuery ? selectedId : null;
}

export function getPaletteStorage(): RecentNotesStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function selectRecentNotesForPalette(
  stored: readonly RecentNote[],
  existingRelPaths: readonly string[] | null,
  limit = 3
): RecentNote[] {
  const valid =
    existingRelPaths === null
      ? [...stored]
      : pruneMissingRecentNotes([...stored], existingRelPaths);
  return valid.slice(0, limit);
}

export function readStoredRecentNotes(vaultPath: string): RecentNote[] {
  if (!vaultPath) return [];
  const storage = getPaletteStorage();
  if (!storage) return [];
  return loadRecentNotes(storage, vaultPath);
}

export function isPaletteModuleReachable(standalone: ModuleId | null, target: ModuleId): boolean {
  if (standalone === null) return true;
  if (standalone === 'vault') return STANDALONE_MODULES.has(target);
  return false;
}

export function canPaletteOpenVaultNote(standalone: ModuleId | null): boolean {
  return standalone === null || standalone === 'vault';
}

export function canPaletteOpenCourse(standalone: ModuleId | null): boolean {
  return standalone === null || standalone === 'video';
}

export function canPaletteOpenPdfExcerpt(standalone: ModuleId | null): boolean {
  return standalone === null;
}

export function orderPaletteActionsForPage<T extends { id: string }>(
  candidates: readonly T[],
  activeModule: ModuleId | null | undefined
): T[] {
  const order = (activeModule && PAGE_ACTION_ORDER[activeModule]) || DEFAULT_ACTION_ORDER;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...candidates].sort(
    (left, right) => (rank.get(left.id) ?? order.length) - (rank.get(right.id) ?? order.length)
  );
}

export function readActiveModuleFromDocument(doc: Document | null | undefined): ModuleId | null {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const active = doc.querySelector('[data-testid^="nav-"][aria-current="page"]');
  if (!active || typeof active.getAttribute !== 'function') return null;
  const testId = active.getAttribute('data-testid') ?? '';
  if (!testId.startsWith('nav-')) return null;
  const id = testId.slice(4) as ModuleId;
  return CORE_MODULES.some((module) => module.id === id) ? id : null;
}

export function schedulePaletteKbSearch(input: SchedulePaletteKbSearchInput): () => void {
  const parsed = parsePaletteQuery(input.rawQuery);
  const schedule = input.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancel =
    input.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  if (!shouldSearchPalette(parsed, input.composing)) {
    input.seqRef.current += 1;
    input.handlers.onHits([], null);
    input.handlers.onSearching(false);
    return () => undefined;
  }

  const seq = ++input.seqRef.current;
  input.handlers.onSearching(true);
  const timer = schedule(() => {
    let request: Promise<KbSearchResult>;
    try {
      request = input.onSearchKb(input.rawQuery.trim(), 8);
    } catch {
      if (seq === input.seqRef.current) {
        input.handlers.onHits([], null);
        input.handlers.onSearching(false);
      }
      return;
    }
    void request
      .then((res) => {
        if (seq !== input.seqRef.current) return;
        input.handlers.onHits(res.ok ? res.hits : [], res.mode);
      })
      .catch(() => {
        if (seq !== input.seqRef.current) return;
        input.handlers.onHits([], null);
      })
      .finally(() => {
        if (seq === input.seqRef.current) input.handlers.onSearching(false);
      });
  }, input.debounceMs ?? 140);

  return () => {
    cancel(timer);
    if (input.seqRef.current === seq) input.seqRef.current += 1;
  };
}

interface PaletteActionCandidate {
  id: string;
  title: string;
  subtitle: string;
  keywords: string;
  badge?: string;
  dangerous?: boolean;
  executable: boolean;
  run: () => void;
}

function cleanBadge(label: string | undefined): string | undefined {
  const trimmed = label?.trim();
  return trimmed ? trimmed : undefined;
}

function actionCandidates(input: BuildPaletteEntriesInput): PaletteActionCandidate[] {
  const {
    splitOrientation,
    shortcuts,
    vaultPath,
    hiddenModules,
    plugins,
    standaloneModule,
    callbacks
  } = input;
  const {
    onClose,
    onSelectModule,
    onToggleSplitOrientation,
    onToggleSidebar,
    onOpenShortcutHelp,
    onRevealPath
  } = callbacks;
  const visible = (moduleId: ModuleId): boolean =>
    isModuleVisible(moduleId, hiddenModules, plugins);
  return [
    {
      id: 'act:tasks',
      title: '打开「蒸馏池」任务队列',
      subtitle: '查看后台蒸馏进度、提交本地视频或审核 AI 私有初稿',
      keywords: '蒸馏池 待蒸馏 tasks distill queue',
      executable: isPaletteModuleReachable(standaloneModule, 'tasks') && visible('tasks'),
      run: () => {
        onClose();
        onSelectModule('tasks');
      }
    },
    {
      id: 'act:pdf',
      title: '打开「文档」PDF / PPT 摘录',
      subtitle: '导入 PDF / PPT 并拖拽框选公式或图表',
      keywords: '文档 pdf ppt',
      executable: isPaletteModuleReachable(standaloneModule, 'pdf') && visible('pdf'),
      run: () => {
        onClose();
        onSelectModule('pdf');
      }
    },
    {
      id: 'act:settings',
      title: '打开「设置」中心',
      subtitle: '配置 ASR / OpenAI API / Embedding 知识库 / MCP / Chrome 联动',
      keywords: '设置 settings asr mcp chrome',
      badge: cleanBadge(shortcuts.settings),
      executable: isPaletteModuleReachable(standaloneModule, 'settings') && visible('settings'),
      run: () => {
        onClose();
        onSelectModule('settings');
      }
    },
    {
      id: 'act:shortcuts',
      title: '查看全部快捷键指南',
      subtitle: '长按 → 临时 3.0x 倍速、视频微操、框选截图与伴看笔记热键',
      keywords: '快捷键 shortcuts help 3x 倍速 帮助',
      executable: Boolean(onOpenShortcutHelp),
      run: () => {
        if (!onOpenShortcutHelp) return;
        onOpenShortcutHelp();
        if (typeof queueMicrotask === 'function') queueMicrotask(onClose);
        else onClose();
      }
    },
    {
      id: 'act:split',
      title: splitOrientation === 'vertical' ? '切换为左右分栏' : '切换为上下宽屏（16:9）',
      subtitle: '调整媒体区与伴看笔记区排布',
      keywords: '分栏 宽屏 layout split',
      badge: cleanBadge(shortcuts.toggleSplit),
      dangerous: true,
      executable: standaloneModule === null && visible('workbench'),
      run: () => {
        onClose();
        onSelectModule('workbench');
        onToggleSplitOrientation();
      }
    },
    {
      id: 'act:sidebar',
      title: '收起 / 展开左侧导航栏',
      subtitle: '腾出更大阅读与笔记空间',
      keywords: '侧栏 sidebar',
      badge: cleanBadge(shortcuts.toggleSidebar),
      dangerous: true,
      executable: standaloneModule === null,
      run: () => {
        onClose();
        onToggleSidebar();
      }
    },
    {
      id: 'act:reveal-vault',
      title: shortcuts.revealOpenVaultTitle,
      subtitle: vaultPath,
      keywords: `vault obsidian 目录 ${shortcuts.fileManager}`,
      dangerous: true,
      executable: Boolean(vaultPath),
      run: () => {
        onClose();
        onRevealPath(vaultPath);
      }
    }
  ];
}

function toActionEntry(candidate: PaletteActionCandidate): PaletteEntry {
  return {
    id: candidate.id,
    group: '快捷操作',
    title: candidate.title,
    subtitle: candidate.subtitle,
    badge: candidate.badge,
    kind: 'action',
    dangerous: candidate.dangerous,
    run: candidate.run
  };
}

function vaultBadge(kind: NoteSummary['kind']): string {
  return kind === 'preview' ? '预习' : kind === 'review' ? '复习' : '成品';
}

function isKbHitReachable(
  hit: KbSearchHit,
  standalone: ModuleId | null,
  hiddenModules: readonly OptionalModuleId[],
  plugins: readonly PluginHealth[]
): boolean {
  if (hit.kind === 'pdf_excerpt') {
    return canPaletteOpenPdfExcerpt(standalone) && isModuleVisible('pdf', hiddenModules, plugins);
  }
  if (hit.kind === 'vault_note') return canPaletteOpenVaultNote(standalone);
  if (hit.courseUrl) return canPaletteOpenCourse(standalone);
  return isPaletteModuleReachable(standalone, 'vault');
}

function toKbEntry(hit: KbSearchHit, callbacks: PaletteCallbacks): PaletteEntry {
  const locationChip =
    hit.kind === 'pdf_excerpt' && typeof hit.page === 'number' && hit.page > 0
      ? `P.${hit.page}`
      : typeof hit.anchorSeconds === 'number' && Number.isFinite(hit.anchorSeconds)
        ? formatAnchor(hit.anchorSeconds)
        : '';
  const modeChip = hit.mode === 'embedding' ? '语义' : 'FTS';
  return {
    id: `kb:${hit.id}`,
    group: '知识库命中',
    title: hit.title || hit.sourcePath,
    subtitle: cleanSnippet(hit.snippet) || hit.sourcePath,
    matchedTerms: hit.matchedTerms,
    badge: [KB_KIND_LABEL[hit.kind] ?? '知识', locationChip, modeChip].filter(Boolean).join(' · '),
    kind: 'kb',
    run: () => {
      callbacks.onClose();
      if (hit.kind === 'vault_note' && hit.sourcePath) {
        callbacks.onOpenVaultNote(hit.sourcePath);
      } else if (hit.kind === 'pdf_excerpt' && hit.docId && callbacks.onOpenPdfDoc) {
        callbacks.onOpenPdfDoc(hit.docId, hit.page);
      } else if (hit.courseUrl) {
        void callbacks.onOpenCourse(hit.courseUrl, hit.anchorSeconds);
      } else if (hit.kind === 'pdf_excerpt') {
        callbacks.onSelectModule('pdf');
      } else {
        callbacks.onSelectModule('vault');
      }
    }
  };
}

export function buildPaletteEntries(input: BuildPaletteEntriesInput): PaletteEntry[] {
  const parsed = parsePaletteQuery(input.query);
  const candidates = orderPaletteActionsForPage(actionCandidates(input), input.activeModule);
  const executable = candidates.filter((candidate) => candidate.executable);
  const matchesAction = (candidate: PaletteActionCandidate, term: string): boolean => {
    if (!term) return true;
    return `${candidate.id} ${candidate.title} ${candidate.subtitle} ${candidate.keywords}`
      .toLowerCase()
      .includes(term);
  };

  if (parsed.mode === 'command') {
    return executable
      .filter((candidate) => matchesAction(candidate, parsed.term))
      .map(toActionEntry);
  }

  if (parsed.mode === 'empty') {
    const out: PaletteEntry[] = [];
    if (canPaletteOpenVaultNote(input.standaloneModule)) {
      const summaryByPath = new Map(input.notes.map((note) => [note.relPath, note]));
      const seen = new Set<string>();
      for (const recent of input.recentNotes) {
        if (out.length >= 3) break;
        if (!recent.relPath || seen.has(recent.relPath)) continue;
        const summary = summaryByPath.get(recent.relPath);
        if (!summary) continue;
        seen.add(recent.relPath);
        out.push({
          id: `recent:${summary.relPath}`,
          group: '最近笔记',
          title: summary.title || recent.title || summary.relPath,
          subtitle:
            summary.subject || summary.course
              ? `${summary.subject} / ${summary.course} · ${summary.relPath}`
              : summary.relPath,
          badge: vaultBadge(summary.kind),
          kind: 'recent',
          run: () => {
            input.callbacks.onClose();
            input.callbacks.onOpenVaultNote(summary.relPath);
          }
        });
      }
    }
    for (const candidate of executable.slice(0, 5)) out.push(toActionEntry(candidate));
    return out;
  }

  const q = parsed.term;
  const out: PaletteEntry[] = [];
  for (const hit of dedupeKbHits(input.kbHits)) {
    if (!isKbHitReachable(hit, input.standaloneModule, input.hiddenModules, input.plugins))
      continue;
    out.push(toKbEntry(hit, input.callbacks));
  }

  if (canPaletteOpenVaultNote(input.standaloneModule)) {
    const matchedVault = input.notes
      .filter((note) =>
        `${note.title} ${note.subject} ${note.course} ${note.relPath}`.toLowerCase().includes(q)
      )
      .slice(0, 6);
    for (const note of matchedVault) {
      out.push({
        id: `vault:${note.relPath}`,
        group: '笔记库',
        title: note.title,
        subtitle: `${note.subject} / ${note.course} · ${note.relPath}`,
        badge: vaultBadge(note.kind),
        kind: 'vault',
        run: () => {
          input.callbacks.onClose();
          input.callbacks.onOpenVaultNote(note.relPath);
        }
      });
    }
  }

  if (canPaletteOpenCourse(input.standaloneModule)) {
    const matchedLessons = input.lessonNotes
      .filter((note) =>
        `${note.courseTitle} ${note.courseUrl} ${note.markdown}`.toLowerCase().includes(q)
      )
      .slice(0, 5);
    for (const note of matchedLessons) {
      const label = formatLessonLabel(note.courseTitle, note.courseUrl);
      out.push({
        id: `lesson:${note.lessonKey}`,
        group: '伴看笔记',
        title: label,
        subtitle: cleanSnippet(note.markdown) || `${note.day} · 伴看草稿`,
        badge: note.day,
        kind: 'lesson',
        run: () => {
          input.callbacks.onClose();
          if (note.courseUrl) void input.callbacks.onOpenCourse(note.courseUrl);
          else input.callbacks.onSelectModule('workbench');
        }
      });
    }
  }

  for (const candidate of executable.filter((action) => matchesAction(action, q)).slice(0, 3)) {
    out.push(toActionEntry(candidate));
  }
  return out;
}

/**
 * Paper-styled Global Knowledge & Command Palette (Cmd+K on macOS / Ctrl+K on Windows):
 * - Empty input shows valid recent Vault notes plus a short static command list.
 * - Normal input searches KB (deduped by source + anchor), Vault notes, lesson notes and
 *   at most three executable actions.
 * - `>` enters pure command mode: in-flight KB requests are invalidated immediately and
 *   only executable actions are listed.
 * - Selection is tracked by stable entry id; async results never reset a deliberate choice.
 * - Registers with the shared top-modal stack for Escape/Tab trapping and focus restore.
 */
export function CommandPalette({
  open,
  state,
  splitOrientation,
  onClose,
  onSelectModule,
  onOpenVaultNote,
  onOpenPdfDoc,
  onOpenCourse,
  onSearchKb,
  onListLessonNotes,
  onToggleSplitOrientation,
  onToggleSidebar,
  onOpenShortcutHelp,
  onRevealPath
}: CommandPaletteProps): ReactElement | null {
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [lessonNotes, setLessonNotes] = useState<LessonNoteRecord[]>([]);
  const [kbHits, setKbHits] = useState<KbSearchHit[]>([]);
  const [kbMode, setKbMode] = useState<'embedding' | 'keyword' | null>(null);
  const [searchingKb, setSearchingKb] = useState(false);
  const [isComposing, setIsComposing] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);
  const composingRef = useRef(false);
  const lastSearchTermRef = useRef('');
  const lastQueryModeRef = useRef<PaletteMode>('empty');
  const onSearchKbRef = useRef(onSearchKb);
  onSearchKbRef.current = onSearchKb;
  const onListLessonNotesRef = useRef(onListLessonNotes);
  onListLessonNotesRef.current = onListLessonNotes;

  const shortcuts = useMemo(() => desktopShortcutLabels(), []);
  const standaloneModule = useMemo(() => parseStandaloneModule(), []);
  const hiddenModules = state?.settingsSummary?.hiddenModules ?? EMPTY_HIDDEN_MODULES;
  const plugins = state?.plugins ?? EMPTY_PLUGINS;
  const notes = state?.notes ?? EMPTY_NOTES;
  const hasState = state !== null;
  const vaultPath = state?.vaultPath ?? '';
  const activeModule = open
    ? (standaloneModule ??
      readActiveModuleFromDocument(typeof document === 'undefined' ? null : document))
    : standaloneModule;
  const parsedQuery = useMemo(() => parsePaletteQuery(query), [query]);
  const kbQuery = parsedQuery.mode === 'search' ? query.trim() : '';

  const requestClose = useCallback((): void => {
    searchSeqRef.current += 1;
    setKbHits([]);
    setKbMode(null);
    setSearchingKb(false);
    onClose();
  }, [onClose]);

  useTopModal({
    id: COMMAND_PALETTE_MODAL_ID,
    open,
    getContainer: () => dialogRef.current,
    getLayer: () => backdropRef.current,
    getInitialFocus: () => inputRef.current,
    onClose: requestClose
  });

  useEffect(() => {
    searchSeqRef.current += 1;
    composingRef.current = false;
    lastSearchTermRef.current = '';
    lastQueryModeRef.current = 'empty';
    setQuery('');
    setActiveId(null);
    setKbHits([]);
    setKbMode(null);
    setSearchingKb(false);
    setIsComposing(false);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    void onListLessonNotesRef
      .current()
      .then((list) => {
        if (alive)
          setLessonNotes(list.filter((note) => note.markdown.trim().length > 0).slice(0, 30));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    return schedulePaletteKbSearch({
      rawQuery: kbQuery,
      composing: isComposing,
      seqRef: searchSeqRef,
      onSearchKb: (searchQuery, limit) => onSearchKbRef.current(searchQuery, limit),
      handlers: {
        onHits: (hits, mode) => {
          setKbHits(hits);
          setKbMode(mode);
        },
        onSearching: (searching) => setSearchingKb(searching)
      }
    });
  }, [open, kbQuery, isComposing]);

  const recentNotes = useMemo(() => {
    if (!open || !vaultPath) return [];
    const stored = readStoredRecentNotes(vaultPath);
    const existing = hasState ? notes.map((note) => note.relPath) : null;
    return selectRecentNotesForPalette(stored, existing, 3);
  }, [open, vaultPath, hasState, notes]);

  const callbacks = useMemo<PaletteCallbacks>(
    () => ({
      onClose: requestClose,
      onSelectModule,
      onOpenVaultNote,
      onOpenPdfDoc,
      onOpenCourse,
      onToggleSplitOrientation,
      onToggleSidebar,
      onOpenShortcutHelp,
      onRevealPath
    }),
    [
      requestClose,
      onSelectModule,
      onOpenVaultNote,
      onOpenPdfDoc,
      onOpenCourse,
      onToggleSplitOrientation,
      onToggleSidebar,
      onOpenShortcutHelp,
      onRevealPath
    ]
  );

  const entries = useMemo<PaletteEntry[]>(() => {
    if (!open) return [];
    return buildPaletteEntries({
      query,
      notes,
      lessonNotes,
      kbHits,
      recentNotes,
      vaultPath,
      hiddenModules,
      plugins,
      standaloneModule,
      splitOrientation,
      shortcuts,
      activeModule,
      callbacks
    });
  }, [
    open,
    query,
    notes,
    lessonNotes,
    kbHits,
    recentNotes,
    vaultPath,
    hiddenModules,
    plugins,
    standaloneModule,
    splitOrientation,
    shortcuts,
    activeModule,
    callbacks
  ]);

  const activeIndex = resolvePaletteActiveIndex(entries, activeId);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const invalidateKbSearch = (): void => {
    searchSeqRef.current += 1;
    setKbHits([]);
    setKbMode(null);
    setSearchingKb(false);
  };

  const applyQueryValue = (nextValue: string): void => {
    const nextSelected = selectionAfterQueryChange(query, nextValue, activeId);
    if (nextValue !== query) setQuery(nextValue);
    if (nextSelected !== activeId) setActiveId(nextSelected);
    const nextParsed = parsePaletteQuery(nextValue);
    const nextTerm = nextParsed.mode === 'search' ? nextParsed.term : '';
    if (
      composingRef.current ||
      isComposing ||
      nextParsed.mode !== lastQueryModeRef.current ||
      nextTerm !== lastSearchTermRef.current
    ) {
      invalidateKbSearch();
    }
    lastQueryModeRef.current = nextParsed.mode;
    lastSearchTermRef.current = nextTerm;
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    applyQueryValue(event.target.value);
  };

  const handleCompositionStart = (): void => {
    composingRef.current = true;
    setIsComposing(true);
    invalidateKbSearch();
  };

  const handleCompositionEnd = (event: ReactCompositionEvent<HTMLInputElement>): void => {
    composingRef.current = false;
    setIsComposing(false);
    applyQueryValue(event.currentTarget.value);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const intent = resolvePaletteKeyIntent(
      {
        key: event.key,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.nativeEvent.keyCode || event.keyCode
      },
      composingRef.current || isComposing
    );
    if (intent === 'ignore') return;
    if (!isTopModal(COMMAND_PALETTE_MODAL_ID) && getTopModalCount() > 0) return;
    if (intent === 'close') {
      event.preventDefault();
      requestClose();
      return;
    }
    if (intent === 'next' || intent === 'prev') {
      event.preventDefault();
      const delta = intent === 'next' ? 1 : -1;
      setActiveId((previous) => movePaletteSelection(entries, previous, delta));
      return;
    }
    if (intent === 'run') {
      event.preventDefault();
      const target = entries[activeIndex];
      if (target) target.run();
    }
  };

  const renderIcon = (entry: PaletteEntry): ReactElement => {
    if (entry.kind === 'vault' || entry.kind === 'recent') return <BookVaultIcon size={14} />;
    if (entry.kind === 'lesson') return <NotesIcon size={14} />;
    if (entry.kind === 'kb') return <SearchIcon size={14} />;
    if (entry.id === 'act:tasks') return <DistillQueueIcon size={14} />;
    if (entry.id === 'act:pdf') return <DocumentIcon size={14} />;
    if (entry.id === 'act:settings') return <SettingsIcon size={14} />;
    return <SplitPaneIcon size={14} />;
  };

  const emptyMessage =
    parsedQuery.mode === 'command'
      ? parsedQuery.term
        ? `未找到与「${parsedQuery.term}」匹配的快捷命令。`
        : '当前没有可执行的快捷命令。'
      : parsedQuery.mode === 'empty'
        ? '暂无最近笔记或可执行命令。'
        : `未找到与「${query.trim()}」匹配的内容。可前往「设置 → 知识库」重建最新索引。`;

  let lastGroup: PaletteGroup | null = null;

  return (
    <div
      ref={backdropRef}
      className="cmd-palette-backdrop"
      role="presentation"
      data-top-modal="true"
      onMouseDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (isTopModal(COMMAND_PALETTE_MODAL_ID) || getTopModalCount() === 0)
        ) {
          requestClose();
        }
      }}
      data-testid="command-palette-backdrop"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="cmd-palette-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局知识检索与快捷跳转"
        data-testid="command-palette"
      >
        <div className="cmd-palette-input-row">
          <SearchIcon size={16} className="cmd-palette-search-ico" />
          <input
            ref={inputRef}
            type="text"
            className="cmd-palette-input"
            value={query}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            placeholder="搜索成品笔记、伴看笔记、语音转写、文档摘录或快捷命令（输入 > 仅执行命令）…"
            aria-label="全局搜索"
            data-testid="command-palette-input"
          />
          {parsedQuery.mode === 'command' ? (
            <span className="cmd-palette-status mono">纯命令模式</span>
          ) : null}
          {searchingKb ? <span className="cmd-palette-status mono">检索中…</span> : null}
          <button
            type="button"
            className="icon-button"
            onClick={requestClose}
            aria-label="关闭搜索面板"
          >
            <kbd>Esc</kbd>
          </button>
        </div>

        <div className="cmd-palette-list" ref={listRef} role="listbox">
          {entries.length === 0 ? (
            <div className="cmd-palette-empty">{emptyMessage}</div>
          ) : (
            entries.map((entry, idx) => {
              const showHeader = entry.group !== lastGroup;
              lastGroup = entry.group;
              const isActive = idx === activeIndex;
              return (
                <div key={entry.id}>
                  {showHeader ? (
                    <div className="cmd-palette-group-title">
                      {entry.group}
                      {entry.group === '知识库命中' && kbMode ? (
                        <span className="mono">
                          {' '}
                          · {kbMode === 'embedding' ? '语义+关键词' : '关键词'}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-active={isActive ? 'true' : 'false'}
                    className={`cmd-palette-item${isActive ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveId(entry.id)}
                    onFocus={() => setActiveId(entry.id)}
                    onClick={() => entry.run()}
                    data-entry-id={entry.id}
                    data-testid="command-palette-item"
                  >
                    <span className="cmd-palette-item-ico">{renderIcon(entry)}</span>
                    <span className="cmd-palette-item-body">
                      <span className="cmd-palette-item-title">{entry.title}</span>
                      <span className="cmd-palette-item-sub">
                        {renderHighlightedText(entry.subtitle, entry.matchedTerms)}
                      </span>
                    </span>
                    {entry.badge ? (
                      <span className="cmd-palette-item-badge mono">{entry.badge}</span>
                    ) : null}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="cmd-palette-foot">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> 选择 · <kbd>↵</kbd> 打开 · <kbd>&gt;</kbd> 命令 ·{' '}
            <kbd>Esc</kbd> 关闭
          </span>
          <span className="mono">{shortcuts.search} 全局知识库</span>
        </div>
      </div>
    </div>
  );
}

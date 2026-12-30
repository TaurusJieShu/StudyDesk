import { PracticeV3Images, isPracticeV3LightboxOpen } from './PracticeV3Images';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react';
import {
  ANSWER_IMAGE_MAX_COUNT,
  BUILTIN_TAG_PRESETS,
  QUESTION_TYPE_LABELS_V3,
  TAG_COLOR_OPTIONS,
  formatElapsedSeconds,
  isOptionExcluded,
  joinAnswerCodes,
  optionBodyFromText,
  optionCodeAt,
  parseAnswerCodes,
  tagColorHex,
  tagColorId,
  type PaperDetailV3,
  type PaperItemV3,
  type PracticeV3CreatePaperInput,
  type PracticeV3Overview,
  type PracticeV3Prefs,
  type PracticeV3QuestionType,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SaveTagInput,
  type PracticeV3TimingCoverage,
  type PracticeV3ToastHandler,
  type TagColorId,
  type TagV3
} from './types';
import {
  PracticeV3ArrowLeftIcon,
  PracticeV3CheckIcon,
  PracticeV3ChevronLeftIcon,
  PracticeV3ChevronRightIcon,
  PracticeV3ClockIcon,
  PracticeV3CloseIcon,
  PracticeV3EditIcon,
  PracticeV3ExcludeIcon,
  PracticeV3GridIcon,
  PracticeV3ImageIcon,
  PracticeV3NoteIcon,
  PracticeV3PlayIcon,
  PracticeV3PlusIcon,
  PracticeV3RestoreIcon,
  PracticeV3ArchiveIcon,
  PracticeV3TagIcon
} from './icons';

/* -------------------------------------------------------------------------- */
/* Pure state logic                                                           */
/* -------------------------------------------------------------------------- */

export interface ChoiceState {
  selected: string[];
  excluded: number[];
}

/**
 * Right-click exclusion works on 0-based option indices (the shared contract's
 * `excludedOptions`). It removes the option from selection and toggles it in
 * the excluded list; a second toggle restores it without selecting.
 */
export function applyExcludeToggle(state: ChoiceState, optionIndex: number): ChoiceState {
  const code = optionCodeAt(optionIndex);
  if (state.excluded.includes(optionIndex)) {
    return {
      selected: [...state.selected],
      excluded: state.excluded.filter((entry) => entry !== optionIndex)
    };
  }
  return {
    selected: state.selected.filter((entry) => entry !== code),
    excluded: [...state.excluded, optionIndex].sort((left, right) => left - right)
  };
}

export interface OptionExclusionEventLike {
  button?: number;
  ctrlKey?: boolean;
  pointerType?: string;
}

/**
 * Guard against accidental text selection / touch long-press: only a mouse
 * right click (or macOS ctrl+click, which reports button 0) toggles exclusion.
 */
export function shouldToggleOptionExclusion(event: OptionExclusionEventLike): boolean {
  if (event.pointerType === 'touch') return false;
  if (event.button === 2) return true;
  if (event.button === 0 && event.ctrlKey === true && event.pointerType !== 'touch') return true;
  return false;
}

export function isItemAnswered(item: PaperItemV3): boolean {
  return item.userAnswer.trim().length > 0 || item.answerImages.length > 0;
}

export function nextUnansweredIndex(items: readonly PaperItemV3[], currentIndex: number): number {
  if (items.length === 0) return 0;
  for (let offset = 1; offset < items.length; offset += 1) {
    const index = (currentIndex + offset) % items.length;
    const candidate = items[index];
    if (candidate && !isItemAnswered(candidate)) return index;
  }
  return currentIndex;
}

export interface ChoiceSelectionInput {
  type: PracticeV3QuestionType;
  selected: readonly string[];
  excluded: readonly number[];
  code: string;
  autoAdvanceSingle: boolean;
  items?: readonly PaperItemV3[];
  currentIndex?: number;
}

export interface ChoiceSelectionResult {
  selected: string[];
  excluded: number[];
  shouldAdvance: boolean;
  nextIndex: number;
}

export function applyChoiceSelection(input: ChoiceSelectionInput): ChoiceSelectionResult {
  const upper = input.code.toUpperCase();
  const chosenIndex = upper.charCodeAt(0) - 65;
  const excluded = input.excluded.filter((entry) => entry !== chosenIndex);
  let selected: string[];
  if (input.type === 'single') {
    selected = [upper];
  } else {
    selected = input.selected.includes(upper)
      ? input.selected.filter((entry) => entry !== upper)
      : [...input.selected.filter((entry) => entry !== upper), upper].sort();
  }
  const currentIndex = input.currentIndex ?? 0;
  const shouldAdvance = input.type === 'single' && input.autoAdvanceSingle;
  const nextIndex =
    shouldAdvance && input.items && input.items.length > 0
      ? nextUnansweredIndex(input.items, currentIndex)
      : currentIndex;
  return { selected, excluded, shouldAdvance, nextIndex };
}

export type ArenaShortcutIntent =
  | { kind: 'select'; code: string }
  | { kind: 'tag'; tagId: string }
  | { kind: 'previous' }
  | { kind: 'next' }
  | { kind: 'close-overlay' }
  | null;

export interface ArenaShortcutContext {
  key: string;
  isComposing?: boolean;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  editableTarget: boolean;
  overlayOpen: boolean;
  optionCount: number;
  type: PracticeV3QuestionType;
  tags?: readonly { id: string; shortcut: string }[];
}

export function resolveArenaShortcut(context: ArenaShortcutContext): ArenaShortcutIntent {
  if (context.isComposing || context.metaKey || context.ctrlKey || context.altKey) return null;
  if (context.key === 'Escape' && context.overlayOpen) return { kind: 'close-overlay' };
  if (context.overlayOpen) return null;
  if (context.editableTarget || context.repeat) return null;
  if (context.key === 'ArrowLeft') return { kind: 'previous' };
  if (context.key === 'ArrowRight') return { kind: 'next' };
  if (context.type === 'single' || context.type === 'multi') {
    const upper = context.key.toUpperCase();
    if (/^[A-F]$/.test(upper)) {
      const index = upper.charCodeAt(0) - 65;
      if (index < context.optionCount) return { kind: 'select', code: upper };
    }
  }
  const key = context.key.toLowerCase();
  if (/^[a-z0-9]$/.test(key) && !/^[a-f]$/.test(key)) {
    const matches = context.tags?.filter((tag) => tag.shortcut.toLowerCase() === key) ?? [];
    if (matches.length === 1) return { kind: 'tag', tagId: matches[0]!.id };
  }
  return null;
}

export interface AnswerSheetCell {
  index: number;
  questionId: string;
  answered: boolean;
  current: boolean;
  flagged: boolean;
  excludedCount: number;
  type: PracticeV3QuestionType;
}

export interface AnswerSheetSummary {
  answered: number;
  total: number;
  cells: AnswerSheetCell[];
}

export function summarizeAnswerSheet(
  items: readonly PaperItemV3[],
  currentIndex: number,
  flaggedByQuestion: Readonly<Record<string, boolean>>
): AnswerSheetSummary {
  const cells: AnswerSheetCell[] = items.map((item, index) => ({
    index,
    questionId: item.questionId,
    answered: isItemAnswered(item),
    current: index === currentIndex,
    flagged: flaggedByQuestion[item.questionId] === true,
    excludedCount: item.excludedOptions.length,
    type: item.snapshot.type
  }));
  return {
    answered: cells.filter((cell) => cell.answered).length,
    total: cells.length,
    cells
  };
}

export interface AnswerImageAcceptance {
  images: string[];
  accepted: number;
  rejected: number;
}

export function acceptAnswerImages(
  existing: readonly string[],
  incoming: readonly string[],
  max = ANSWER_IMAGE_MAX_COUNT
): AnswerImageAcceptance {
  const remaining = Math.max(0, max - existing.length);
  const accepted = incoming.slice(0, remaining);
  return {
    images: [...existing, ...accepted],
    accepted: accepted.length,
    rejected: incoming.length - accepted.length
  };
}

export interface CustomTagDraft {
  label: string;
  color: TagColorId;
  shortcut?: string;
}

export interface TagMutationResult {
  tags: TagV3[];
  tag: TagV3 | null;
  error: string | null;
}

function normalizedLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function addCustomTag(
  tags: readonly TagV3[],
  draft: CustomTagDraft,
  nowIso = new Date().toISOString()
): TagMutationResult {
  const label = draft.label.trim();
  if (!label) return { tags: [...tags], tag: null, error: '标签名称不能为空' };
  const shortcut = draft.shortcut?.trim().toLowerCase() ?? '';
  if (
    shortcut &&
    (!/^[a-z0-9]$/.test(shortcut) ||
      /^[a-f]$/.test(shortcut) ||
      tags.some((tag) => !tag.archived && tag.shortcut.toLowerCase() === shortcut))
  )
    return { tags: [...tags], tag: null, error: '快捷键已占用或与作答冲突' };
  const duplicate = tags.some(
    (tag) => !tag.archived && normalizedLabel(tag.label) === normalizedLabel(label)
  );
  if (duplicate) return { tags: [...tags], tag: null, error: '已有同名标签' };
  let nextNumber = tags.length + 1;
  let nextId = `custom_${nextNumber}`;
  while (tags.some((tag) => tag.id === nextId || tag.key === nextId)) {
    nextNumber += 1;
    nextId = `custom_${nextNumber}`;
  }
  const tag: TagV3 = {
    id: nextId,
    key: nextId,
    label,
    color: tagColorHex(draft.color),
    shortcut: draft.shortcut?.trim().slice(0, 2) ?? '',
    builtin: false,
    archived: false,
    createdAt: nowIso
  };
  return { tags: [...tags, tag], tag, error: null };
}

export function renameCustomTag(
  tags: readonly TagV3[],
  tagId: string,
  labelInput: string
): TagMutationResult {
  const label = labelInput.trim();
  if (!label) return { tags: [...tags], tag: null, error: '标签名称不能为空' };
  const target = tags.find((tag) => tag.id === tagId);
  if (!target) return { tags: [...tags], tag: null, error: '标签不存在' };
  const duplicate = tags.some(
    (tag) =>
      tag.id !== tagId && !tag.archived && normalizedLabel(tag.label) === normalizedLabel(label)
  );
  if (duplicate) return { tags: [...tags], tag: null, error: '已有同名标签' };
  const updated: TagV3 = { ...target, label };
  return {
    tags: tags.map((tag) => (tag.id === tagId ? updated : tag)),
    tag: updated,
    error: null
  };
}

export function archiveCustomTag(tags: readonly TagV3[], tagId: string): TagV3[] {
  return tags.map((tag) => (tag.id === tagId ? { ...tag, archived: true } : tag));
}

export function restoreCustomTag(tags: readonly TagV3[], tagId: string): TagV3[] {
  return tags.map((tag) => (tag.id === tagId ? { ...tag, archived: false } : tag));
}

export function activeTags(tags: readonly TagV3[]): TagV3[] {
  return tags.filter((tag) => !tag.archived);
}

export function archivedTags(tags: readonly TagV3[]): TagV3[] {
  return tags.filter((tag) => tag.archived);
}

export function primaryPracticeSource(
  overview: PracticeV3Overview | null
): PracticeV3CreatePaperInput['source'] {
  if (!overview) return 'fresh';
  if (overview.questions.due > 0) return 'due';
  if (overview.questions.fresh > 0) return 'fresh';
  if (overview.questions.scheduled > 0) return 'scheduled';
  return 'all';
}

export function practiceCountOptions(): readonly number[] {
  return [5, 10, 20];
}

/* -------------------------------------------------------------------------- */
/* Shared small atoms                                                         */
/* -------------------------------------------------------------------------- */

export function TagChip(props: {
  tag: TagV3;
  selected?: boolean;
  interactive?: boolean;
  muted?: boolean;
  onClick?: () => void;
  title?: string;
}): ReactElement {
  const className = [
    'pv3-tag-chip',
    props.selected ? 'is-selected' : '',
    props.interactive ? 'is-interactive' : '',
    props.muted ? 'is-muted' : ''
  ]
    .filter(Boolean)
    .join(' ');
  if (props.interactive) {
    return (
      <button
        type="button"
        className={className}
        data-color={tagColorId(props.tag.color)}
        aria-pressed={props.selected === true}
        onClick={props.onClick}
        title={props.title ?? props.tag.label}
      >
        <span className="pv3-tag-chip__dot" aria-hidden="true" />
        <span className="pv3-tag-chip__label">{props.tag.label}</span>
        {props.selected ? <PracticeV3CheckIcon size={12} /> : null}
      </button>
    );
  }
  return (
    <span
      className={className}
      data-color={tagColorId(props.tag.color)}
      title={props.title ?? props.tag.label}
    >
      <span className="pv3-tag-chip__dot" aria-hidden="true" />
      <span className="pv3-tag-chip__label">{props.tag.label}</span>
    </span>
  );
}

export function Kbd(props: { children: string }): ReactElement {
  return <kbd className="pv3-kbd">{props.children}</kbd>;
}

/* -------------------------------------------------------------------------- */
/* Tag manager drawer                                                         */
/* -------------------------------------------------------------------------- */

export interface TagManagerDrawerProps {
  open: boolean;
  tags: readonly TagV3[];
  onClose: () => void;
  onSaveTag: (input: PracticeV3SaveTagInput) => boolean | Promise<boolean>;
}

export function TagManagerDrawer({
  open,
  tags,
  onClose,
  onSaveTag
}: TagManagerDrawerProps): ReactElement | null {
  const [newLabel, setNewLabel] = useState('');
  const [newColor, setNewColor] = useState<TagColorId>('pine');
  const [newShortcut, setNewShortcut] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');

  useEffect(() => {
    if (!open) {
      setError(null);
      setEditingId(null);
    }
  }, [open]);

  if (!open) return null;

  const active = activeTags(tags);
  const archived = archivedTags(tags);

  const submitNew = (): void => {
    const preview = addCustomTag(tags, {
      label: newLabel,
      color: newColor,
      shortcut: newShortcut
    });
    if (preview.error || !preview.tag) {
      setError(preview.error ?? '无法创建标签');
      return;
    }
    setError(null);
    void Promise.resolve(
      onSaveTag({
        key: preview.tag.key,
        label: preview.tag.label,
        color: preview.tag.color,
        shortcut: preview.tag.shortcut
      })
    ).then((saved) => {
      if (saved) {
        setNewLabel('');
        setNewShortcut('');
      }
    });
  };

  const submitRename = (tag: TagV3): void => {
    const preview = renameCustomTag(tags, tag.id, editLabel);
    if (preview.error || !preview.tag) {
      setError(preview.error ?? '无法重命名标签');
      return;
    }
    setError(null);
    setEditingId(null);
    void onSaveTag({ id: tag.id, label: preview.tag.label });
  };

  return (
    <div className="pv3-overlay" role="presentation">
      <button
        type="button"
        className="pv3-overlay__veil"
        aria-label="关闭标签管理"
        onClick={onClose}
      />
      <aside
        className="pv3-drawer pv3-tag-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="标签管理"
        data-testid="pv3-tag-manager"
      >
        <header className="pv3-drawer__head">
          <div>
            <p className="pv3-kicker">灵活标签</p>
            <h2 className="pv3-drawer__title">标签管理</h2>
          </div>
          <button
            type="button"
            className="pv3-icon-btn"
            aria-label="关闭标签管理"
            onClick={onClose}
          >
            <PracticeV3CloseIcon />
          </button>
        </header>

        <div className="pv3-drawer__body">
          <section className="pv3-tag-form" aria-label="新建标签">
            <div className="pv3-field">
              <label className="pv3-field__label" htmlFor="pv3-new-tag-label">
                新标签名称
              </label>
              <input
                id="pv3-new-tag-label"
                className="pv3-input"
                value={newLabel}
                placeholder="例如：公式记混、审题漏看…"
                maxLength={16}
                onChange={(event) => setNewLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitNew();
                }}
              />
            </div>
            <div className="pv3-tag-form__row">
              <div className="pv3-field pv3-field--grow">
                <span className="pv3-field__label">颜色</span>
                <div className="pv3-swatches" role="radiogroup" aria-label="标签颜色">
                  {TAG_COLOR_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={newColor === option.id}
                      aria-label={option.label}
                      className={`pv3-swatch${newColor === option.id ? ' is-selected' : ''}`}
                      data-color={option.id}
                      onClick={() => setNewColor(option.id)}
                    >
                      <span className="pv3-swatch__dot" />
                    </button>
                  ))}
                </div>
              </div>
              <div className="pv3-field pv3-field--short">
                <label className="pv3-field__label" htmlFor="pv3-new-tag-shortcut">
                  快捷键
                </label>
                <input
                  id="pv3-new-tag-shortcut"
                  className="pv3-input pv3-input--mono"
                  value={newShortcut}
                  maxLength={1}
                  placeholder="—"
                  onChange={(event) => setNewShortcut(event.target.value)}
                />
              </div>
            </div>
            {error ? (
              <p className="pv3-inline-error" role="alert">
                {error}
              </p>
            ) : null}
            <button
              type="button"
              className="pv3-btn pv3-btn--primary pv3-tag-form__submit"
              onClick={submitNew}
            >
              <PracticeV3PlusIcon />
              新建标签
            </button>
          </section>

          <section aria-label="使用中的标签">
            <h3 className="pv3-section-title">
              使用中 <span className="pv3-count">{active.length}</span>
            </h3>
            <ul className="pv3-tag-list">
              {active.map((tag) => (
                <li key={tag.id} className="pv3-tag-row">
                  {editingId === tag.id ? (
                    <div className="pv3-tag-row__edit">
                      <input
                        className="pv3-input"
                        value={editLabel}
                        aria-label={`编辑标签 ${tag.label}`}
                        maxLength={16}
                        onChange={(event) => setEditLabel(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') submitRename(tag);
                          if (event.key === 'Escape') setEditingId(null);
                        }}
                      />
                      <button
                        type="button"
                        className="pv3-btn pv3-btn--primary pv3-btn--small"
                        onClick={() => submitRename(tag)}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="pv3-btn pv3-btn--small"
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="pv3-tag-row__main">
                        <TagChip tag={tag} />
                        <span className="pv3-tag-row__meta">
                          {tag.builtin ? '内置' : '自定义'}
                          {tag.shortcut ? ` · 快捷键 ${tag.shortcut}` : ''}
                        </span>
                      </div>
                      <div className="pv3-tag-row__actions">
                        <button
                          type="button"
                          className="pv3-icon-btn pv3-icon-btn--small"
                          aria-label={`编辑标签 ${tag.label}`}
                          title="编辑名称"
                          onClick={() => {
                            setError(null);
                            setEditingId(tag.id);
                            setEditLabel(tag.label);
                          }}
                        >
                          <PracticeV3EditIcon size={14} />
                        </button>
                        <button
                          type="button"
                          className="pv3-icon-btn pv3-icon-btn--small"
                          aria-label={`归档标签 ${tag.label}`}
                          title="归档"
                          onClick={() => {
                            setError(null);
                            void onSaveTag({ id: tag.id, archived: true });
                          }}
                        >
                          <PracticeV3ArchiveIcon size={14} />
                        </button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </section>

          {archived.length > 0 ? (
            <section aria-label="已归档标签">
              <h3 className="pv3-section-title">
                已归档 <span className="pv3-count">{archived.length}</span>
              </h3>
              <ul className="pv3-tag-list">
                {archived.map((tag) => (
                  <li key={tag.id} className="pv3-tag-row pv3-tag-row--archived">
                    <div className="pv3-tag-row__main">
                      <TagChip tag={tag} muted />
                      <span className="pv3-tag-row__meta">归档后不再出现在标签栏</span>
                    </div>
                    <button
                      type="button"
                      className="pv3-btn pv3-btn--small"
                      onClick={() => {
                        setError(null);
                        void onSaveTag({ id: tag.id, archived: false });
                      }}
                    >
                      <PracticeV3RestoreIcon size={14} />
                      恢复
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <p className="pv3-drawer__hint">
            内置标签：{BUILTIN_TAG_PRESETS.map((preset) => preset.label).join('、')}
            。标签可在作答时随时点击切换，一题可挂多个标签。
          </p>
        </div>
      </aside>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Answer sheet drawer                                                        */
/* -------------------------------------------------------------------------- */

export interface AnswerSheetDrawerProps {
  open: boolean;
  items: readonly PaperItemV3[];
  currentIndex: number;
  flaggedByQuestion: Readonly<Record<string, boolean>>;
  onClose: () => void;
  onJump: (index: number) => void;
  onSubmit: () => void;
}

function AnswerSheetDrawer({
  open,
  items,
  currentIndex,
  flaggedByQuestion,
  onClose,
  onJump,
  onSubmit
}: AnswerSheetDrawerProps): ReactElement | null {
  if (!open) return null;
  const summary = summarizeAnswerSheet(items, currentIndex, flaggedByQuestion);
  return (
    <div className="pv3-overlay" role="presentation">
      <button
        type="button"
        className="pv3-overlay__veil"
        aria-label="关闭答题卡"
        onClick={onClose}
      />
      <aside
        className="pv3-drawer pv3-answer-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="答题卡"
        data-testid="pv3-answer-sheet"
      >
        <header className="pv3-drawer__head">
          <div>
            <p className="pv3-kicker">快速跳转</p>
            <h2 className="pv3-drawer__title">答题卡</h2>
          </div>
          <button type="button" className="pv3-icon-btn" aria-label="关闭答题卡" onClick={onClose}>
            <PracticeV3CloseIcon />
          </button>
        </header>
        <div className="pv3-drawer__body">
          <p className="pv3-answer-sheet__summary">
            已答 <strong className="pv3-num">{summary.answered}</strong> /{' '}
            <span className="pv3-num">{summary.total}</span>
          </p>
          <div className="pv3-answer-sheet__grid" role="list">
            {summary.cells.map((cell) => (
              <button
                key={cell.questionId}
                type="button"
                role="listitem"
                className={[
                  'pv3-sheet-cell',
                  cell.answered ? 'is-answered' : '',
                  cell.current ? 'is-current' : '',
                  cell.flagged ? 'is-flagged' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-label={`第 ${cell.index + 1} 题${cell.answered ? '，已作答' : '，未作答'}${
                  cell.flagged ? '，已标记进疑问心流' : ''
                }`}
                aria-current={cell.current ? 'true' : undefined}
                onClick={() => {
                  onJump(cell.index);
                  onClose();
                }}
              >
                <span className="pv3-sheet-cell__index">{cell.index + 1}</span>
                {cell.excludedCount > 0 ? (
                  <span className="pv3-sheet-cell__dot" aria-hidden="true" />
                ) : null}
              </button>
            ))}
          </div>
          <ul className="pv3-legend" aria-label="答题卡图例">
            <li>
              <span className="pv3-legend__dot is-answered" /> 已作答
            </li>
            <li>
              <span className="pv3-legend__dot is-current" /> 当前题
            </li>
            <li>
              <span className="pv3-legend__dot is-flagged" /> 进疑问心流
            </li>
            <li>
              <span className="pv3-legend__dot is-excluded" /> 已排除选项
            </li>
          </ul>
        </div>
        <footer className="pv3-drawer__foot">
          <button type="button" className="pv3-btn pv3-btn--primary" onClick={onSubmit}>
            交卷并看结果
          </button>
        </footer>
      </aside>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Arena view                                                                 */
/* -------------------------------------------------------------------------- */

export function clampQuestionIndex(index: number, itemCount: number): number {
  if (itemCount <= 0 || !Number.isFinite(index)) return 0;
  return Math.min(Math.max(0, Math.floor(index)), itemCount - 1);
}

export interface AnswerImageUploadOutcome {
  ok: boolean;
  error?: string;
}

export interface AnswerImageUploadTracker {
  track: (paperId: string, promise: Promise<AnswerImageUploadOutcome>) => void;
  waitForPaper: (paperId: string) => Promise<{ ok: boolean; failedCount: number }>;
  hasPending: (paperId?: string) => boolean;
}

/**
 * Tracks in-flight handwritten answer image uploads per paper so submit waits
 * for every active upload before taking the draft snapshot and refuses to
 * submit silently when any upload failed.
 */
export function createAnswerImageUploadTracker(): AnswerImageUploadTracker {
  const byPaper = new Map<string, Set<Promise<AnswerImageUploadOutcome>>>();
  return {
    track(paperId, promise) {
      let set = byPaper.get(paperId);
      if (!set) {
        set = new Set();
        byPaper.set(paperId, set);
      }
      const wrapped: Promise<AnswerImageUploadOutcome> = promise
        .catch((error) => ({
          ok: false,
          error: error instanceof Error ? error.message : 'upload failed'
        }))
        .finally(() => {
          const current = byPaper.get(paperId);
          if (!current) return;
          current.delete(wrapped);
          if (current.size === 0) byPaper.delete(paperId);
        });
      set.add(wrapped);
    },
    async waitForPaper(paperId) {
      let failedCount = 0;
      const seen = new Set<Promise<AnswerImageUploadOutcome>>();
      while (true) {
        const set = byPaper.get(paperId);
        if (!set || set.size === 0) break;
        const batch = Array.from(set).filter((entry) => !seen.has(entry));
        if (batch.length === 0) break;
        for (const entry of batch) seen.add(entry);
        const results = await Promise.all(batch);
        for (const entry of results) {
          if (!entry.ok) failedCount += 1;
        }
      }
      return { ok: failedCount === 0, failedCount };
    },
    hasPending(paperId) {
      if (paperId !== undefined) return (byPaper.get(paperId)?.size ?? 0) > 0;
      return byPaper.size > 0;
    }
  };
}

export interface ArenaItemPatch {
  /** Optional paper ownership guard for async patches (e.g. image uploads). */
  paperId?: string;
  userAnswer?: string;
  excludedOptions?: number[];
  tagIds?: string[];
  answerImages?: string[];
  /** Functionally append uploaded refs onto the latest list for the question (capped). */
  appendAnswerImages?: string[];
  activeSeconds?: number;
  timingCoverage?: PracticeV3TimingCoverage;
  noteBody?: string;
  summaryBody?: string;
  flaggedForIssues?: boolean;
}

export interface UploadedAnswerImage {
  ref: string;
  previewUrl?: string;
}

export interface PracticeV3ArenaViewProps {
  overview: PracticeV3Overview | null;
  paper: PaperDetailV3 | null;
  tags: readonly TagV3[];
  prefs: PracticeV3Prefs;
  loading?: boolean;
  busy?: boolean;
  initialQuestionIndex?: number;
  onQuestionIndexChange?: (index: number) => void;
  resumeAvailable?: boolean;
  onResume?: () => void;
  initialAnswerSheetOpen?: boolean;
  initialTagManagerOpen?: boolean;
  flaggedByQuestion?: Readonly<Record<string, boolean>>;
  uploadTracker?: AnswerImageUploadTracker;
  onStartPaper: (request: PracticeV3CreatePaperInput) => void | Promise<void>;
  onPatchItem: (questionId: string, patch: ArenaItemPatch) => void;
  onSubmitPaper: (paper: PaperDetailV3) => void | Promise<void>;
  onUploadAnswerImage?: (dataUrl: string) => Promise<UploadedAnswerImage | null>;
  onSetPrefs: (patch: PracticeV3SavePreferencesInput) => void | Promise<void>;
  onSaveTag: (input: PracticeV3SaveTagInput) => boolean | Promise<boolean>;
  onExitPaper?: () => void;
  onToast?: PracticeV3ToastHandler;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(element.isContentEditable)
  );
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('image read failed'));
    reader.readAsDataURL(file);
  });
}

function PaperOverviewHero(props: {
  overview: PracticeV3Overview | null;
  prefs: PracticeV3Prefs;
  busy: boolean;
  loading: boolean;
  onStartPaper: (request: PracticeV3CreatePaperInput) => void | Promise<void>;
  onSetPrefs: (patch: PracticeV3SavePreferencesInput) => void | Promise<void>;
}): ReactElement {
  const { overview, prefs, busy, loading } = props;
  const source = primaryPracticeSource(overview);
  const questions = overview?.questions ?? {
    total: 0,
    active: 0,
    archived: 0,
    due: 0,
    scheduled: 0,
    fresh: 0,
    mastered: 0
  };
  const issues = overview?.issues ?? { total: 0, pending: 0, answered: 0, resolved: 0 };
  const blackboard = overview?.blackboard ?? {
    activeBatchCount: 0,
    currentBatch: null,
    currentBatchCardCount: 0,
    currentBatchUnresolvedCount: 0
  };
  const studies = overview?.studies ?? { studySetCount: 0, tagCount: 0 };
  const recent = overview?.recent ?? { attempts: 0, graded: 0, correct: 0, accuracy: null };
  const gradingQueue = overview?.gradingQueue ?? 0;
  const openIssues = Math.max(0, issues.total - issues.resolved);
  const wrongTotal = questions.due + questions.scheduled;
  const defaultCount = prefs.defaultPaperCount ?? 20;
  const availableCount =
    source === 'due'
      ? questions.due
      : source === 'fresh'
        ? questions.fresh
        : source === 'scheduled'
          ? questions.scheduled
          : questions.active;
  const count = Math.min(defaultCount, availableCount > 0 ? availableCount : defaultCount);
  const sourceLabel =
    source === 'due'
      ? '今日到期'
      : source === 'fresh'
        ? '新题'
        : source === 'scheduled'
          ? '错题回炉'
          : '全部题目';
  const recentAccuracy = recent.accuracy === null ? '—' : `${Math.round(recent.accuracy * 100)}%`;

  return (
    <>
      <section className="pv3-island pv3-arena-hero">
        <div className="pv3-arena-hero__copy">
          <p className="pv3-kicker">练习台 · 极速闭环</p>
          <h1 className="pv3-arena-hero__title">把错题重新做对，越快越顺。</h1>
          <p className="pv3-arena-hero__sub">
            选择题零仪式感：<Kbd>A</Kbd>–<Kbd>F</Kbd> 直接作答，右键排除干扰项，
            <Kbd>←</Kbd>/<Kbd>→</Kbd> 秒翻题；前台计时静默运行，不弹窗打断。
          </p>
          <div className="pv3-arena-hero__actions">
            <button
              type="button"
              className="pv3-btn pv3-btn--primary pv3-btn--hero"
              disabled={busy || loading || availableCount === 0}
              onClick={() => void props.onStartPaper({ source, count })}
            >
              <PracticeV3PlayIcon />
              {availableCount === 0 ? '暂无可练习题目' : `开始${sourceLabel}（${count} 题）`}
            </button>
            <div className="pv3-segmented" role="group" aria-label="本次题量">
              {practiceCountOptions().map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`pv3-segmented__item${defaultCount === option ? ' is-active' : ''}`}
                  aria-pressed={defaultCount === option}
                  onClick={() => void props.onSetPrefs({ defaultPaperCount: option })}
                >
                  {option} 题
                </button>
              ))}
            </div>
          </div>
          <div className="pv3-arena-hero__quick">
            <span className="pv3-muted">按来源开刷：</span>
            {(
              [
                ['due', '今日到期', questions.due],
                ['fresh', '新题', questions.fresh],
                ['scheduled', '待复习', questions.scheduled],
                ['all', '全部题目', questions.active]
              ] as const
            ).map(([quickSource, label, quickCount]) => (
              <button
                key={quickSource}
                type="button"
                className="pv3-link-btn"
                disabled={busy || quickCount === 0}
                onClick={() =>
                  void props.onStartPaper({ source: quickSource, count: defaultCount })
                }
              >
                {label}
                <span className="pv3-count">{quickCount}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="pv3-arena-hero__side">
          <button
            type="button"
            role="switch"
            aria-checked={prefs.autoAdvance}
            className={`pv3-switch${prefs.autoAdvance ? ' is-on' : ''}`}
            onClick={() => void props.onSetPrefs({ autoAdvance: !prefs.autoAdvance })}
          >
            <span className="pv3-switch__track" aria-hidden="true">
              <span className="pv3-switch__thumb" />
            </span>
            <span className="pv3-switch__label">单选选中后自动切下一题</span>
          </button>
          <p className="pv3-arena-hero__hint">
            开启后，单选题按下选项即跳到下一道未作答题目；多选题保持原地，便于逐项排除。
          </p>
        </div>
      </section>

      <div className="pv3-stat-grid">
        <article className="pv3-island pv3-stat">
          <span className="pv3-stat__label">今日待复习</span>
          <strong className="pv3-stat__value pv3-num">{questions.due}</strong>
          <span className="pv3-stat__hint">到期即刷，3 天轻快回炉</span>
        </article>
        <article className="pv3-island pv3-stat">
          <span className="pv3-stat__label">待消化疑问</span>
          <strong className="pv3-stat__value pv3-num">{openIssues}</strong>
          <span className="pv3-stat__hint">
            {issues.pending} 条待解答 · {issues.answered} 条待我消化
          </span>
        </article>
        <article className="pv3-island pv3-stat">
          <span className="pv3-stat__label">错题回炉</span>
          <strong className="pv3-stat__value pv3-num">{wrongTotal}</strong>
          <span className="pv3-stat__hint">
            今日到期 {questions.due} · 待复习 {questions.scheduled}
          </span>
        </article>
        <article className="pv3-island pv3-stat">
          <span className="pv3-stat__label">已掌握</span>
          <strong className="pv3-stat__value pv3-num">{questions.mastered}</strong>
          <span className="pv3-stat__hint">答对即移出复习队列</span>
        </article>
      </div>

      <div className="pv3-overview-columns">
        <section className="pv3-island pv3-panel">
          <header className="pv3-panel__head">
            <h2 className="pv3-panel__title">近期表现</h2>
            <span className="pv3-muted">交卷即出分，数据来自全部已判定作答</span>
          </header>
          <div className="pv3-metric-grid">
            <div className="pv3-metric">
              <span className="pv3-muted">已作答</span>
              <strong className="pv3-num">{recent.attempts}</strong>
            </div>
            <div className="pv3-metric">
              <span className="pv3-muted">已判定</span>
              <strong className="pv3-num">{recent.graded}</strong>
            </div>
            <div className="pv3-metric">
              <span className="pv3-muted">答对</span>
              <strong className="pv3-num">{recent.correct}</strong>
            </div>
            <div className="pv3-metric">
              <span className="pv3-muted">正确率</span>
              <strong className="pv3-num">{recentAccuracy}</strong>
            </div>
            <div className="pv3-metric">
              <span className="pv3-muted">待批改</span>
              <strong className="pv3-num">{gradingQueue}</strong>
            </div>
          </div>
          {overview && recent.graded === 0 ? (
            <p className="pv3-empty-line">还没有已判定作答，从上方开始第一组练习。</p>
          ) : null}
        </section>

        <section className="pv3-island pv3-panel">
          <header className="pv3-panel__head">
            <h2 className="pv3-panel__title">学习快照</h2>
          </header>
          {overview ? (
            <div className="pv3-metric-grid">
              <div className="pv3-metric">
                <span className="pv3-muted">题库题目</span>
                <strong className="pv3-num">
                  {questions.active} / {questions.total}
                </strong>
              </div>
              <div className="pv3-metric">
                <span className="pv3-muted">心流黑板</span>
                <strong className="pv3-num">{blackboard.activeBatchCount} 批</strong>
              </div>
              <div className="pv3-metric">
                <span className="pv3-muted">当前黑板待消化</span>
                <strong className="pv3-num">{blackboard.currentBatchUnresolvedCount}</strong>
              </div>
              <div className="pv3-metric">
                <span className="pv3-muted">专题</span>
                <strong className="pv3-num">{studies.studySetCount}</strong>
              </div>
              <div className="pv3-metric">
                <span className="pv3-muted">自定义标签</span>
                <strong className="pv3-num">{studies.tagCount}</strong>
              </div>
            </div>
          ) : (
            <p className="pv3-empty-line">{loading ? '正在加载学习快照…' : '暂无数据'}</p>
          )}
        </section>
      </div>
    </>
  );
}

export function PracticeV3ArenaView(props: PracticeV3ArenaViewProps): ReactElement {
  const {
    overview,
    paper,
    tags,
    prefs,
    loading = false,
    busy = false,
    flaggedByQuestion = {},
    onPatchItem,
    onStartPaper,
    onSubmitPaper,
    onUploadAnswerImage,
    onSetPrefs,
    onSaveTag,
    onExitPaper,
    onToast
  } = props;

  const [currentIndex, setCurrentIndex] = useState(() =>
    clampQuestionIndex(props.initialQuestionIndex ?? 0, paper?.items.length ?? 0)
  );
  const [answerSheetOpen, setAnswerSheetOpen] = useState(props.initialAnswerSheetOpen === true);
  const [tagManagerOpen, setTagManagerOpen] = useState(props.initialTagManagerOpen === true);
  const [secondsByQuestion, setSecondsByQuestion] = useState<Record<string, number>>({});
  const [answerPreviews, setAnswerPreviews] = useState<Record<string, string>>({});
  const [dragActive, setDragActive] = useState(false);
  const [noteKind, setNoteKind] = useState<'note' | 'summary'>('note');
  const [waitingUploads, setWaitingUploads] = useState(false);
  const dragCounterRef = useRef(0);
  const mountedRef = useRef(true);
  const localUploadTrackerRef = useRef<AnswerImageUploadTracker | null>(null);
  if (!localUploadTrackerRef.current) {
    localUploadTrackerRef.current = createAnswerImageUploadTracker();
  }
  const uploadTracker = props.uploadTracker ?? localUploadTrackerRef.current;
  const inFlightUploadCountsRef = useRef<Map<string, number>>(new Map());
  const paperRef = useRef<PaperDetailV3 | null>(paper);
  paperRef.current = paper;
  const previousPaperIdRef = useRef<string | null>(paper?.paper.id ?? null);
  const restoredPaperIdRef = useRef<string | null>(
    paper && paper.items.length > 0 ? paper.paper.id : null
  );
  const pendingRestoreIndexRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const paperId = paper?.paper.id ?? null;
  const paperItemCount = paper?.items.length ?? 0;
  useEffect(() => {
    if (!paper) {
      setSecondsByQuestion({});
      setCurrentIndex(0);
      previousPaperIdRef.current = null;
      restoredPaperIdRef.current = null;
      pendingRestoreIndexRef.current = null;
      return;
    }
    if (previousPaperIdRef.current !== paper.paper.id) {
      const initial: Record<string, number> = {};
      for (const item of paper.items) initial[item.questionId] = item.activeSeconds;
      setSecondsByQuestion(initial);
    }
    if (paper.items.length === 0) {
      restoredPaperIdRef.current = null;
      pendingRestoreIndexRef.current = null;
      return;
    }
    if (
      previousPaperIdRef.current !== paper.paper.id ||
      restoredPaperIdRef.current !== paper.paper.id
    ) {
      const target = clampQuestionIndex(props.initialQuestionIndex ?? 0, paper.items.length);
      previousPaperIdRef.current = paper.paper.id;
      restoredPaperIdRef.current = paper.paper.id;
      pendingRestoreIndexRef.current = target;
      setCurrentIndex(target);
      return;
    }
    setCurrentIndex((previous) => clampQuestionIndex(previous, paper.items.length));
  }, [paperId, paperItemCount]);

  const currentItem = useMemo(() => paper?.items[currentIndex] ?? null, [paper, currentIndex]);
  const currentQuestion = currentItem?.snapshot ?? null;
  useEffect(() => {
    const scroll = document.querySelector<HTMLElement>('.pv3-arena-scroll');
    if (scroll) scroll.scrollTop = 0;
    if (
      !paper ||
      paper.paper.judged ||
      paper.items.length === 0 ||
      restoredPaperIdRef.current !== paper.paper.id
    ) {
      return;
    }
    if (pendingRestoreIndexRef.current !== null) {
      if (currentIndex !== pendingRestoreIndexRef.current) return;
      pendingRestoreIndexRef.current = null;
    }
    props.onQuestionIndexChange?.(currentIndex);
  }, [paperId, paperItemCount, currentItem?.questionId, currentIndex]);

  const currentItemRef = useRef<PaperItemV3 | null>(currentItem);
  currentItemRef.current = currentItem;
  const secondsRef = useRef(secondsByQuestion);
  secondsRef.current = secondsByQuestion;

  const timerRunning = Boolean(paper && !paper.paper.judged);
  useEffect(() => {
    if (!timerRunning) return;
    const timer = setInterval(() => {
      if (document.hidden || !document.hasFocus()) return;
      const questionId = currentItemRef.current?.questionId;
      if (questionId === undefined) return;
      setSecondsByQuestion((previous) => ({
        ...previous,
        [questionId]: (previous[questionId] ?? 0) + 1
      }));
    }, 1000);
    return () => clearInterval(timer);
  }, [timerRunning, paperId]);

  const flushSeconds = useCallback(
    (item: PaperItemV3 | null) => {
      if (!item) return;
      const seconds = secondsRef.current[item.questionId];
      if (seconds !== undefined && seconds !== item.activeSeconds) {
        onPatchItem(item.questionId, { activeSeconds: seconds });
      }
    },
    [onPatchItem]
  );

  useEffect(() => {
    const flush = (): void => flushSeconds(currentItemRef.current);
    window.addEventListener('practice-v3:flush-time', flush);
    return () => window.removeEventListener('practice-v3:flush-time', flush);
  }, [flushSeconds]);

  const goToIndex = useCallback(
    (index: number) => {
      if (!paper) return;
      const bounded = Math.min(Math.max(0, index), Math.max(0, paper.items.length - 1));
      if (bounded === currentIndex) return;
      flushSeconds(currentItem);
      setCurrentIndex(bounded);
    },
    [paper, currentIndex, currentItem, flushSeconds]
  );

  const currentSelected = useMemo(
    () => (currentItem ? parseAnswerCodes(currentItem.userAnswer) : []),
    [currentItem]
  );
  const currentExcluded = useMemo(
    () => (currentItem ? currentItem.excludedOptions : []),
    [currentItem]
  );
  const currentTagIds = useMemo(
    () => (currentItem ? currentItem.tags.map((tag) => tag.id) : []),
    [currentItem]
  );
  const activeTagList = useMemo(() => activeTags(tags), [tags]);
  const currentNote = useMemo(
    () => currentItem?.notes.find((note) => note.kind === noteKind && !note.archived)?.body ?? '',
    [currentItem, noteKind]
  );

  const handleSelectOption = useCallback(
    (code: string) => {
      if (!paper || !currentItem || !currentQuestion || busy) return;
      if (currentQuestion.type !== 'single' && currentQuestion.type !== 'multi') return;
      const result = applyChoiceSelection({
        type: currentQuestion.type,
        selected: currentSelected,
        excluded: currentExcluded,
        code,
        autoAdvanceSingle: prefs.autoAdvance,
        items: paper.items,
        currentIndex
      });
      onPatchItem(currentItem.questionId, {
        userAnswer: joinAnswerCodes(result.selected),
        excludedOptions: result.excluded
      });
      if (result.shouldAdvance && result.nextIndex !== currentIndex) {
        flushSeconds(currentItem);
        setCurrentIndex(result.nextIndex);
      }
    },
    [
      paper,
      currentItem,
      currentQuestion,
      busy,
      currentSelected,
      currentExcluded,
      prefs.autoAdvance,
      currentIndex,
      onPatchItem,
      flushSeconds
    ]
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, optionIndex: number) => {
      event.preventDefault();
      if (busy || !currentItem || !currentQuestion) return;
      if (currentQuestion.type !== 'single' && currentQuestion.type !== 'multi') return;
      const nativePointer = (event.nativeEvent as unknown as { pointerType?: string }).pointerType;
      if (
        !shouldToggleOptionExclusion({
          button: event.button,
          ctrlKey: event.ctrlKey,
          pointerType: nativePointer
        })
      ) {
        return;
      }
      const next = applyExcludeToggle(
        { selected: currentSelected, excluded: currentExcluded },
        optionIndex
      );
      onPatchItem(currentItem.questionId, {
        userAnswer: joinAnswerCodes(next.selected),
        excludedOptions: next.excluded
      });
    },
    [busy, currentItem, currentQuestion, currentSelected, currentExcluded, onPatchItem]
  );

  const overlayOpen = answerSheetOpen || tagManagerOpen;

  useEffect(() => {
    if (typeof window === 'undefined' || !paper || paper.paper.judged) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isPracticeV3LightboxOpen()) return;
      const intent = resolveArenaShortcut({
        key: event.key,
        isComposing: event.isComposing,
        repeat: event.repeat,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        editableTarget: isEditableElement(event.target),
        overlayOpen,
        optionCount: currentQuestion?.options.length ?? 0,
        type: currentQuestion?.type ?? 'single',
        tags: activeTagList
      });
      if (!intent) return;
      if (intent.kind === 'close-overlay') {
        setAnswerSheetOpen(false);
        setTagManagerOpen(false);
        return;
      }
      if (intent.kind === 'select') {
        event.preventDefault();
        handleSelectOption(intent.code);
        return;
      }
      if (intent.kind === 'tag' && currentItem) {
        event.preventDefault();
        const ids = currentTagIds.includes(intent.tagId)
          ? currentTagIds.filter((id) => id !== intent.tagId)
          : [...currentTagIds, intent.tagId];
        onPatchItem(currentItem.questionId, { tagIds: ids });
        return;
      }
      if (intent.kind === 'previous') {
        event.preventDefault();
        goToIndex(currentIndex - 1);
        return;
      }
      if (intent.kind === 'next') {
        event.preventDefault();
        goToIndex(currentIndex + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    paper,
    overlayOpen,
    currentQuestion,
    currentIndex,
    currentItem,
    currentTagIds,
    activeTagList,
    onPatchItem,
    handleSelectOption,
    goToIndex
  ]);

  const patchCurrent = (patch: ArenaItemPatch): void => {
    if (!currentItem) return;
    onPatchItem(currentItem.questionId, patch);
  };

  const handleNoteChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    patchCurrent(
      noteKind === 'note' ? { noteBody: event.target.value } : { summaryBody: event.target.value }
    );
  };

  const handleToggleTag = (tagId: string): void => {
    if (!currentItem) return;
    const exists = currentTagIds.includes(tagId);
    const next = exists
      ? currentTagIds.filter((entry) => entry !== tagId)
      : [...currentTagIds, tagId];
    patchCurrent({ tagIds: next });
  };

  const handleToggleFlag = (): void => {
    if (!currentItem) return;
    patchCurrent({ flaggedForIssues: flaggedByQuestion[currentItem.questionId] !== true });
  };

  const handleIncomingImages = (files: File[]): void => {
    if (!paper || paper.paper.judged || !currentItem || busy) return;
    const imageFiles = files.filter((file) => /^image\/(png|jpeg|webp)$/i.test(file.type || ''));
    if (imageFiles.length === 0) return;
    const targetPaperId = paper.paper.id;
    const targetQuestionId = currentItem.questionId;
    const slotKey = `${targetPaperId}:${targetQuestionId}`;
    const alreadyReserved = inFlightUploadCountsRef.current.get(slotKey) ?? 0;
    const remaining = ANSWER_IMAGE_MAX_COUNT - (currentItem.answerImages.length + alreadyReserved);
    if (remaining <= 0) {
      onToast?.('info', `每题最多 ${ANSWER_IMAGE_MAX_COUNT} 张手写图`);
      return;
    }
    const acceptedFiles = imageFiles.slice(0, remaining);
    if (imageFiles.length > remaining) {
      onToast?.('info', `每题最多 ${ANSWER_IMAGE_MAX_COUNT} 张手写图，已忽略多余图片`);
    }
    inFlightUploadCountsRef.current.set(slotKey, alreadyReserved + acceptedFiles.length);

    const task = (async (): Promise<AnswerImageUploadOutcome> => {
      let failed = false;
      try {
        const outcomes = await Promise.all(
          acceptedFiles.map(async (file): Promise<AnswerImageUploadOutcome> => {
            try {
              const dataUrl = await readFileAsDataUrl(file);
              if (
                !mountedRef.current ||
                paperRef.current?.paper.id !== targetPaperId ||
                paperRef.current?.paper.judged
              ) {
                return { ok: true };
              }
              const stored = onUploadAnswerImage
                ? await onUploadAnswerImage(dataUrl)
                : { ref: dataUrl, previewUrl: dataUrl };
              if (
                !mountedRef.current ||
                paperRef.current?.paper.id !== targetPaperId ||
                paperRef.current?.paper.judged
              ) {
                return { ok: true };
              }
              if (!stored) {
                return { ok: false, error: 'upload_failed' };
              }
              setAnswerPreviews((previous) => ({
                ...previous,
                [stored.ref]: stored.previewUrl ?? dataUrl
              }));
              onPatchItem(targetQuestionId, {
                paperId: targetPaperId,
                appendAnswerImages: [stored.ref]
              });
              return { ok: true };
            } catch {
              if (
                mountedRef.current &&
                paperRef.current?.paper.id === targetPaperId &&
                !paperRef.current?.paper.judged
              ) {
                onToast?.('error', '手写图读取或上传失败，请重试');
              }
              return { ok: false, error: 'upload_exception' };
            }
          })
        );
        failed = outcomes.some((entry) => !entry.ok);
        return failed ? { ok: false, error: 'upload_failed' } : { ok: true };
      } finally {
        const currentReserved = inFlightUploadCountsRef.current.get(slotKey) ?? 0;
        const nextReserved = currentReserved - acceptedFiles.length;
        if (nextReserved > 0) inFlightUploadCountsRef.current.set(slotKey, nextReserved);
        else inFlightUploadCountsRef.current.delete(slotKey);
      }
    })();

    uploadTracker.track(targetPaperId, task);
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLElement>): void => {
    const files: File[] = [];
    for (const item of Array.from(event.clipboardData.items)) {
      if (item.kind === 'file' && /^image\//i.test(item.type)) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      handleIncomingImages(files);
    }
  };

  const handleDrop = (event: ReactDragEvent<HTMLElement>): void => {
    event.preventDefault();
    dragCounterRef.current = 0;
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) handleIncomingImages(files);
  };

  const flushAllSeconds = (): PaperDetailV3 => {
    const latest = paperRef.current ?? paper!;
    const currentSeconds = secondsRef.current;
    const flushedItems = latest.items.map((item) => {
      const seconds = currentSeconds[item.questionId];
      if (seconds === undefined || seconds === item.activeSeconds) return item;
      onPatchItem(item.questionId, { paperId: latest.paper.id, activeSeconds: seconds });
      return { ...item, activeSeconds: seconds };
    });
    return { ...latest, items: flushedItems };
  };

  const handleSubmit = (): void => {
    if (!paper || busy || waitingUploads) return;
    const targetPaperId = paper.paper.id;
    if (uploadTracker.hasPending(targetPaperId)) {
      setWaitingUploads(true);
      void uploadTracker.waitForPaper(targetPaperId).then((outcome) => {
        if (!mountedRef.current) return;
        setWaitingUploads(false);
        if (
          paperRef.current?.paper.id !== targetPaperId ||
          paperRef.current?.paper.judged
        ) {
          return;
        }
        if (!outcome.ok) {
          onToast?.('error', '有手写图上传失败，已取消交卷，请检查后重试');
          return;
        }
        const latestPaper = flushAllSeconds();
        void onSubmitPaper(latestPaper);
      });
      return;
    }
    const latestPaper = flushAllSeconds();
    void onSubmitPaper(latestPaper);
  };

  if (!paper || paper.paper.judged) {
    return (
      <div className="pv3-arena pv3-arena--overview" data-testid="pv3-arena-overview">
        <div className="pv3-page">
          {props.resumeAvailable ? (
            <button type="button" className="pv3-btn pv3-btn--primary" onClick={props.onResume}>
              继续上次草稿
            </button>
          ) : null}
          <PaperOverviewHero
            overview={overview}
            prefs={prefs}
            busy={busy}
            loading={loading}
            onStartPaper={onStartPaper}
            onSetPrefs={onSetPrefs}
          />
        </div>
      </div>
    );
  }

  const question = currentItem?.snapshot ?? null;
  if (!currentItem || !question) {
    return (
      <div className="pv3-arena">
        <div className="pv3-page">
          <section className="pv3-island pv3-panel">
            <p className="pv3-empty-line">这张练习卷还没有题目。</p>
          </section>
        </div>
      </div>
    );
  }

  const total = paper.items.length;
  const seconds = secondsByQuestion[currentItem.questionId] ?? currentItem.activeSeconds;
  const flagged = flaggedByQuestion[currentItem.questionId] === true;
  const isChoice = question.type === 'single' || question.type === 'multi';
  const noteText = currentNote;

  return (
    <div className="pv3-arena pv3-arena--active" data-testid="pv3-arena">
      <header className="pv3-arena-toolbar">
        <div className="pv3-arena-toolbar__left">
          {onExitPaper ? (
            <button
              type="button"
              className="pv3-icon-btn"
              aria-label="退出练习并保存草稿"
              title="退出练习（草稿自动保留）"
              onClick={() => {
                flushSeconds(currentItem);
                onExitPaper();
              }}
            >
              <PracticeV3ArrowLeftIcon />
            </button>
          ) : null}
          <div className="pv3-arena-toolbar__title">
            <span className="pv3-arena-toolbar__paper">{paper.paper.title}</span>
            <span className="pv3-arena-toolbar__timer pv3-num" aria-label="前台计时">
              <PracticeV3ClockIcon size={14} />
              {formatElapsedSeconds(seconds)}
            </span>
          </div>
        </div>
        <div className="pv3-arena-toolbar__right">
          <span className="pv3-progress pv3-num" aria-label="答题进度">
            {currentIndex + 1} / {total}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={prefs.autoAdvance}
            className={`pv3-switch pv3-switch--compact${prefs.autoAdvance ? ' is-on' : ''}`}
            title="单选选中后自动切下一题"
            onClick={() => void onSetPrefs({ autoAdvance: !prefs.autoAdvance })}
          >
            <span className="pv3-switch__track" aria-hidden="true">
              <span className="pv3-switch__thumb" />
            </span>
            <span className="pv3-switch__label">单选自动下一题</span>
          </button>
          <button
            type="button"
            className="pv3-btn"
            aria-label="打开答题卡"
            onClick={() => setAnswerSheetOpen(true)}
          >
            <PracticeV3GridIcon />
            答题卡
          </button>
          <button
            type="button"
            className="pv3-btn pv3-btn--primary"
            disabled={busy || waitingUploads}
            onClick={handleSubmit}
          >
            {waitingUploads ? '等待图片上传…' : '交卷'}
          </button>
        </div>
      </header>

      <div className="pv3-arena-scroll">
        <div className="pv3-arena-stage">
          <article
            className="pv3-island pv3-question-card"
            data-question-id={currentItem.questionId}
          >
            <header className="pv3-question-card__meta">
              <span className="pv3-type-badge">{QUESTION_TYPE_LABELS_V3[question.type]}</span>
              <span className="pv3-meta-chip">{question.subject}</span>
              {question.module ? <span className="pv3-meta-chip">{question.module}</span> : null}
              {question.topic ? <span className="pv3-meta-chip">{question.topic}</span> : null}
              <span className="pv3-question-card__spacer" />
              {question.source ? (
                <span className="pv3-muted pv3-question-card__source">{question.source}</span>
              ) : null}
            </header>

            <h1 className="pv3-question-stem">{question.stem}</h1>

            <PracticeV3Images
              images={question.images}
              label="题目配图"
              resetKey={currentItem.questionId}
            />

            {isChoice ? (
              <>
                <div
                  className="pv3-options"
                  role={question.type === 'single' ? 'radiogroup' : 'group'}
                  aria-label="选项"
                >
                  {question.options.slice(0, 6).map((option, index) => {
                    const code = optionCodeAt(index);
                    const selected = currentSelected.includes(code);
                    const excluded = isOptionExcluded(currentExcluded, index);
                    return (
                      <button
                        key={code}
                        type="button"
                        role={question.type === 'single' ? 'radio' : 'checkbox'}
                        aria-checked={selected}
                        aria-disabled={excluded}
                        className={[
                          'pv3-option',
                          selected ? 'is-selected' : '',
                          excluded ? 'is-excluded' : ''
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        data-code={code}
                        data-excluded={excluded ? 'true' : 'false'}
                        onClick={() => handleSelectOption(code)}
                        onContextMenu={(event) => handleContextMenu(event, index)}
                      >
                        <span className="pv3-option__code">{code}</span>
                        <span className="pv3-option__text">{optionBodyFromText(option)}</span>
                        {excluded ? (
                          <span className="pv3-option__flag">
                            <PracticeV3ExcludeIcon size={13} />
                            排除
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                <p className="pv3-option-hint">
                  <Kbd>A</Kbd>–<Kbd>F</Kbd> 选选项 · 右键选项直接反选排除 ·{' '}
                  {question.type === 'multi' ? '多选可反复点选或排除' : '单选选中即取当前项'}
                </p>
              </>
            ) : null}

            {question.type === 'fill' ? (
              <div className="pv3-answer-field">
                <label className="pv3-field__label" htmlFor="pv3-fill-answer">
                  我的作答
                </label>
                <input
                  id="pv3-fill-answer"
                  className="pv3-input pv3-input--answer"
                  value={currentItem.userAnswer}
                  placeholder="直接填写答案，回车不打断节奏…"
                  autoComplete="off"
                  onChange={(event) => patchCurrent({ userAnswer: event.target.value })}
                />
              </div>
            ) : null}

            {question.type === 'essay' ? (
              <div className="pv3-answer-field">
                <label className="pv3-field__label" htmlFor="pv3-essay-answer">
                  我的作答
                </label>
                <textarea
                  id="pv3-essay-answer"
                  className="pv3-textarea pv3-textarea--answer"
                  value={currentItem.userAnswer}
                  placeholder="写下你的思路或结论；也可以直接粘贴手写图…"
                  onChange={(event) => patchCurrent({ userAnswer: event.target.value })}
                  onPaste={handlePaste}
                />
                <div
                  className={`pv3-dropzone${dragActive ? ' is-dragging' : ''}`}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    dragCounterRef.current += 1;
                    setDragActive(true);
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
                    if (dragCounterRef.current === 0) setDragActive(false);
                  }}
                  onDrop={handleDrop}
                  onPaste={handlePaste}
                  tabIndex={0}
                >
                  <PracticeV3ImageIcon />
                  <span className="pv3-dropzone__text">
                    粘贴或拖入手写图
                    <span className="pv3-muted">
                      {' '}
                      · PNG / JPEG / WEBP · 最多 {ANSWER_IMAGE_MAX_COUNT} 张
                    </span>
                  </span>
                  <span className="pv3-count pv3-num">
                    {currentItem.answerImages.length}/{ANSWER_IMAGE_MAX_COUNT}
                  </span>
                </div>
                <PracticeV3Images
                  images={currentItem.answerImages}
                  label="手写图"
                  previews={answerPreviews}
                  resetKey={currentItem.questionId}
                  onRemove={(index) =>
                    patchCurrent({
                      answerImages: currentItem.answerImages.filter((_, i) => i !== index)
                    })
                  }
                />
              </div>
            ) : null}

            <section className="pv3-tag-section" aria-label="灵活标签">
              <div className="pv3-tag-section__head">
                <span className="pv3-field__label">
                  <PracticeV3TagIcon size={14} /> 灵活标签
                </span>
                <button
                  type="button"
                  className="pv3-link-btn"
                  onClick={() => setTagManagerOpen(true)}
                >
                  <PracticeV3EditIcon size={13} />
                  标签管理
                </button>
              </div>
              <div className="pv3-tagbar">
                {activeTagList.map((tag) => (
                  <TagChip
                    key={tag.id}
                    tag={tag}
                    interactive
                    selected={currentTagIds.includes(tag.id)}
                    onClick={() => handleToggleTag(tag.id)}
                  />
                ))}
                <button
                  type="button"
                  className="pv3-tag-add"
                  onClick={() => setTagManagerOpen(true)}
                >
                  <PracticeV3PlusIcon size={13} />
                  新建标签
                </button>
              </div>
            </section>

            <section className="pv3-note-section" aria-label="轻量批注">
              <div className="pv3-note-section__head">
                <div className="pv3-field__label" role="group" aria-label="批注类型">
                  <PracticeV3NoteIcon size={14} />
                  <button
                    type="button"
                    onClick={() => setNoteKind('note')}
                    aria-pressed={noteKind === 'note'}
                  >
                    批注
                  </button>{' '}
                  /{' '}
                  <button
                    type="button"
                    onClick={() => setNoteKind('summary')}
                    aria-pressed={noteKind === 'summary'}
                  >
                    总结
                  </button>
                </div>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={flagged}
                  className={`pv3-flag-chip${flagged ? ' is-on' : ''}`}
                  onClick={handleToggleFlag}
                >
                  <span className="pv3-flag-chip__box" aria-hidden="true">
                    {flagged ? <PracticeV3CheckIcon size={11} /> : null}
                  </span>
                  提交后进疑问心流
                </button>
              </div>
              <textarea
                id="pv3-quick-note"
                aria-label={noteKind === 'note' ? '批注' : '总结'}
                className="pv3-textarea pv3-textarea--note"
                value={noteText}
                placeholder="顺手记一句：卡在哪、为什么错、和哪道题易混…（可选）"
                onChange={handleNoteChange}
              />
            </section>
          </article>

          <footer className="pv3-arena-nav">
            <button
              type="button"
              className="pv3-btn"
              disabled={currentIndex === 0}
              onClick={() => goToIndex(currentIndex - 1)}
            >
              <PracticeV3ChevronLeftIcon />
              上一题
            </button>
            <span className="pv3-arena-nav__hint">
              <Kbd>←</Kbd> <Kbd>→</Kbd> 秒翻题
            </span>
            {currentIndex >= total - 1 ? (
              <button
                type="button"
                className="pv3-btn pv3-btn--primary"
                disabled={busy || waitingUploads}
                onClick={handleSubmit}
              >
                <PracticeV3CheckIcon />
                {waitingUploads ? '等待图片上传…' : '交卷看结果'}
              </button>
            ) : (
              <button
                type="button"
                className="pv3-btn pv3-btn--primary"
                onClick={() => goToIndex(currentIndex + 1)}
              >
                下一题
                <PracticeV3ChevronRightIcon />
              </button>
            )}
          </footer>
        </div>
      </div>

      <AnswerSheetDrawer
        open={answerSheetOpen}
        items={paper.items}
        currentIndex={currentIndex}
        flaggedByQuestion={flaggedByQuestion}
        onClose={() => setAnswerSheetOpen(false)}
        onJump={(index) => goToIndex(index)}
        onSubmit={handleSubmit}
      />
      <TagManagerDrawer
        open={tagManagerOpen}
        tags={tags}
        onClose={() => setTagManagerOpen(false)}
        onSaveTag={onSaveTag}
      />
    </div>
  );
}

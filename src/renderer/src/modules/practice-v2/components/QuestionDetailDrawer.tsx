import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from 'react';
import {
  ROOT_CAUSES_V2,
  ROOT_CAUSE_LABELS_V2,
  type AttemptRecord,
  type AttemptReflectionV2,
  type CorrectionRecord,
  type EvidenceResolutionV2,
  type EvidenceTargetV2,
  type ProcessTagV2,
  type QuestionDetailV2,
  type QuestionNoteV2,
  type QuestionRevisionV2,
  type QuestionType,
  type RecallGradeV2,
  type ResolveEvidenceV2Input,
  type RootCauseV2,
  type UpdateQuestionV2Input
} from '../../../../../shared/practiceV2';
import { CloseIcon } from '../../../ui/Icons';
import { PRACTICE_V2_TEST_IDS, type PracticeV2Client } from '../ports';

export type PracticeV2Toast = (tone: 'info' | 'success' | 'error', text: string) => void;

export const PRACTICE_V2_TYPE_LABELS: Readonly<Record<QuestionType, string>> = {
  single: '单选',
  multi: '多选',
  blank: '填空',
  essay: '解答'
};

export const PRACTICE_V2_RECALL_GRADE_LABELS: Readonly<Record<RecallGradeV2, string>> = {
  1: '没想起',
  2: '模糊·卡壳',
  3: '想起了',
  4: '很熟练'
};

const PROCESS_TAG_LABELS: Readonly<Record<ProcessTagV2, string>> = {
  auto_hesitated: '自动犹豫',
  guessed: '蒙的',
  no_idea: '没思路',
  revisit: '需再看'
};

const EVIDENCE_KIND_LABELS: Readonly<Record<EvidenceTargetV2['kind'], string>> = {
  pdf_excerpt: 'PDF 摘录',
  video_card: '视频卡片',
  vault_note: '笔记',
  manual: '手动录入'
};

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

const CHOICE_TYPES: readonly QuestionType[] = ['single', 'multi'];

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatPracticeDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;
}

export function formatPracticeSeconds(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${padTwo(safe % 60)}`;
}

export function formatPracticeSourceLabel(evidence: EvidenceTargetV2 | null): string {
  if (!evidence) return '无来源';
  switch (evidence.kind) {
    case 'vault_note':
      return evidence.label?.trim() || evidence.relPath || '笔记';
    case 'pdf_excerpt': {
      const base = evidence.label?.trim() || 'PDF 摘录';
      return evidence.page != null ? `${base} · P.${evidence.page}` : base;
    }
    case 'video_card': {
      const base = evidence.label?.trim() || '视频卡片';
      return evidence.seconds != null
        ? `${base} · ${formatPracticeSeconds(evidence.seconds)}`
        : base;
    }
    case 'manual':
      return evidence.label?.trim() || '手动录入';
  }
}

export function formatPracticeSourceFootnote(evidence: EvidenceTargetV2 | null): string {
  return evidence ? `来源 · ${formatPracticeSourceLabel(evidence)}` : '无来源';
}

export function getPracticeEvidenceKindLabel(kind: EvidenceTargetV2['kind'] | null): string {
  return kind ? EVIDENCE_KIND_LABELS[kind] : '未关联';
}

function isChoiceType(type: QuestionType): boolean {
  return CHOICE_TYPES.includes(type);
}

function parseOptionsText(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export type QuestionTimelineEntry =
  | {
      kind: 'note';
      id: string;
      at: string;
      note: QuestionNoteV2;
    }
  | {
      kind: 'attempt';
      id: string;
      at: string;
      attempt: AttemptRecord;
      reflection: AttemptReflectionV2 | null;
      corrections: CorrectionRecord[];
    }
  | {
      kind: 'correction';
      id: string;
      at: string;
      correction: CorrectionRecord;
    }
  | {
      kind: 'revision';
      id: string;
      at: string;
      revision: QuestionRevisionV2;
    };

export function buildQuestionTimeline(detail: QuestionDetailV2): QuestionTimelineEntry[] {
  const attemptsById = new Map<string, AttemptRecord>();
  for (const entry of detail.timeline) attemptsById.set(entry.attempt.id, entry.attempt);
  for (const attempt of detail.attempts) {
    if (!attemptsById.has(attempt.id)) attemptsById.set(attempt.id, attempt);
  }

  const reflectionsByAttempt = new Map<string, AttemptReflectionV2>();
  for (const reflection of detail.reflections) {
    reflectionsByAttempt.set(reflection.attemptId, reflection);
  }
  for (const entry of detail.timeline) {
    if (entry.reflection) reflectionsByAttempt.set(entry.attempt.id, entry.reflection);
  }

  const correctionsByAttempt = new Map<string, CorrectionRecord[]>();
  for (const entry of detail.timeline) {
    correctionsByAttempt.set(entry.attempt.id, [...entry.corrections]);
  }
  for (const correction of detail.corrections) {
    const existing = correctionsByAttempt.get(correction.attemptId) ?? [];
    if (!existing.some((item) => item.id === correction.id)) {
      existing.push(correction);
      correctionsByAttempt.set(correction.attemptId, existing);
    }
  }

  const entries: QuestionTimelineEntry[] = [];
  for (const attempt of attemptsById.values()) {
    entries.push({
      kind: 'attempt',
      id: `attempt:${attempt.id}`,
      at: attempt.createdAt,
      attempt,
      reflection: reflectionsByAttempt.get(attempt.id) ?? null,
      corrections: correctionsByAttempt.get(attempt.id) ?? []
    });
  }
  for (const correction of detail.corrections) {
    if (!attemptsById.has(correction.attemptId)) {
      entries.push({
        kind: 'correction',
        id: `correction:${correction.id}`,
        at: correction.createdAt,
        correction
      });
    }
  }
  for (const note of detail.notes) {
    entries.push({
      kind: 'note',
      id: `note:${note.id}`,
      at: note.createdAt,
      note
    });
  }
  for (const revision of detail.revisions) {
    entries.push({
      kind: 'revision',
      id: `revision:${revision.id}`,
      at: revision.createdAt,
      revision
    });
  }
  return entries.sort((left, right) => {
    const leftTime = Date.parse(left.at);
    const rightTime = Date.parse(right.at);
    if (rightTime !== leftTime) {
      return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime);
    }
    return left.id.localeCompare(right.id);
  });
}

interface EditDraft {
  subject: string;
  type: QuestionType;
  stem: string;
  optionsText: string;
  answer: string;
  analysis: string;
  initialRootCause: RootCauseV2 | '';
}

export interface QuestionDetailDrawerProps {
  client: PracticeV2Client;
  open: boolean;
  detail: QuestionDetailV2 | null;
  loading: boolean;
  error: string | null;
  returnFocusKey?: string | null;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onEditingChange?: (editing: boolean) => void;
  onArchiveChanged?: (questionId: string, archived: boolean) => void;
  onOpenFocus?: (paperId: string) => void;
  onOpenEvidence?: (input: ResolveEvidenceV2Input) => void | Promise<void>;
  onToast?: PracticeV2Toast;
}

export function QuestionDetailDrawer({
  client,
  open,
  detail,
  loading,
  error,
  returnFocusKey,
  onClose,
  onRefresh,
  onEditingChange,
  onArchiveChanged,
  onOpenFocus,
  onOpenEvidence,
  onToast
}: QuestionDetailDrawerProps): ReactElement | null {
  const drawerRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const returnFocusKeyRef = useRef(returnFocusKey);
  const onEditingChangeRef = useRef(onEditingChange);
  returnFocusKeyRef.current = returnFocusKey;
  onEditingChangeRef.current = onEditingChange;

  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resolvedEvidence, setResolvedEvidence] = useState<EvidenceResolutionV2 | null>(null);
  const [evidenceBusy, setEvidenceBusy] = useState(false);
  const [archivedOverride, setArchivedOverride] = useState<boolean | undefined>(undefined);

  const questionId = detail?.question.id ?? null;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    drawerRef.current?.focus();
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected !== false && typeof opener.focus === 'function') {
        opener.focus();
        return;
      }
      const key = returnFocusKeyRef.current;
      if (!key) return;
      const candidates = document.querySelectorAll<HTMLElement>('[data-focus-key]');
      for (const candidate of Array.from(candidates)) {
        if (candidate.dataset.focusKey === key) {
          candidate.focus();
          break;
        }
      }
    };
  }, [open]);

  useEffect(() => {
    onEditingChangeRef.current?.(editing);
    return () => {
      if (editing) onEditingChangeRef.current?.(false);
    };
  }, [editing]);

  useEffect(() => {
    setNoteOpen(false);
    setNoteDraft('');
    setNoteError(null);
    setEditing(false);
    setEditDraft(null);
    setEditError(null);
    setActionError(null);
    setResolvedEvidence(null);
    setArchivedOverride(undefined);
  }, [questionId]);

  if (!open) return null;

  const evidence = resolvedEvidence ?? detail?.evidence ?? null;
  const isArchived = archivedOverride ?? Boolean(detail?.meta.archivedAt);
  const timeline = detail ? buildQuestionTimeline(detail) : [];

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (editing) {
        setEditing(false);
        setEditDraft(null);
        setEditError(null);
        return;
      }
      if (noteOpen) {
        setNoteOpen(false);
        setNoteDraft('');
        setNoteError(null);
        return;
      }
      onClose();
      return;
    }
    if (event.key !== 'Tab' || typeof document === 'undefined') return;
    const root = drawerRef.current;
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (element) => element.tabIndex !== -1
    );
    if (focusable.length === 0) {
      event.preventDefault();
      root.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey) {
      if (document.activeElement === first || document.activeElement === root) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const beginNote = (): void => {
    setNoteOpen(true);
    setNoteError(null);
    setEditing(false);
    setEditDraft(null);
  };

  const submitNote = async (): Promise<void> => {
    const note = noteDraft.trim();
    if (!detail || !note || noteSaving) return;
    setNoteSaving(true);
    setNoteError(null);
    try {
      const result = await client.appendQuestionNoteV2({
        questionId: detail.question.id,
        note,
        requestId: `note:${detail.question.id}:${Date.now()}`
      });
      if (!result.ok) {
        setNoteError(result.error.message);
        return;
      }
      setNoteDraft('');
      setNoteOpen(false);
      onToast?.('success', '已追加复盘');
      await onRefresh();
    } catch (caught) {
      setNoteError(caught instanceof Error ? caught.message : '追加复盘失败');
    } finally {
      setNoteSaving(false);
    }
  };

  const beginEdit = (): void => {
    if (!detail) return;
    setEditDraft({
      subject: detail.question.subject,
      type: detail.question.type,
      stem: detail.question.stem,
      optionsText: detail.question.options.join('\n'),
      answer: detail.question.answer,
      analysis: detail.question.analysis,
      initialRootCause: detail.meta.initialRootCause ?? ''
    });
    setEditError(null);
    setEditing(true);
    setNoteOpen(false);
  };

  const cancelEdit = (): void => {
    setEditing(false);
    setEditDraft(null);
    setEditError(null);
  };

  const updateEditDraft = (patch: Partial<EditDraft>): void => {
    setEditDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const submitEdit = async (): Promise<void> => {
    if (!detail || !editDraft || editSaving) return;
    const subject = editDraft.subject.trim() || '未分类';
    const stem = editDraft.stem.trim();
    const options = parseOptionsText(editDraft.optionsText);
    if (!stem) {
      setEditError('题干不能为空');
      return;
    }
    if (isChoiceType(editDraft.type) && options.length < 2) {
      setEditError('选择题至少需要两个选项');
      return;
    }
    const input: UpdateQuestionV2Input = {
      id: detail.question.id,
      expectedRevision: detail.question.revision,
      subject,
      type: editDraft.type,
      stem,
      options: isChoiceType(editDraft.type) ? options : [],
      answer: editDraft.answer.trim(),
      analysis: editDraft.analysis.trim(),
      initialRootCause: editDraft.initialRootCause || null,
      requestId: `edit:${detail.question.id}:${detail.question.revision}:${Date.now()}`
    };
    setEditSaving(true);
    setEditError(null);
    try {
      const result = await client.updateQuestionV2(input);
      if (!result.ok) {
        setEditError(result.error.message);
        return;
      }
      setEditing(false);
      setEditDraft(null);
      onToast?.('success', '题目已更新');
      await onRefresh();
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : '保存修改失败');
    } finally {
      setEditSaving(false);
    }
  };

  const handleEvidence = async (): Promise<void> => {
    if (!detail || evidenceBusy) return;
    setEvidenceBusy(true);
    setActionError(null);
    try {
      const result = await client.resolveEvidenceV2({ questionId: detail.question.id });
      if (!result.ok) {
        setActionError(result.error.message);
        return;
      }
      setResolvedEvidence(result.data);
      const resolution = result.data;
      if (resolution.status === 'ready' || resolution.status === 'partial') {
        if (onOpenEvidence) {
          await onOpenEvidence({ questionId: detail.question.id });
        } else {
          onToast?.(
            'info',
            `${resolution.displayLabel}${resolution.displayDetail ? ` · ${resolution.displayDetail}` : ''}`
          );
        }
        return;
      }
      onToast?.('info', resolution.reason || resolution.displayDetail || '来源暂时不可用');
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : '来源定位失败');
    } finally {
      setEvidenceBusy(false);
    }
  };

  const handleStartSingle = async (): Promise<void> => {
    if (!detail || startBusy || isArchived) return;
    setStartBusy(true);
    setActionError(null);
    try {
      const result = await client.startSessionV2({
        mode: 'single',
        questionId: detail.question.id
      });
      if (!result.ok) {
        setActionError(result.error.message);
        return;
      }
      if (onOpenFocus) {
        onOpenFocus(result.data.paper.id);
      } else {
        onToast?.('success', '已创建单题练习');
        await onRefresh();
      }
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : '创建练习失败');
    } finally {
      setStartBusy(false);
    }
  };

  const handleArchiveToggle = async (): Promise<void> => {
    if (!detail || archiveBusy) return;
    const nextArchived = !isArchived;
    setArchiveBusy(true);
    setActionError(null);
    try {
      const result = await client.archiveQuestionV2({
        questionId: detail.question.id,
        archived: nextArchived
      });
      if (!result.ok) {
        setActionError(result.error.message);
        return;
      }
      setArchivedOverride(result.data.archivedAt !== null);
      onArchiveChanged?.(detail.question.id, result.data.archived);
      onToast?.(
        'success',
        result.data.archived ? '已归档：从新版移除，原版仍可见' : '已恢复到新版错题库'
      );
      await onRefresh();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : '归档操作失败');
    } finally {
      setArchiveBusy(false);
    }
  };

  const renderEvidenceCard = (): ReactElement | null => {
    if (!evidence) return null;
    const jumpable = evidence.status === 'ready' || evidence.status === 'partial';
    return (
      <div
        className="practice-v2__evidence-card"
        data-status={evidence.status}
        data-testid="practice-v2-evidence-card"
      >
        <div className="practice-v2__evidence-main">
          <span className="practice-v2__evidence-label">
            {evidence.displayLabel || '未关联来源'}
          </span>
          <span className="practice-v2__evidence-detail">
            {evidence.target ? getPracticeEvidenceKindLabel(evidence.target.kind) : '来源'}
            {evidence.displayDetail ? ` · ${evidence.displayDetail}` : ''}
            {evidence.reason ? ` · ${evidence.reason}` : ''}
          </span>
        </div>
        <button
          className="practice-v2__btn practice-v2__btn--small"
          type="button"
          onClick={() => void handleEvidence()}
          disabled={evidenceBusy}
          data-testid="practice-v2-evidence-jump"
        >
          {evidenceBusy ? '定位中…' : jumpable ? '回到来源' : '重新检查'}
        </button>
      </div>
    );
  };

  const renderQuestionContent = (): ReactElement | null => {
    if (!detail) return null;
    if (editing && editDraft) {
      return (
        <div className="practice-v2__drawer-section">
          <div className="practice-v2__drawer-section-title">行内编辑</div>
          <div className="practice-v2__edit-grid">
            <label className="practice-v2__field">
              <span className="practice-v2__field-label">学科</span>
              <input
                className="practice-v2__input"
                value={editDraft.subject}
                onChange={(event) => updateEditDraft({ subject: event.target.value })}
                aria-label="编辑学科"
              />
            </label>
            <label className="practice-v2__field">
              <span className="practice-v2__field-label">题型</span>
              <select
                className="practice-v2__select"
                value={editDraft.type}
                onChange={(event) => updateEditDraft({ type: event.target.value as QuestionType })}
                aria-label="编辑题型"
              >
                {(Object.keys(PRACTICE_V2_TYPE_LABELS) as QuestionType[]).map((type) => (
                  <option key={type} value={type}>
                    {PRACTICE_V2_TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
            </label>
            <label className="practice-v2__field practice-v2__field--full">
              <span className="practice-v2__field-label">题干</span>
              <textarea
                className="practice-v2__textarea"
                value={editDraft.stem}
                onChange={(event) => updateEditDraft({ stem: event.target.value })}
                aria-label="编辑题干"
              />
            </label>
            {isChoiceType(editDraft.type) ? (
              <label className="practice-v2__field practice-v2__field--full">
                <span className="practice-v2__field-label">选项（每行一个）</span>
                <textarea
                  className="practice-v2__textarea"
                  value={editDraft.optionsText}
                  onChange={(event) => updateEditDraft({ optionsText: event.target.value })}
                  aria-label="编辑选项"
                />
              </label>
            ) : null}
            <label className="practice-v2__field practice-v2__field--full">
              <span className="practice-v2__field-label">参考答案</span>
              <textarea
                className="practice-v2__textarea"
                value={editDraft.answer}
                onChange={(event) => updateEditDraft({ answer: event.target.value })}
                aria-label="编辑参考答案"
              />
            </label>
            <label className="practice-v2__field practice-v2__field--full">
              <span className="practice-v2__field-label">解析</span>
              <textarea
                className="practice-v2__textarea"
                value={editDraft.analysis}
                onChange={(event) => updateEditDraft({ analysis: event.target.value })}
                aria-label="编辑解析"
              />
            </label>
            <label className="practice-v2__field practice-v2__field--full">
              <span className="practice-v2__field-label">初始错因</span>
              <select
                className="practice-v2__select"
                value={editDraft.initialRootCause}
                onChange={(event) =>
                  updateEditDraft({
                    initialRootCause: event.target.value as RootCauseV2 | ''
                  })
                }
                aria-label="编辑初始错因"
              >
                <option value="">未标注</option>
                {ROOT_CAUSES_V2.map((cause) => (
                  <option key={cause} value={cause}>
                    {ROOT_CAUSE_LABELS_V2[cause]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {editError ? (
            <div className="practice-v2__error-text" role="alert">
              {editError}
            </div>
          ) : null}
          <div className="practice-v2__modal-actions">
            <button
              className="practice-v2__btn"
              type="button"
              onClick={cancelEdit}
              disabled={editSaving}
            >
              取消
            </button>
            <button
              className="practice-v2__btn practice-v2__btn--primary practice-v2__btn--fixed-edit-save"
              type="button"
              onClick={() => void submitEdit()}
              disabled={editSaving}
              aria-busy={editSaving}
            >
              {editSaving ? '保存中…' : '保存修改'}
            </button>
          </div>
        </div>
      );
    }

    return (
      <>
        <div className="practice-v2__drawer-section" data-testid="practice-v2-question-card">
          <div className="practice-v2__meta-row">
            <span className="practice-v2__chip practice-v2__chip--brand">
              {PRACTICE_V2_TYPE_LABELS[detail.question.type]}
            </span>
            <span className="practice-v2__chip">{detail.question.subject}</span>
            {detail.question.module ? (
              <span className="practice-v2__chip">{detail.question.module}</span>
            ) : null}
            {detail.question.topic ? (
              <span className="practice-v2__chip">{detail.question.topic}</span>
            ) : null}
            {isArchived ? <span className="practice-v2__chip">已归档</span> : null}
          </div>
          <div className="practice-v2__stem">{detail.question.stem}</div>
          {detail.question.imageUrl ? (
            <img
              className="practice-v2__question-image"
              src={detail.question.imageUrl}
              alt="题目附图"
            />
          ) : null}
          {detail.question.options.length > 0 ? (
            <ol className="practice-v2__option-list">
              {detail.question.options.map((option, index) => (
                <li key={`${index}:${option}`} className="practice-v2__option-item">
                  <span className="practice-v2__option-code">
                    {String.fromCharCode(65 + index)}.
                  </span>
                  <span>{option}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>

        <details className="practice-v2__answer" data-testid="practice-v2-answer">
          <summary>
            <span>参考答案</span>
            <span className="practice-v2__answer-toggle">展开</span>
          </summary>
          <div className="practice-v2__answer-body">
            <div>{detail.question.answer || '未填写参考答案'}</div>
            {detail.question.analysis ? (
              <div className="practice-v2__answer-analysis">{detail.question.analysis}</div>
            ) : null}
          </div>
        </details>
      </>
    );
  };

  const renderTimelineEntry = (entry: QuestionTimelineEntry): ReactElement => {
    if (entry.kind === 'note') {
      return (
        <article key={entry.id} className="practice-v2__timeline-item">
          <div className="practice-v2__timeline-head">
            <span>追加复盘</span>
            <time className="practice-v2__timeline-time">{formatPracticeDateTime(entry.at)}</time>
          </div>
          <div className="practice-v2__timeline-body">{entry.note.note}</div>
        </article>
      );
    }
    if (entry.kind === 'revision') {
      const fields = entry.revision.changedFields.length
        ? entry.revision.changedFields.join('、')
        : '无字段变化';
      return (
        <article key={entry.id} className="practice-v2__timeline-item">
          <div className="practice-v2__timeline-head">
            <span>题目修订 · v{entry.revision.revision}</span>
            <time className="practice-v2__timeline-time">{formatPracticeDateTime(entry.at)}</time>
          </div>
          <div className="practice-v2__timeline-body">
            <div>变更字段：{fields}</div>
            {entry.revision.snapshot ? (
              <details className="practice-v2__revision-snapshot">
                <summary>查看该版本快照</summary>
                <div>题干：{entry.revision.snapshot.stem}</div>
                <div>参考答案：{entry.revision.snapshot.answer || '未填写'}</div>
              </details>
            ) : null}
          </div>
        </article>
      );
    }
    if (entry.kind === 'correction') {
      const { correction } = entry;
      return (
        <article key={entry.id} className="practice-v2__timeline-item">
          <div className="practice-v2__timeline-head">
            <span>判分纠错</span>
            <time className="practice-v2__timeline-time">{formatPracticeDateTime(entry.at)}</time>
          </div>
          <div className="practice-v2__timeline-body">
            {correction.previousCorrect ? '正确' : '错误'} →{' '}
            {correction.newCorrect ? '正确' : '错误'}
            {correction.reason ? ` · ${correction.reason}` : ''}
          </div>
        </article>
      );
    }

    const { attempt, reflection, corrections } = entry;
    const rootCauses = reflection?.rootCauses ?? [];
    return (
      <article key={entry.id} className="practice-v2__timeline-item">
        <div className="practice-v2__timeline-head">
          <span>作答记录</span>
          <time className="practice-v2__timeline-time">{formatPracticeDateTime(entry.at)}</time>
        </div>
        <div className="practice-v2__timeline-body">
          <div className="practice-v2__meta-row">
            <span className="practice-v2__chip">原判 {attempt.isCorrect ? '正确' : '错误'}</span>
            <span className="practice-v2__chip">
              生效 {attempt.effectiveCorrect ? '正确' : '错误'}
            </span>
            <span className="practice-v2__chip">用时 {attempt.activeSeconds}s</span>
            {reflection ? (
              <span className="practice-v2__chip">
                自评 {reflection.recallGrade} ·{' '}
                {PRACTICE_V2_RECALL_GRADE_LABELS[reflection.recallGrade]}
              </span>
            ) : null}
            {reflection?.effectiveHesitant ? (
              <span className="practice-v2__chip practice-v2__chip--warm">犹豫</span>
            ) : null}
          </div>
          {attempt.userAnswer ? <div>作答：{attempt.userAnswer}</div> : null}
          {reflection?.scratchpadText ? <div>草稿：{reflection.scratchpadText}</div> : null}
          {reflection?.reflectionNote ? <div>复盘：{reflection.reflectionNote}</div> : null}
          {rootCauses.length > 0 ? (
            <div className="practice-v2__meta-row">
              {rootCauses.map((cause) => (
                <span key={cause} className="practice-v2__chip">
                  {ROOT_CAUSE_LABELS_V2[cause]}
                </span>
              ))}
            </div>
          ) : null}
          {reflection?.processTags.length ? (
            <div>
              过程：{reflection.processTags.map((tag) => PROCESS_TAG_LABELS[tag]).join('、')}
            </div>
          ) : null}
          {corrections.map((correction) => (
            <div key={correction.id} className="practice-v2__timeline-correction">
              纠错：{correction.previousCorrect ? '正确' : '错误'} →{' '}
              {correction.newCorrect ? '正确' : '错误'}
              {correction.reason ? ` · ${correction.reason}` : ''} ·{' '}
              {formatPracticeDateTime(correction.createdAt)}
            </div>
          ))}
        </div>
      </article>
    );
  };

  return (
    <div className="practice-v2__drawer-layer" data-testid="practice-v2-drawer-layer">
      <button
        className="practice-v2__drawer-veil"
        type="button"
        aria-label="关闭题目详情"
        onClick={onClose}
        data-testid="practice-v2-drawer-veil"
      />
      <aside
        ref={drawerRef}
        className="practice-v2__drawer"
        role="dialog"
        aria-modal="true"
        aria-label="题目详情"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid={PRACTICE_V2_TEST_IDS.drawer}
      >
        <header className="practice-v2__drawer-head">
          <div>
            <h2 className="practice-v2__drawer-title">题目详情</h2>
            <p className="practice-v2__drawer-subtitle">
              {detail
                ? `${detail.question.subject} · ${PRACTICE_V2_TYPE_LABELS[detail.question.type]}`
                : loading
                  ? '正在载入…'
                  : '题目不可用'}
            </p>
          </div>
          <div className="practice-v2__drawer-tools">
            <button
              className="practice-v2__btn practice-v2__btn--small"
              type="button"
              onClick={() => {
                if (noteOpen) {
                  setNoteOpen(false);
                  setNoteError(null);
                } else {
                  beginNote();
                }
              }}
              disabled={!detail || editing}
              data-testid="practice-v2-append-note-open"
            >
              + 追加一句复盘
            </button>
            <button
              className="practice-v2__icon-btn"
              type="button"
              aria-label="关闭题目详情"
              onClick={onClose}
              data-testid="practice-v2-drawer-close"
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </header>

        {isArchived ? (
          <div className="practice-v2__drawer-banner" data-testid="practice-v2-archived-banner">
            <span>已归档：从新版练习移除，原版仍可见。</span>
            <button
              className="practice-v2__btn practice-v2__btn--small"
              type="button"
              onClick={() => void handleArchiveToggle()}
              disabled={archiveBusy}
            >
              恢复
            </button>
          </div>
        ) : null}

        {noteOpen && detail ? (
          <div className="practice-v2__note-composer">
            <textarea
              className="practice-v2__textarea"
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
              placeholder="写下一句新的复盘，不会覆盖历史记录…"
              aria-label="追加一句复盘"
              rows={2}
              data-testid="practice-v2-append-note-input"
            />
            {noteError ? (
              <div className="practice-v2__error-text" role="alert">
                {noteError}
              </div>
            ) : null}
            <div className="practice-v2__modal-actions">
              <button
                className="practice-v2__btn practice-v2__btn--small"
                type="button"
                onClick={() => {
                  setNoteOpen(false);
                  setNoteDraft('');
                  setNoteError(null);
                }}
                disabled={noteSaving}
              >
                取消
              </button>
              <button
                className="practice-v2__btn practice-v2__btn--small practice-v2__btn--primary practice-v2__btn--fixed-note"
                type="button"
                onClick={() => void submitNote()}
                disabled={noteSaving || !noteDraft.trim()}
                aria-busy={noteSaving}
                data-testid="practice-v2-append-note-submit"
              >
                {noteSaving ? '追加中…' : '追加复盘'}
              </button>
            </div>
          </div>
        ) : null}

        <div className="practice-v2__drawer-body">
          {loading && detail ? (
            <div className="practice-v2__inline-status">正在刷新题目详情…</div>
          ) : null}
          {error && !detail ? (
            <div className="practice-v2__empty" role="alert">
              <div>{error}</div>
              <button className="practice-v2__btn" type="button" onClick={() => void onRefresh()}>
                重试
              </button>
            </div>
          ) : null}
          {!detail && !error ? (
            <div className="practice-v2__empty">
              <div>{loading ? '正在载入题目详情…' : '未选择题目'}</div>
            </div>
          ) : null}
          {detail ? (
            <>
              {renderEvidenceCard()}
              {renderQuestionContent()}
              <section className="practice-v2__drawer-section" data-testid="practice-v2-timeline">
                <div className="practice-v2__drawer-section-title">
                  复盘、纠错与修订历史（{timeline.length}）
                </div>
                {timeline.length > 0 ? (
                  <div className="practice-v2__timeline">
                    {timeline.map((entry) => renderTimelineEntry(entry))}
                  </div>
                ) : (
                  <div className="practice-v2__empty practice-v2__empty--compact">
                    暂无复盘、纠错或修订记录
                  </div>
                )}
              </section>
              {actionError ? (
                <div className="practice-v2__error-text" role="alert">
                  {actionError}
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        {detail ? (
          <footer className="practice-v2__drawer-foot">
            <div className="practice-v2__drawer-foot-main">
              <button
                className="practice-v2__btn practice-v2__btn--primary practice-v2__btn--fixed-practice"
                type="button"
                onClick={() => void handleStartSingle()}
                disabled={startBusy || isArchived}
                title={isArchived ? '归档题请先恢复' : undefined}
                aria-busy={startBusy}
                data-testid="practice-v2-single-practice"
              >
                {startBusy ? '创建中…' : '单题开练'}
              </button>
              <span className="practice-v2__drawer-foot-hint">归档仅从新版移除，原版仍可见</span>
            </div>
            <div className="practice-v2__drawer-foot-actions">
              {!editing ? (
                <button
                  className="practice-v2__btn"
                  type="button"
                  onClick={beginEdit}
                  disabled={archiveBusy || startBusy}
                  data-testid="practice-v2-edit-question"
                >
                  编辑
                </button>
              ) : null}
              <button
                className="practice-v2__btn practice-v2__btn--fixed-archive"
                type="button"
                onClick={() => void handleArchiveToggle()}
                disabled={archiveBusy || startBusy}
                title="从新版移除，原版仍可见"
                aria-busy={archiveBusy}
                data-testid="practice-v2-archive-toggle"
              >
                {archiveBusy ? '处理中…' : isArchived ? '撤销归档' : '归档'}
              </button>
            </div>
          </footer>
        ) : null}
      </aside>
    </div>
  );
}

import { desktopSystemLabels } from '../../../../../shared/shortcutLabels';
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from 'react';
import {
  ROOT_CAUSES_V2,
  ROOT_CAUSE_LABELS_V2,
  type CreateQuestionV2Input,
  type EvidenceTargetV2,
  type QuestionRecord,
  type QuestionType,
  type RootCauseV2
} from '../../../../../shared/practiceV2';
import { CloseIcon } from '../../../ui/Icons';
import { PRACTICE_V2_TEST_IDS, type PracticeV2Client } from '../ports';
import {
  PRACTICE_V2_TYPE_LABELS,
  formatPracticeSourceLabel,
  type PracticeV2Toast
} from './QuestionDetailDrawer';

export const CAPTURE_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface CaptureImageLike {
  name?: string;
  type: string;
  size: number;
}

export interface ClipboardImageSource {
  items?: ArrayLike<{
    kind?: string;
    type?: string;
    getAsFile?: () => File | null;
  }> | null;
  files?: ArrayLike<File> | null;
}

export function validateCaptureImage(file: CaptureImageLike): string | null {
  const type = file.type.toLowerCase();
  if (type !== 'image/png' && type !== 'image/jpeg') {
    return '仅支持 PNG 或 JPEG 图片';
  }
  if (file.size <= 0) return '图片文件为空';
  if (file.size > CAPTURE_MAX_IMAGE_BYTES) return '图片不能超过 8 MiB';
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x4000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    chunks.push(String.fromCharCode(...Array.from(chunk)));
  }
  return btoa(chunks.join(''));
}

export function findClipboardImage(source: ClipboardImageSource | null | undefined): File | null {
  if (!source) return null;
  if (source.items) {
    for (let index = 0; index < source.items.length; index += 1) {
      const item = source.items[index];
      if (!item || item.kind !== 'file') continue;
      const declaredImage = typeof item.type === 'string' && item.type.startsWith('image/');
      const file = item.getAsFile?.() ?? null;
      if (file && (declaredImage || file.type.startsWith('image/'))) return file;
    }
  }
  if (source.files) {
    for (let index = 0; index < source.files.length; index += 1) {
      const file = source.files[index];
      if (file && file.type.startsWith('image/')) return file;
    }
  }
  return null;
}

function findDroppedImage(files: ArrayLike<File> | null | undefined): File | null {
  if (!files) return null;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (!file) continue;
    if (file.type.startsWith('image/') || /\.(png|jpe?g)$/i.test(file.name)) return file;
  }
  return null;
}

function createPreviewUrl(file: File): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  try {
    return URL.createObjectURL(file);
  } catch {
    return null;
  }
}

function revokePreviewUrl(url: string | null): void {
  if (!url) return;
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  URL.revokeObjectURL(url);
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

const QUESTION_TYPES: readonly QuestionType[] = ['essay', 'single', 'multi', 'blank'];
const CHOICE_TYPES: readonly QuestionType[] = ['single', 'multi'];
const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

function isChoiceType(type: QuestionType): boolean {
  return CHOICE_TYPES.includes(type);
}

interface ImageAttachment {
  file: File;
  previewUrl: string | null;
  mimeType: 'image/png' | 'image/jpeg';
  name: string;
  size: number;
}

export interface FastCaptureModalProps {
  client: PracticeV2Client;
  open: boolean;
  onClose: () => void;
  onSaved?: (question: QuestionRecord, mode: 'close' | 'continue') => void;
  suggestedEvidence?: EvidenceTargetV2 | null;
  onToast?: PracticeV2Toast;
}

type SaveMode = 'idle' | 'close' | 'continue';

function FastCaptureDialog({
  client,
  onClose,
  onSaved,
  suggestedEvidence,
  onToast
}: Omit<FastCaptureModalProps, 'open'>): ReactElement {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const stemRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [subject, setSubject] = useState('未分类');
  const [type, setType] = useState<QuestionType>('essay');
  const [stem, setStem] = useState('');
  const [answer, setAnswer] = useState('');
  const [analysis, setAnalysis] = useState('');
  const [options, setOptions] = useState<string[]>(['', '']);
  const [rootCause, setRootCause] = useState<RootCauseV2 | ''>('');
  const [attachEvidence, setAttachEvidence] = useState(false);
  const [attachment, setAttachment] = useState<ImageAttachment | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [saveMode, setSaveMode] = useState<SaveMode>('idle');

  const busy = saveMode !== 'idle';

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    stemRef.current?.focus();
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected !== false && typeof opener.focus === 'function') {
        opener.focus();
      }
      if (previewUrlRef.current) {
        revokePreviewUrl(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);

  const clearAttachment = (): void => {
    if (previewUrlRef.current) {
      revokePreviewUrl(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setAttachment(null);
    setImageError(null);
  };

  const acceptImageFile = (file: File): void => {
    const validationError = validateCaptureImage(file);
    if (validationError) {
      setImageError(validationError);
      return;
    }
    if (previewUrlRef.current) {
      revokePreviewUrl(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    const previewUrl = createPreviewUrl(file);
    previewUrlRef.current = previewUrl;
    setAttachment({
      file,
      previewUrl,
      mimeType: file.type.toLowerCase() as 'image/png' | 'image/jpeg',
      name: file.name || 'clipboard-image',
      size: file.size
    });
    setImageError(null);
    setFormError(null);
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLDivElement>): void => {
    if (busy) return;
    const image = findClipboardImage(event.clipboardData as unknown as ClipboardImageSource | null);
    if (!image) return;
    event.preventDefault();
    acceptImageFile(image);
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (busy) return;
    event.preventDefault();
    setDragOver(true);
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (event.currentTarget === event.target) setDragOver(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragOver(false);
    if (busy) return;
    const files = event.dataTransfer?.files;
    const image = findDroppedImage(files);
    if (!image) {
      if (files && files.length > 0) setImageError('仅支持 PNG 或 JPEG 图片');
      return;
    }
    acceptImageFile(image);
  };

  const updateOption = (index: number, value: string): void => {
    setOptions((current) => current.map((item, itemIndex) => (itemIndex === index ? value : item)));
  };

  const addOption = (): void => {
    setOptions((current) => (current.length >= 8 ? current : [...current, '']));
  };

  const removeOption = (index: number): void => {
    setOptions((current) =>
      current.length <= 2 ? current : current.filter((_, itemIndex) => itemIndex !== index)
    );
  };

  const save = async (mode: Exclude<SaveMode, 'idle'>): Promise<void> => {
    if (busy) return;
    const trimmedStem = stem.trim();
    const trimmedSubject = subject.trim() || '未分类';
    const cleanOptions = options.map((option) => option.trim()).filter(Boolean);
    if (!trimmedStem) {
      setFormError('请填写题干');
      stemRef.current?.focus();
      return;
    }
    if (isChoiceType(type) && cleanOptions.length < 2) {
      setFormError('选择题至少需要两个选项');
      return;
    }

    setFormError(null);
    setSaveMode(mode);
    try {
      let uploadId: string | null = null;
      if (attachment) {
        const imageBase64 = await fileToBase64(attachment.file);
        const staged = await client.stagePrivateImageV2({
          imageBase64,
          mimeType: attachment.mimeType
        });
        if (!staged.ok) {
          setFormError(staged.error.message);
          setSaveMode('idle');
          return;
        }
        uploadId = staged.data.uploadId;
      }

      const input: CreateQuestionV2Input = {
        subject: trimmedSubject,
        type,
        stem: trimmedStem,
        options: isChoiceType(type) ? cleanOptions : [],
        answer: answer.trim(),
        analysis: analysis.trim(),
        initialRootCause: rootCause || null,
        evidence: attachEvidence && suggestedEvidence ? suggestedEvidence : null
      };
      const created = await client.createQuestionV2(input);
      if (!created.ok) {
        setFormError(created.error.message);
        setSaveMode('idle');
        return;
      }

      if (uploadId) {
        const committed = await client.commitPrivateImageV2({
          uploadId,
          questionId: created.data.question.id,
          slot: 'stem'
        });
        if (!committed.ok) {
          onToast?.('error', `题目已保存，但图片绑定失败：${committed.error.message}`);
        }
      }

      onSaved?.(created.data.question, mode);
      if (mode === 'continue') {
        setStem('');
        setAnswer('');
        setAnalysis('');
        setOptions(['', '']);
        setRootCause('');
        setAttachEvidence(false);
        clearAttachment();
        setFormError(null);
        setSaveMode('idle');
        onToast?.('success', '已保存，可继续录入下一题');
        stemRef.current?.focus();
        return;
      }

      clearAttachment();
      setSaveMode('idle');
      onToast?.('success', '错题已录入');
      onClose();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : '保存失败，请稍后重试');
      setSaveMode('idle');
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      if (busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void save(event.shiftKey ? 'continue' : 'close');
      return;
    }
    if (event.key !== 'Tab' || typeof document === 'undefined') return;
    const root = dialogRef.current;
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

  const handleSubmit = (event: ReactFormEvent<HTMLFormElement>): void => {
    event.preventDefault();
  };

  return (
    <div
      className="practice-v2__veil"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="practice-v2__modal practice-v2__modal--capture"
        role="dialog"
        aria-modal="true"
        aria-labelledby="practice-v2-capture-title"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-testid={PRACTICE_V2_TEST_IDS.captureModal}
      >
        <header className="practice-v2__modal-head">
          <div>
            <h2 id="practice-v2-capture-title" className="practice-v2__modal-title">
              快速录入错题
            </h2>
            <p className="practice-v2__modal-subtitle">
              题干与参考答案优先 · 当前输入区 {desktopSystemLabels().paste} 可贴 PNG/JPEG 截图
            </p>
          </div>
          <button
            className="practice-v2__icon-btn"
            type="button"
            aria-label="关闭快速录入"
            onClick={onClose}
            disabled={busy}
            data-testid="practice-v2-capture-close"
          >
            <CloseIcon size={15} />
          </button>
        </header>

        <form className="practice-v2__modal-body" onSubmit={handleSubmit}>
          <div className="practice-v2__capture-grid">
            <label className="practice-v2__field">
              <span className="practice-v2__field-label">题干</span>
              <textarea
                ref={stemRef}
                className="practice-v2__textarea practice-v2__textarea--stem"
                value={stem}
                onChange={(event) => setStem(event.target.value)}
                placeholder="输入题干，可直接粘贴截图…"
                aria-label="题干"
                data-testid="practice-v2-capture-stem"
              />
            </label>
            <label className="practice-v2__field">
              <span className="practice-v2__field-label">参考答案</span>
              <textarea
                className="practice-v2__textarea practice-v2__textarea--answer"
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                placeholder="填写参考答案，可稍后补充…"
                aria-label="参考答案"
                data-testid="practice-v2-capture-answer"
              />
            </label>
          </div>

          <div className="practice-v2__capture-row">
            <label className="practice-v2__field practice-v2__field--subject">
              <span className="practice-v2__field-label">学科</span>
              <input
                className="practice-v2__input"
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                placeholder="未分类"
                aria-label="学科"
                data-testid="practice-v2-capture-subject"
              />
            </label>
            <div className="practice-v2__field">
              <span className="practice-v2__field-label">题型</span>
              <div className="practice-v2__type-tabs" role="group" aria-label="题型">
                {QUESTION_TYPES.map((option) => (
                  <button
                    key={option}
                    className="practice-v2__type-tab"
                    type="button"
                    aria-pressed={type === option}
                    onClick={() => setType(option)}
                    data-testid={`practice-v2-capture-type-${option}`}
                  >
                    {PRACTICE_V2_TYPE_LABELS[option]}
                  </button>
                ))}
              </div>
            </div>
            <label className="practice-v2__field">
              <span className="practice-v2__field-label">初始错因（可选）</span>
              <select
                className="practice-v2__select"
                value={rootCause}
                onChange={(event) => setRootCause(event.target.value as RootCauseV2 | '')}
                aria-label="初始错因"
                data-testid="practice-v2-capture-root-cause"
              >
                <option value="">不标注</option>
                {ROOT_CAUSES_V2.map((cause) => (
                  <option key={cause} value={cause}>
                    {ROOT_CAUSE_LABELS_V2[cause]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {isChoiceType(type) ? (
            <div className="practice-v2__options" data-testid="practice-v2-capture-options">
              <div className="practice-v2__field-label">选项</div>
              {options.map((option, index) => {
                const code = String.fromCharCode(65 + index);
                return (
                  <div key={index} className="practice-v2__option-row">
                    <span className="practice-v2__option-code">{code}.</span>
                    <input
                      className="practice-v2__input"
                      value={option}
                      onChange={(event) => updateOption(index, event.target.value)}
                      aria-label={`选项 ${code}`}
                      placeholder={`选项 ${code}`}
                    />
                    <button
                      className="practice-v2__icon-btn"
                      type="button"
                      aria-label={`删除选项 ${code}`}
                      onClick={() => removeOption(index)}
                      disabled={options.length <= 2}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </div>
                );
              })}
              <button
                className="practice-v2__btn practice-v2__btn--small"
                type="button"
                onClick={addOption}
                disabled={options.length >= 8}
              >
                添加选项
              </button>
            </div>
          ) : null}

          <label className="practice-v2__field">
            <span className="practice-v2__field-label">解析（可选）</span>
            <textarea
              className="practice-v2__textarea"
              value={analysis}
              onChange={(event) => setAnalysis(event.target.value)}
              placeholder="补充思路、公式或易错点…"
              aria-label="解析"
              rows={2}
            />
          </label>

          {suggestedEvidence ? (
            <label className="practice-v2__switch-row">
              <span>关联当前来源：{formatPracticeSourceLabel(suggestedEvidence)}</span>
              <input
                type="checkbox"
                checked={attachEvidence}
                onChange={(event) => setAttachEvidence(event.target.checked)}
                aria-label="关联当前来源"
              />
            </label>
          ) : null}

          <div
            className={`practice-v2__dropzone${dragOver ? ' is-dragover' : ''}`}
            data-testid="practice-v2-capture-dropzone"
          >
            <div className="practice-v2__dropzone-copy">
              <strong>题目图片（可选）</strong>
              <span>拖入 PNG/JPEG，或在输入区按 Cmd+V 粘贴截图（≤ 8 MiB）</span>
            </div>
            <label className="practice-v2__btn practice-v2__btn--small">
              选择图片
              <input
                ref={fileInputRef}
                className="practice-v2__sr-input"
                type="file"
                accept="image/png,image/jpeg"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) acceptImageFile(file);
                }}
              />
            </label>
            {attachment ? (
              <div className="practice-v2__image-preview" data-testid="practice-v2-image-preview">
                {attachment.previewUrl ? (
                  <img src={attachment.previewUrl} alt="待保存的题目图片预览" />
                ) : null}
                <div className="practice-v2__image-meta">
                  <div>{attachment.name}</div>
                  <div>
                    {attachment.mimeType === 'image/png' ? 'PNG' : 'JPEG'} ·{' '}
                    {Math.max(1, Math.round(attachment.size / 1024))} KiB
                  </div>
                </div>
                <button
                  className="practice-v2__icon-btn"
                  type="button"
                  aria-label="移除题目图片"
                  onClick={clearAttachment}
                  data-testid="practice-v2-image-remove"
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            ) : null}
          </div>

          {imageError ? (
            <div
              className="practice-v2__error-text"
              role="alert"
              data-testid="practice-v2-image-error"
            >
              {imageError}
            </div>
          ) : null}
          {formError ? (
            <div
              className="practice-v2__error-text"
              role="alert"
              data-testid="practice-v2-capture-error"
            >
              {formError}
            </div>
          ) : null}
        </form>

        <footer className="practice-v2__modal-foot">
          <span className="practice-v2__hint-row">{desktopSystemLabels().save} 保存 · {desktopSystemLabels().saveContinue} 保存并继续</span>
          <div className="practice-v2__modal-actions">
            <button className="practice-v2__btn" type="button" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button
              className="practice-v2__btn practice-v2__btn--fixed-continue"
              type="button"
              onClick={() => void save('continue')}
              disabled={busy}
              aria-busy={saveMode === 'continue'}
              data-testid="practice-v2-capture-save-continue"
            >
              {saveMode === 'continue' ? '保存中…' : `保存并继续 ${desktopSystemLabels().saveContinue}`}
            </button>
            <button
              className="practice-v2__btn practice-v2__btn--primary practice-v2__btn--fixed-save"
              type="button"
              onClick={() => void save('close')}
              disabled={busy}
              aria-busy={saveMode === 'close'}
              data-testid="practice-v2-capture-save"
            >
              {saveMode === 'close' ? '保存中…' : `保存 ${desktopSystemLabels().save}`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

export function FastCaptureModal(props: FastCaptureModalProps): ReactElement | null {
  if (!props.open) return null;
  return (
    <FastCaptureDialog
      client={props.client}
      onClose={props.onClose}
      onSaved={props.onSaved}
      suggestedEvidence={props.suggestedEvidence}
      onToast={props.onToast}
    />
  );
}

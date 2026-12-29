import { desktopSystemLabels } from '../../../../../shared/shortcutLabels';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement
} from 'react';
import type {
  ExportSheetFormatV2,
  ExportSheetPreviewV2,
  ExportSheetSourceV2,
  ExportSheetTemplateV2,
  ExportSheetV2Input,
  ExportSheetV2Result,
  ExportWhitespaceV2,
  PreviewSheetV2Input
} from '../../../../../shared/practiceV2';
import { CloseIcon, FolderOpenIcon } from '../../../ui/Icons';
import { PRACTICE_V2_TEST_IDS, type PracticeV2Client } from '../ports';
import { ExportSheetPreviewPaper } from './ExportSheetPreview';
import type { PracticeV2Toast } from './QuestionDetailDrawer';

export const EXPORT_PREVIEW_DEBOUNCE_MS = 280;

export interface ExportSheetScopeOption {
  id: string;
  label: string;
  source: ExportSheetSourceV2;
}

export interface ExportSheetTemplateOption {
  id: ExportSheetTemplateV2;
  label: string;
  description: string;
  includesAnswers: boolean;
}

export const EXPORT_TEMPLATE_OPTIONS: readonly ExportSheetTemplateOption[] = [
  {
    id: 'blank',
    label: '空白复练纸（无答案）',
    description: '只保留题干与留白，不含答案、解析或复盘',
    includesAnswers: false
  },
  {
    id: 'split',
    label: '题干与答案分页版',
    description: '题干在前，参考答案集中在独立分页',
    includesAnswers: true
  },
  {
    id: 'review',
    label: '完整错题复盘册',
    description: '完整收录题干、答案、解析、错因与复盘历史',
    includesAnswers: true
  }
];

export const EXPORT_WHITESPACE_OPTIONS: readonly {
  id: ExportWhitespaceV2;
  label: string;
}[] = [
  { id: 'compact', label: '紧凑' },
  { id: 'medium', label: '适中' },
  { id: 'generous', label: '充裕' }
];

export interface ExportSheetDraft {
  source: ExportSheetSourceV2;
  format: ExportSheetFormatV2;
  template: ExportSheetTemplateV2;
  whitespace: ExportWhitespaceV2;
  includeSourceFootnotes: boolean;
  expectedSnapshotId?: string;
}

export function exportSheetSourceKey(source: ExportSheetSourceV2): string {
  return source.kind === 'paper'
    ? `paper:${source.paperId}`
    : `questions:${source.questionIds.join(',')}`;
}

export function hasExportSource(source: ExportSheetSourceV2): boolean {
  return source.kind === 'paper' ? source.paperId.trim().length > 0 : source.questionIds.length > 0;
}

export function describeExportSource(source: ExportSheetSourceV2): string {
  return source.kind === 'paper'
    ? `练习卷（${source.paperId}）`
    : `所选 ${source.questionIds.length} 题`;
}

export function buildExportSheetInput(draft: ExportSheetDraft): ExportSheetV2Input {
  const completeReview = draft.template === 'review';
  const input: ExportSheetV2Input = {
    source: draft.source,
    format: draft.format,
    template: draft.template,
    whitespace: draft.whitespace,
    includeSourceFootnotes: draft.includeSourceFootnotes,
    includeRootCauses: completeReview,
    includeReflections: completeReview
  };
  if (draft.expectedSnapshotId) input.expectedSnapshotId = draft.expectedSnapshotId;
  return input;
}

export function buildExportPreviewInput(draft: ExportSheetDraft): PreviewSheetV2Input {
  const completeReview = draft.template === 'review';
  return {
    source: draft.source,
    format: draft.format,
    template: draft.template,
    whitespace: draft.whitespace,
    includeSourceFootnotes: draft.includeSourceFootnotes,
    includeRootCauses: completeReview,
    includeReflections: completeReview
  };
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

export interface ExportSheetModalProps {
  client: PracticeV2Client;
  open: boolean;
  initialSource: ExportSheetSourceV2;
  scopeOptions?: ExportSheetScopeOption[];
  onClose: () => void;
  onRevealPath?: (targetPath: string) => void;
  onToast?: PracticeV2Toast;
}

function ExportSheetDialog({
  client,
  initialSource,
  scopeOptions,
  onClose,
  onRevealPath,
  onToast
}: Omit<ExportSheetModalProps, 'open'>): ReactElement {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const previewSeqRef = useRef(0);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const options: ExportSheetScopeOption[] =
    scopeOptions && scopeOptions.length > 0
      ? scopeOptions
      : [
          {
            id: 'initial',
            label: describeExportSource(initialSource),
            source: initialSource
          }
        ];
  const initialKey = exportSheetSourceKey(initialSource);
  const initialOptionId =
    options.find((option) => exportSheetSourceKey(option.source) === initialKey)?.id ??
    options[0]?.id ??
    'initial';

  const [selectedOptionId, setSelectedOptionId] = useState(initialOptionId);
  const [format, setFormat] = useState<ExportSheetFormatV2>('pdf');
  const [template, setTemplate] = useState<ExportSheetTemplateV2>('blank');
  const [whitespace, setWhitespace] = useState<ExportWhitespaceV2>('medium');
  const [includeSourceFootnotes, setIncludeSourceFootnotes] = useState(true);
  const [preview, setPreview] = useState<ExportSheetPreviewV2 | null>(null);
  const [previewForDraft, setPreviewForDraft] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<ExportSheetV2Result | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const selectedOption = options.find((option) => option.id === selectedOptionId) ?? options[0];
  const selectedSource = selectedOption?.source ?? initialSource;
  const selectedSourceKey = exportSheetSourceKey(selectedSource);
  const selectedSourceRef = useRef<ExportSheetSourceV2>(selectedSource);
  selectedSourceRef.current = selectedSource;

  const canExport = hasExportSource(selectedSource);
  const draftKey = `${selectedSourceKey}|${format}|${template}|${whitespace}|${includeSourceFootnotes ? '1' : '0'}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!openerRef.current) {
      const active = document.activeElement;
      openerRef.current = active instanceof HTMLElement ? active : null;
    }
    dialogRef.current?.focus();
    return () => {
      const opener = openerRef.current;
      if (opener && opener.isConnected !== false && typeof opener.focus === 'function') {
        opener.focus();
      }
    };
  }, []);

  useEffect(() => {
    const seq = ++previewSeqRef.current;
    if (previewTimerRef.current !== null) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setPreview(null);
    setPreviewForDraft(null);
    setExportResult(null);
    setExportError(null);
    if (!canExport) {
      setPreviewError('请先选择要导出的题目');
      setPreviewLoading(false);
      return;
    }
    setPreviewError(null);
    setPreviewLoading(true);
    const snapshotDraftKey = draftKey;
    const input = buildExportPreviewInput({
      source: selectedSourceRef.current,
      format,
      template,
      whitespace,
      includeSourceFootnotes
    });
    previewTimerRef.current = globalThis.setTimeout(() => {
      previewTimerRef.current = null;
      void client
        .previewSheetV2(input)
        .then((result) => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreviewLoading(false);
          if (!result.ok) {
            setPreviewError(result.error.message);
            setPreview(null);
            setPreviewForDraft(null);
            return;
          }
          setPreview(result.data);
          setPreviewForDraft(snapshotDraftKey);
        })
        .catch((caught: unknown) => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreviewLoading(false);
          setPreviewError(caught instanceof Error ? caught.message : '版式预览生成失败');
          setPreview(null);
          setPreviewForDraft(null);
        });
    }, EXPORT_PREVIEW_DEBOUNCE_MS);
    return () => {
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      if (previewSeqRef.current === seq) previewSeqRef.current += 1;
    };
  }, [
    client,
    selectedSourceKey,
    draftKey,
    canExport,
    format,
    template,
    whitespace,
    includeSourceFootnotes
  ]);

  const handleExport = async (): Promise<void> => {
    if (exporting || !canExport) return;
    setExporting(true);
    setExportError(null);
    setExportResult(null);
    const snapshotId = preview && previewForDraft === draftKey ? preview.snapshotId : undefined;
    const input = buildExportSheetInput({
      source: selectedSourceRef.current,
      format,
      template,
      whitespace,
      includeSourceFootnotes,
      expectedSnapshotId: snapshotId
    });
    try {
      const result = await client.exportSheetV2(input);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setExportError(result.error.message);
        onToast?.('error', result.error.message);
        return;
      }
      setExportResult(result.data);
      onToast?.('success', '练习纸已导出到受管目录');
    } catch (caught) {
      if (!mountedRef.current) return;
      const message = caught instanceof Error ? caught.message : '导出失败，请稍后重试';
      setExportError(message);
      onToast?.('error', message);
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handleReveal = (): void => {
    if (!exportResult) return;
    if (client.revealExportV2) {
      void client.revealExportV2({ exportId: exportResult.exportId }).then((result) => {
        if (!mountedRef.current) return;
        if (!result.ok) {
          onToast?.(
            'info',
            result.blocked ? '静默模式或桌面环境不允许打开文件管理器' : result.error
          );
          return;
        }
      });
      return;
    }
    onRevealPath?.(exportResult.directoryPath);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      if (exporting) return;
      event.preventDefault();
      event.stopPropagation();
      if (previewOpen) setPreviewOpen(false);
      else onClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void handleExport();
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

  return (
    <div
      className="practice-v2__veil"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !exporting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="practice-v2__modal practice-v2__modal--export"
        role="dialog"
        aria-modal="true"
        aria-labelledby="practice-v2-export-title"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid={PRACTICE_V2_TEST_IDS.exportModal}
      >
        <header className="practice-v2__modal-head">
          <div>
            <h2 id="practice-v2-export-title" className="practice-v2__modal-title">
              导出练习纸
            </h2>
            <p className="practice-v2__modal-subtitle">
              默认直接写入受管导出目录，不弹保存框，不自动打开{desktopSystemLabels().fileManagerAfterVerb}
            </p>
          </div>
          <div className="practice-v2__modal-head-actions">
            <button
              className="practice-v2__btn practice-v2__btn--small practice-v2__export-preview-toggle"
              type="button"
              onClick={() => setPreviewOpen(true)}
              data-testid="practice-v2-export-preview-open"
            >
              查看版式预览
            </button>
            <button
              className="practice-v2__icon-btn"
              type="button"
              aria-label="关闭导出练习纸"
              onClick={onClose}
              disabled={exporting}
              data-testid="practice-v2-export-close"
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </header>

        <div className="practice-v2__export-body">
          <aside className="practice-v2__export-params" aria-label="导出参数">
            <label className="practice-v2__export-param-group">
              <span className="practice-v2__export-param-title">范围</span>
              <select
                className="practice-v2__select"
                value={selectedOption?.id ?? selectedOptionId}
                onChange={(event) => setSelectedOptionId(event.target.value)}
                disabled={exporting}
                aria-label="导出范围"
                data-testid="practice-v2-export-range"
              >
                {options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
              <span className="practice-v2__export-param-hint">
                {canExport ? describeExportSource(selectedSource) : '当前范围没有题目'}
              </span>
            </label>

            <div className="practice-v2__export-param-group">
              <span className="practice-v2__export-param-title">格式</span>
              <div className="practice-v2__segmented" role="radiogroup" aria-label="导出格式">
                <button
                  className="practice-v2__segmented-btn"
                  type="button"
                  role="radio"
                  aria-checked={format === 'pdf'}
                  onClick={() => setFormat('pdf')}
                  disabled={exporting}
                  data-testid="practice-v2-export-format-pdf"
                >
                  PDF
                </button>
                <button
                  className="practice-v2__segmented-btn"
                  type="button"
                  role="radio"
                  aria-checked={format === 'markdown'}
                  onClick={() => setFormat('markdown')}
                  disabled={exporting}
                  data-testid="practice-v2-export-format-markdown"
                >
                  Markdown
                </button>
              </div>
            </div>

            <div className="practice-v2__export-param-group">
              <span className="practice-v2__export-param-title">模板</span>
              <div className="practice-v2__template-list" role="radiogroup" aria-label="导出模板">
                {EXPORT_TEMPLATE_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    className="practice-v2__template-option"
                    type="button"
                    role="radio"
                    aria-checked={template === option.id}
                    onClick={() => setTemplate(option.id)}
                    disabled={exporting}
                    data-testid={`practice-v2-export-template-${option.id}`}
                  >
                    <span className="practice-v2__template-label">{option.label}</span>
                    <span className="practice-v2__template-desc">{option.description}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="practice-v2__export-param-group">
              <span className="practice-v2__export-param-title">留白高度</span>
              <div className="practice-v2__segmented" role="radiogroup" aria-label="留白高度">
                {EXPORT_WHITESPACE_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    className="practice-v2__segmented-btn"
                    type="button"
                    role="radio"
                    aria-checked={whitespace === option.id}
                    onClick={() => setWhitespace(option.id)}
                    disabled={exporting}
                    data-testid={`practice-v2-export-whitespace-${option.id}`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="practice-v2__switch-row">
              <span>来源脚注</span>
              <input
                type="checkbox"
                role="switch"
                checked={includeSourceFootnotes}
                onChange={(event) => setIncludeSourceFootnotes(event.target.checked)}
                disabled={exporting}
                aria-label="包含来源脚注"
                data-testid="practice-v2-export-footnotes"
              />
            </label>

            <div className="practice-v2__export-params-spacer" />

            <div className="practice-v2__export-action-block">
              <div className="practice-v2__export-actions">
                <span className="practice-v2__export-param-hint">
                  {preview ? `约 ${preview.questionCount} 题` : 'A4 版式'}
                </span>
                <button
                  className="practice-v2__btn practice-v2__btn--primary practice-v2__btn--fixed-export"
                  type="button"
                  onClick={() => void handleExport()}
                  disabled={!canExport || exporting}
                  aria-busy={exporting}
                  data-testid="practice-v2-export-submit"
                >
                  {exporting ? '导出中…' : '导出练习纸'}
                </button>
              </div>

              {exportError ? (
                <div
                  className="practice-v2__error-text"
                  role="alert"
                  data-testid="practice-v2-export-error"
                >
                  {exportError}
                </div>
              ) : null}

              {exportResult ? (
                <div
                  className="practice-v2__export-result"
                  role="status"
                  data-testid="practice-v2-export-result"
                >
                  <strong>已导出到受管目录</strong>
                  <code>{exportResult.directoryPath}</code>
                  <span>
                    {exportResult.exportId} · {exportResult.files.join(' · ')}
                  </span>
                  <button
                    className="practice-v2__btn practice-v2__btn--small"
                    type="button"
                    onClick={handleReveal}
                    disabled={!onRevealPath}
                    data-testid="practice-v2-reveal-export"
                  >
                    <FolderOpenIcon size={13} />{desktopSystemLabels().revealIn}
                  </button>
                </div>
              ) : null}
            </div>
          </aside>

          <section
            className={`practice-v2__export-preview${previewOpen ? ' is-open' : ''}`}
            aria-label="版式预览"
            data-testid="practice-v2-export-preview"
          >
            <div className="practice-v2__export-preview-head">
              <div>
                <div className="practice-v2__export-preview-title">版式预览</div>
                <div className="practice-v2__export-preview-meta">
                  {preview
                    ? `${preview.title} · ${preview.questionCount} 题 · ${preview.assetCount} 图`
                    : previewLoading
                      ? '正在生成预览…'
                      : '等待生成'}
                </div>
              </div>
              <button
                className="practice-v2__btn practice-v2__btn--small practice-v2__export-preview-close"
                type="button"
                onClick={() => setPreviewOpen(false)}
              >
                收起预览
              </button>
            </div>
            <div className="practice-v2__export-preview-stage">
              {!canExport ? (
                <div className="practice-v2__export-empty">请先选择要导出的题目</div>
              ) : null}
              {previewError ? (
                <div className="practice-v2__error-text" role="alert">
                  {previewError}
                </div>
              ) : null}
              {previewLoading ? (
                <div className="practice-v2__export-empty">正在生成版式预览…</div>
              ) : null}
              {preview ? (
                <>
                  {preview.warnings.length > 0 ? (
                    <div className="practice-v2__export-warning">
                      {preview.warnings.map((warning) => warning.message).join('；')}
                    </div>
                  ) : null}
                  <ExportSheetPreviewPaper model={preview.previewModel} />
                </>
              ) : null}
              {!preview && !previewLoading && canExport && !previewError ? (
                <div className="practice-v2__export-empty">调整参数后生成版式预览</div>
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

export function ExportSheetModal(props: ExportSheetModalProps): ReactElement | null {
  if (!props.open) return null;
  return (
    <ExportSheetDialog
      client={props.client}
      initialSource={props.initialSource}
      scopeOptions={props.scopeOptions}
      onClose={props.onClose}
      onRevealPath={props.onRevealPath}
      onToast={props.onToast}
    />
  );
}

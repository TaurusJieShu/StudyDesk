import '../styles/overlays-polish.css';
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import type { NoteSummary } from '../../../entities/notes/notesVault';
import type { NotesExportPayload, NotesExportResponse } from '../../../shared/ipc';
import { StableActionButton } from './StableActionButton';

interface AfterClassPanelProps {
  cardCount: number;
  courseHint: string;
  lessonHint: string;
  courseUrl?: string;
  scopeLabel?: string;
  vaultPath: string;
  notes: NoteSummary[];
  compact?: boolean;
  onExport: (payload: NotesExportPayload) => Promise<NotesExportResponse>;
  onCopyText: (text: string) => Promise<boolean>;
  onRevealPath: (targetPath: string) => void;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
}

const KIND_LABEL: Record<string, string> = { preview: '预习', review: '复习', other: '笔记' };

export function AfterClassPanel({
  cardCount,
  courseHint,
  lessonHint,
  courseUrl,
  scopeLabel = '本节',
  vaultPath,
  notes,
  compact = false,
  onExport,
  onCopyText,
  onRevealPath,
  onToast
}: AfterClassPanelProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState('');
  const [course, setCourse] = useState(courseHint);
  const [lesson, setLesson] = useState(lessonHint);
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<NotesExportResponse | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  if (cardCount === 0 && notes.length === 0) return null;

  const openForm = (): void => {
    setCourse(courseHint);
    setLesson(lessonHint);
    setOpen(true);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!subject.trim() || !course.trim() || !lesson.trim()) {
      onToast('error', '请填写分类、来源与标题');
      return;
    }
    setExporting(true);
    try {
      const response = await onExport({
        subject: subject.trim(),
        course: course.trim(),
        lesson: lesson.trim(),
        courseUrl: courseUrl?.trim() || undefined
      });
      setResult(response);
      if (response.ok) {
        onToast('success', `素材包已导出（${response.cardCount ?? 0} 条素材）`);
      } else {
        onToast('error', response.error ?? '导出失败');
      }
    } finally {
      setExporting(false);
    }
  };

  return (
    <footer className={`afterclass${compact ? ' is-compact' : ''}`} data-testid="afterclass-panel">
      {notes.length > 0 && !compact ? (
        <div className="afterclass-notes" data-testid="notes-list">
          <div className="afterclass-head">
            <span className="afterclass-title">vault 成品笔记</span>
            <span className="afterclass-sub">{notes.length} 篇 · Obsidian 直接可学</span>
          </div>
          <ul className="note-list">
            {notes.slice(0, 4).map((note) => (
              <li key={note.relPath}>
                <button
                  className="note-item"
                  type="button"
                  onClick={() => onRevealPath(`${vaultPath}/${note.relPath}`)}
                  title={note.relPath}
                >
                  <span className="note-kind" data-kind={note.kind}>
                    {KIND_LABEL[note.kind] ?? '笔记'}
                  </span>
                  <span className="note-title">{note.title}</span>
                  <span className="note-meta">
                    {note.subject} / {note.course}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="afterclass-bar">
        <div className="afterclass-bar-text">
          <strong>素材整理</strong>
          <span>
            {cardCount > 0
              ? `${scopeLabel} ${cardCount} 条素材留在应用后台；整理成的成品笔记才进 vault。`
              : '素材留在应用后台；成品笔记才进 vault。'}
          </span>
        </div>
        <div className="afterclass-bar-actions">
          {vaultPath ? (
            <StableActionButton
              className="link-button"
              idleLabel="打开 vault"
              onClick={() => onRevealPath(vaultPath)}
              data-testid="open-vault"
            />
          ) : null}
          {cardCount > 0 ? (
            <StableActionButton
              className="small-button"
              idleLabel="导出素材包与提示词"
              onClick={() => openForm()}
              data-testid="export-toggle"
            />
          ) : null}
        </div>
      </div>

      {open ? (
        <div
          className="sa-overlay-veil export-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
          data-testid="export-modal-backdrop"
        >
          <form
            className="sa-overlay-card export-form"
            role="dialog"
            aria-modal="true"
            aria-label="导出素材包与提示词"
            onSubmit={(event) => void submit(event)}
          >
            <div className="sa-overlay-head">
              <div>
                <h2 className="sa-overlay-title">导出素材包与提示词</h2>
                <p className="sa-overlay-subtitle">
                  只导出到应用数据目录，不写入 vault；成品笔记仍需 Agent 核图后写回。
                </p>
              </div>
              <StableActionButton
                className="ghost-button compact"
                idleLabel="关闭"
                onClick={() => setOpen(false)}
              />
            </div>
            <div className="export-body">
              <div className="export-fields">
                <label className="export-field">
                  <span>分类</span>
                  <input
                    type="text"
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    placeholder="分类标签（可选）"
                    aria-label="分类"
                    data-testid="export-subject"
                  />
                </label>
                <label className="export-field">
                  <span>来源</span>
                  <input
                    type="text"
                    value={course}
                    onChange={(event) => setCourse(event.target.value)}
                    placeholder="来源名称（可选）"
                    aria-label="来源"
                    data-testid="export-course"
                  />
                </label>
                <label className="export-field export-field-wide">
                  <span>标题</span>
                  <input
                    type="text"
                    value={lesson}
                    onChange={(event) => setLesson(event.target.value)}
                    placeholder="标题（可选）"
                    aria-label="标题"
                    data-testid="export-lesson"
                  />
                </label>
              </div>
              {result?.ok ? (
                <div className="export-result" data-testid="export-result">
                  <div className="export-result-path">{result.dir}</div>
                  <div className="export-actions">
                    <StableActionButton
                      className="small-button primary"
                      idleLabel="复制提示词"
                      doneLabel="已复制"
                      phase={copiedPrompt ? 'done' : 'idle'}
                      onClick={() =>
                        void onCopyText(result.promptText ?? '').then((ok) => {
                          if (ok) {
                            setCopiedPrompt(true);
                            window.setTimeout(() => setCopiedPrompt(false), 1600);
                          }
                          onToast(ok ? 'success' : 'error', ok ? '提示词已复制' : '复制失败');
                        })
                      }
                      data-testid="copy-prompt"
                    />
                    <StableActionButton
                      className="small-button"
                      idleLabel="打开素材包文件夹"
                      onClick={() => onRevealPath(result.dir ?? '')}
                    />
                  </div>
                  <span className="export-hint">
                    把提示词粘给 Codex / Claude（或通过「连接 Agent」一键复制 scripts/mcp.mjs 零令牌
                    MCP 配置，加载 StudyDesk 随附的 video-notes 技能，读取 pack
                    并看图核对），再把一篇成品笔记写进 vault。
                  </span>
                </div>
              ) : null}
            </div>
            <div className="export-actions export-footer">
              <StableActionButton
                className="small-button primary"
                type="submit"
                idleLabel="导出素材包"
                busyLabel="导出中…"
                doneLabel="已导出"
                phase={exporting ? 'busy' : result?.ok ? 'done' : 'idle'}
                disabled={exporting}
                spinner
                data-testid="export-submit"
              />
              <StableActionButton
                className="ghost-button compact"
                idleLabel="取消"
                onClick={() => setOpen(false)}
              />
              <span className="export-hint">
                导出到应用数据目录（不进 vault）：session.json + transcript.md + prompt.md + 截图。
              </span>
            </div>
          </form>
        </div>
      ) : null}
    </footer>
  );
}

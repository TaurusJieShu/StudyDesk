import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { NotePrintPayload } from '../../preload/notePrint';
import { renderPaperMarkdown } from './ui/MarkdownRenderer';
import 'katex/dist/katex.min.css';
import './styles/note-print.css';

declare global {
  interface Window {
    studydeskNotePrint?: {
      getPayload(): Promise<NotePrintPayload>;
      notifyReady(status: { ok: boolean; error?: string }): void;
    };
  }
}

const PRINT_IMAGE_DECODE_FAILED_PREFIX = 'IMAGE_DECODE_FAILED:';

export interface PrintReadinessResult {
  failedAssetKeys: string[];
}

export function encodePrintImageWarning(failedAssetKeys: readonly string[]): string {
  const unique = [...new Set(failedAssetKeys.filter((k) => k.trim().length > 0))];
  return `${PRINT_IMAGE_DECODE_FAILED_PREFIX}${JSON.stringify(unique.slice(0, 200))}`;
}

function extractImageAssetKey(img: HTMLImageElement): string {
  const rawSrc = img.getAttribute?.('src') || img.src || '';
  if (rawSrc.startsWith('studydesk-asset://vault-file/')) {
    try {
      const parsed = new URL(rawSrc);
      const decoded = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      if (decoded) return decoded;
    } catch {
      const stripped = rawSrc.slice('studydesk-asset://vault-file/'.length);
      if (stripped) return stripped;
    }
  }
  return img.alt || rawSrc || 'unknown-image';
}

export async function waitForPrintReadiness(
  doc: Pick<Document, 'images' | 'fonts'> = document,
  win: Pick<Window, 'requestAnimationFrame'> = window
): Promise<PrintReadinessResult> {
  const raf = () => new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()));
  await raf();
  await raf();
  const images = Array.from(doc.images);
  const failedAssetKeys: string[] = [];
  await Promise.all(
    images.map(async (img) => {
      let loadFailed = false;
      if (!img.complete) {
        await new Promise<void>((resolve) => {
          const onLoad = () => resolve();
          const onError = () => {
            loadFailed = true;
            resolve();
          };
          img.addEventListener('load', onLoad, { once: true });
          img.addEventListener('error', onError, { once: true });
        });
      }
      if (loadFailed || !img.complete || img.naturalWidth <= 0) {
        failedAssetKeys.push(extractImageAssetKey(img));
        return;
      }
      if (typeof img.decode === 'function') {
        try {
          await img.decode();
        } catch {
          failedAssetKeys.push(extractImageAssetKey(img));
          return;
        }
      }
      if (!img.complete || img.naturalWidth <= 0) {
        failedAssetKeys.push(extractImageAssetKey(img));
      }
    })
  );
  if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
    await doc.fonts.ready.catch(() => undefined);
  }
  await raf();
  await raf();
  return { failedAssetKeys: [...new Set(failedAssetKeys)] };
}

function NotePrintApp(): ReactElement {
  const [payload, setPayload] = useState<NotePrintPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const bridge = window.studydeskNotePrint;
    if (!bridge) {
      setError('未找到打印桥接接口');
      return;
    }
    let cancelled = false;
    void bridge
      .getPayload()
      .then((next) => {
        if (!cancelled) setPayload(next);
      })
      .catch((reason) => {
        const message = reason instanceof Error ? reason.message : String(reason);
        if (!cancelled) setError(message);
        bridge.notifyReady({ ok: false, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!payload) return;
    let cancelled = false;
    void waitForPrintReadiness().then(({ failedAssetKeys }) => {
      if (!cancelled) {
        if (failedAssetKeys.length > 0) {
          window.studydeskNotePrint?.notifyReady({
            ok: true,
            error: encodePrintImageWarning(failedAssetKeys)
          });
        } else {
          window.studydeskNotePrint?.notifyReady({ ok: true });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [payload]);

  const assetKeySet = useMemo(() => new Set(payload?.assetKeys ?? []), [payload?.assetKeys]);
  const renderedBody = useMemo(() => {
    if (!payload) return null;
    return renderPaperMarkdown(payload.markdown, {
      stripYamlFrontmatter: true,
      staticTimeAnchors: true,
      exportPdfMode: true,
      resolveImageSrc: (rawSrc) => {
        const normalized = rawSrc.replace(/^\.\//, '');
        if (!assetKeySet.has(normalized)) return null;
        return `studydesk-asset://vault-file/${normalized}`;
      }
    });
  }, [assetKeySet, payload]);

  if (error) {
    return <main className="booklet-error">{error}</main>;
  }
  if (!payload) {
    return <main className="booklet-loading">正在排版…</main>;
  }

  const hasMetaRow = Boolean(payload.meta.date || payload.meta.tags.length > 0);

  return (
    <article className="booklet-page">
      <header className="booklet-masthead">
        {payload.meta.eyebrow ? (
          <p className="booklet-eyebrow">{payload.meta.eyebrow}</p>
        ) : null}
        <h1 className="booklet-title">{payload.meta.title}</h1>
        {hasMetaRow ? (
          <div className="booklet-meta">
            {payload.meta.date ? (
              <span className="booklet-date">{payload.meta.date}</span>
            ) : null}
            {payload.meta.tags.length > 0 ? (
              <div className="booklet-tags">
                {payload.meta.tags.map((tag) => (
                  <span key={tag} className="booklet-tag">
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="booklet-rule" aria-hidden="true">
          <span className="booklet-rule-accent" />
          <span className="booklet-rule-line" />
        </div>
      </header>
      <div className="md-rich-document booklet-body">{renderedBody}</div>
    </article>
  );
}

const container =
  typeof document !== 'undefined' ? document.getElementById('note-print-root') : null;
if (container) {
  createRoot(container).render(<NotePrintApp />);
}

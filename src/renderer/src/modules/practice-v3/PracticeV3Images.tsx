import { useEffect, useState, type ReactElement } from 'react';
import { answerImageSrc } from './types';

let openLightboxCount = 0;

/**
 * Returns true whenever any Practice V3 image lightbox is mounted/open so
 * underlying global shortcuts (A–F, J/K, P, Mod+Enter) stay paused.
 */
export function isPracticeV3LightboxOpen(): boolean {
  if (openLightboxCount > 0) return true;
  if (typeof document !== 'undefined' && document.querySelector('.pv3-image-lightbox') !== null) {
    return true;
  }
  return false;
}

export function resetPracticeV3LightboxStateForTests(): void {
  openLightboxCount = 0;
}

export function PracticeV3Images({
  images,
  label,
  onRemove,
  previews,
  resetKey
}: {
  images: readonly string[];
  label: string;
  onRemove?: (index: number) => void;
  previews?: Readonly<Record<string, string>>;
  /** Changing this key (e.g. questionId / issueId / cardId) closes any open lightbox. */
  resetKey?: string | null;
}): ReactElement | null {
  const [open, setOpen] = useState<string | null>(null);
  const [missing, setMissing] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setOpen(null);
  }, [resetKey]);

  useEffect(() => {
    if (open !== null && !images.includes(open)) {
      setOpen(null);
    }
  }, [images, open]);

  useEffect(() => {
    if (open === null) return undefined;
    openLightboxCount += 1;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(null);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown, true);
    }
    return () => {
      openLightboxCount = Math.max(0, openLightboxCount - 1);
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown, true);
      }
    };
  }, [open]);

  if (!images.length) return null;
  return (
    <>
      <ul className="pv3-image-thumbs" aria-label={label}>
        {images.map((src, index) => (
          <li key={`${src}-${index}`} className="pv3-image-thumb">
            {missing[src] ? (
              <span className="pv3-image-missing" title={src}>
                {label} {index + 1} 缺失
                <br />
                {src}
              </span>
            ) : (
              <button
                type="button"
                className="pv3-image-preview"
                onClick={() => setOpen(src)}
                aria-label={`放大${label} ${index + 1}`}
              >
                <img
                  src={previews?.[src] ?? answerImageSrc(src)}
                  alt={`${label} ${index + 1}`}
                  onError={() => setMissing((old) => ({ ...old, [src]: true }))}
                />
              </button>
            )}
            {onRemove ? (
              <button
                type="button"
                className="pv3-image-thumb__remove"
                aria-label={`移除${label} ${index + 1}`}
                onClick={() => onRemove(index)}
              >
                ×
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {open ? (
        <div
          className="pv3-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setOpen(null)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(null);
            }
          }}
        >
          <button type="button" autoFocus aria-label="关闭预览" onClick={() => setOpen(null)}>
            ×
          </button>
          <img src={previews?.[open] ?? answerImageSrc(open)} alt={`${label}原图`} />
        </div>
      ) : null}
    </>
  );
}

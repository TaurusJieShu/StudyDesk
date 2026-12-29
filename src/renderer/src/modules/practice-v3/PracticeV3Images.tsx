import { useState, type ReactElement } from 'react';
import { answerImageSrc } from './types';

export function PracticeV3Images({
  images,
  label,
  onRemove,
  previews
}: {
  images: readonly string[];
  label: string;
  onRemove?: (index: number) => void;
  previews?: Readonly<Record<string, string>>;
}): ReactElement | null {
  const [open, setOpen] = useState<string | null>(null);
  const [missing, setMissing] = useState<Record<string, boolean>>({});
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
            if (event.key === 'Escape') setOpen(null);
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

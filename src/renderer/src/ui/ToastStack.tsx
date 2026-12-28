import '../styles/overlays-polish.css';
import type { ReactElement } from 'react';

export interface ToastItem {
  id: number;
  tone: 'info' | 'success' | 'error';
  text: string;
}

export function ToastStack({ toasts }: { toasts: ToastItem[] }): ReactElement {
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast" data-tone={toast.tone} data-testid="toast">
          <svg
            className="toast-icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6.5" />
            {toast.tone === 'success' ? (
              <path d="m5 8 2 2 4-4" />
            ) : toast.tone === 'error' ? (
              <path d="M8 4.5v4M8 11.5h.01" />
            ) : (
              <path d="M8 7v4M8 4.5h.01" />
            )}
          </svg>
          <span>{toast.text}</span>
        </div>
      ))}
    </div>
  );
}

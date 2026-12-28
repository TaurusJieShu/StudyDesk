import type { Rect } from '../../entities/card/geometry';
import './styles/tokens.css';
import './styles/selector.css';

const root = document.getElementById('selector-root');
if (!root) {
  throw new Error('missing #selector-root');
}

root.innerHTML = `
  <div class="selector-root" id="selector-surface">
    <div class="selector-veil"></div>
    <div class="selector-hint"><span>拖拽框选这一帧</span><kbd>Esc</kbd><span>取消</span></div>
    <div class="selector-rect" id="selector-rect">
      <span class="selector-corner tl"></span>
      <span class="selector-corner tr"></span>
      <span class="selector-corner bl"></span>
      <span class="selector-corner br"></span>
      <span class="selector-size" id="selector-size"></span>
    </div>
  </div>
`;

const surfaceEl = document.getElementById('selector-surface');
const rectEl = document.getElementById('selector-rect');
const sizeEl = document.getElementById('selector-size');
if (!surfaceEl || !rectEl || !sizeEl) {
  throw new Error('selector layout failed');
}

let dragging = false;
let armed = false;
let armedWidth = window.innerWidth;
let armedHeight = window.innerHeight;
let activePointerId: number | null = null;
let startX = 0;
let startY = 0;
let lastRect: Rect | null = null;

function clampToViewport(x: number, y: number): { x: number; y: number } {
  const maxW = Math.max(1, window.innerWidth);
  const maxH = Math.max(1, window.innerHeight);
  return {
    x: Math.min(maxW, Math.max(0, x)),
    y: Math.min(maxH, Math.max(0, y))
  };
}

function applyRect(from: { x: number; y: number }, to: { x: number; y: number }): void {
  const clampedTo = clampToViewport(to.x, to.y);
  const x = Math.min(from.x, clampedTo.x);
  const y = Math.min(from.y, clampedTo.y);
  const width = Math.abs(clampedTo.x - from.x);
  const height = Math.abs(clampedTo.y - from.y);
  lastRect = { x, y, width, height };
  rectEl!.style.left = `${x}px`;
  rectEl!.style.top = `${y}px`;
  rectEl!.style.width = `${width}px`;
  rectEl!.style.height = `${height}px`;
  rectEl!.classList.add('is-visible');
  sizeEl!.textContent = `${Math.round(width)} × ${Math.round(height)}`;
}

function releaseCapture(): void {
  if (activePointerId !== null) {
    try {
      if (surfaceEl!.hasPointerCapture(activePointerId)) {
        surfaceEl!.releasePointerCapture(activePointerId);
      }
    } catch {
      // ignore
    }
    activePointerId = null;
  }
}

function reset(): void {
  releaseCapture();
  dragging = false;
  armed = true;
  armedWidth = window.innerWidth;
  armedHeight = window.innerHeight;
  lastRect = null;
  rectEl!.classList.remove('is-visible');
  sizeEl!.textContent = '';
}

function cancelSelection(): void {
  armed = false;
  releaseCapture();
  dragging = false;
  lastRect = null;
  rectEl!.classList.remove('is-visible');
  sizeEl!.textContent = '';
  window.selectorApi?.cancel();
}

surfaceEl.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  // Sync armed baseline if initial reset occurred while selector view was still 0x0 (F1).
  if (
    armed &&
    (armedWidth <= 0 || armedHeight <= 0) &&
    window.innerWidth > 0 &&
    window.innerHeight > 0
  ) {
    armedWidth = window.innerWidth;
    armedHeight = window.innerHeight;
  }
  dragging = true;
  activePointerId = event.pointerId;
  try {
    surfaceEl.setPointerCapture(event.pointerId);
  } catch {
    // ignore
  }
  const pt = clampToViewport(event.clientX, event.clientY);
  startX = pt.x;
  startY = pt.y;
  applyRect(pt, pt);
  event.preventDefault();
});

surfaceEl.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  if (activePointerId !== null && event.pointerId !== activePointerId) return;
  applyRect({ x: startX, y: startY }, { x: event.clientX, y: event.clientY });
});

surfaceEl.addEventListener('pointerup', (event) => {
  if (!dragging) return;
  if (activePointerId !== null && event.pointerId !== activePointerId) return;
  releaseCapture();
  dragging = false;
  applyRect({ x: startX, y: startY }, { x: event.clientX, y: event.clientY });
  const rect = lastRect;
  if (rect && rect.width >= 8 && rect.height >= 8) {
    window.selectorApi.complete({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    });
  } else {
    window.selectorApi.cancel();
  }
});

// Unified cancellation on pointer interruption, focus loss, or viewport resize (W08).
surfaceEl.addEventListener('pointercancel', () => {
  if (dragging) cancelSelection();
});
window.addEventListener('blur', () => {
  if (dragging) cancelSelection();
});
window.addEventListener('resize', () => {
  const nextW = window.innerWidth;
  const nextH = window.innerHeight;
  // First-frame 0x0 -> WxH layout settle on hidden/cold selector view must NOT self-cancel (F1).
  if (!dragging && armed && (armedWidth <= 0 || armedHeight <= 0)) {
    if (nextW > 0 && nextH > 0) {
      armedWidth = nextW;
      armedHeight = nextH;
    }
    return;
  }
  // Cancel ANY active selection session when real frozen viewport geometry changes (W08).
  if (
    dragging ||
    (armed && armedWidth > 0 && armedHeight > 0 && (nextW !== armedWidth || nextH !== armedHeight))
  ) {
    cancelSelection();
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelSelection();
  }
});

if (window.selectorApi) {
  window.selectorApi.onReset(reset);
}

window.__studydeskPreview = (rect: Rect): boolean => {
  applyRect({ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height });
  return true;
};

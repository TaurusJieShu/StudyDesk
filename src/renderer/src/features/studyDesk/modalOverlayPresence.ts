import { isNativeViewSuspended } from '../../ui/topModalStack';

const OVERLAY_SELECTOR = [
  '.notes-modal-overlay',
  '.sa-overlay-veil',
  '.distill-modal-overlay',
  '.cmd-palette-backdrop',
  '[aria-modal="true"]'
].join(',');

function isVisibleBox(element: Element): boolean {
  const rects = element.getClientRects();
  if (!rects || rects.length === 0) return false;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
    return false;
  }
  return true;
}

export function isFullScreenOverlayElement(element: Element): boolean {
  if (!isVisibleBox(element)) return false;
  if (
    element.matches(
      '.notes-modal-overlay, .sa-overlay-veil, .distill-modal-overlay, .cmd-palette-backdrop'
    )
  ) {
    return true;
  }
  if (element.getAttribute('aria-modal') === 'true') {
    if (
      element.closest(
        '.notes-modal-overlay, .sa-overlay-veil, .distill-modal-overlay, .cmd-palette-backdrop'
      )
    ) {
      return true;
    }
    return window.getComputedStyle(element).position === 'fixed';
  }
  return false;
}

export function hasVisibleModalOverlay(root: ParentNode = document): boolean {
  if (isNativeViewSuspended()) return true;
  const candidates = root.querySelectorAll(OVERLAY_SELECTOR);
  for (const candidate of candidates) {
    if (isFullScreenOverlayElement(candidate)) return true;
  }
  return false;
}

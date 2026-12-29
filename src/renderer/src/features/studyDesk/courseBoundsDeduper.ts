import type { ViewportBounds } from '../../../../shared/modules';

export interface CourseBoundsEnvelope extends ViewportBounds {
  modalOpen?: boolean;
  activeModule?: string | null;
  modalOnly?: boolean;
}

export function roundCourseBoundsRect(
  bounds: ViewportBounds
): Pick<ViewportBounds, 'x' | 'y' | 'width' | 'height' | 'visible'> {
  const visible = bounds.visible !== false;
  const width = Math.max(0, Math.round(Number(bounds.width) || 0));
  const height = Math.max(0, Math.round(Number(bounds.height) || 0));
  return {
    x: Math.round(Number(bounds.x) || 0),
    y: Math.round(Number(bounds.y) || 0),
    width: visible ? width : 0,
    height: visible ? height : 0,
    visible
  };
}

/**
 * Renderer-side C07 deduper for `course:set-bounds`.
 * - Hides (`visible: false`), `modalOnly` gate heartbeats and active-module
 *   changes are ALWAYS sent immediately.
 * - Visible layout bounds are rounded to integers and skipped when identical
 *   to the last sent rect (and modal/module envelope).
 */
export class CourseBoundsDeduper {
  private lastSent: {
    rect: ReturnType<typeof roundCourseBoundsRect>;
    modalOpen: boolean;
    activeModule: string | null;
  } | null = null;

  shouldSend(bounds: CourseBoundsEnvelope): boolean {
    if (bounds.modalOnly === true) return true;
    const rect = roundCourseBoundsRect(bounds);
    if (!rect.visible) return true;
    const modalOpen = bounds.modalOpen === true;
    const activeModule = bounds.activeModule ?? null;
    const prev = this.lastSent;
    if (
      prev &&
      prev.rect.x === rect.x &&
      prev.rect.y === rect.y &&
      prev.rect.width === rect.width &&
      prev.rect.height === rect.height &&
      prev.rect.visible === rect.visible &&
      prev.modalOpen === modalOpen &&
      prev.activeModule === activeModule
    ) {
      return false;
    }
    return true;
  }

  markSent(bounds: CourseBoundsEnvelope): void {
    if (bounds.modalOnly === true) return;
    this.lastSent = {
      rect: roundCourseBoundsRect(bounds),
      modalOpen: bounds.modalOpen === true,
      activeModule: bounds.activeModule ?? null
    };
  }

  reset(): void {
    this.lastSent = null;
  }
}

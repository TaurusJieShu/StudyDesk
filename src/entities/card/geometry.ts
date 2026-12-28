export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export function clampRect(raw: Rect, bounds: Size): Rect {
  const x1 = Math.max(0, Math.min(bounds.width, Math.round(raw.x)));
  const y1 = Math.max(0, Math.min(bounds.height, Math.round(raw.y)));
  const x2 = Math.max(0, Math.min(bounds.width, Math.round(raw.x + raw.width)));
  const y2 = Math.max(0, Math.min(bounds.height, Math.round(raw.y + raw.height)));
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  return { x: left, y: top, width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

export function isUsableRect(rect: Rect, minSide = 8): boolean {
  return rect.width >= minSide && rect.height >= minSide;
}

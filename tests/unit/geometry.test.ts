import { describe, expect, it } from 'vitest';
import { clampRect, isUsableRect } from '../../src/entities/card/geometry';

describe('clampRect', () => {
  it('clamps to the view bounds', () => {
    expect(
      clampRect({ x: -10, y: -20, width: 100, height: 80 }, { width: 800, height: 600 })
    ).toEqual({ x: 0, y: 0, width: 90, height: 60 });
    expect(
      clampRect({ x: 700, y: 500, width: 400, height: 400 }, { width: 800, height: 600 })
    ).toEqual({ x: 700, y: 500, width: 100, height: 100 });
  });

  it('normalizes reversed drags', () => {
    expect(
      clampRect({ x: 300, y: 200, width: -100, height: -50 }, { width: 800, height: 600 })
    ).toEqual({ x: 200, y: 150, width: 100, height: 50 });
  });
});

describe('isUsableRect', () => {
  it('rejects tiny accidental clicks', () => {
    expect(isUsableRect({ x: 0, y: 0, width: 7, height: 100 })).toBe(false);
    expect(isUsableRect({ x: 0, y: 0, width: 8, height: 8 })).toBe(true);
  });
});

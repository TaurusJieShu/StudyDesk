import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock('react', async (load) => {
  const actual = await load<typeof import('react')>();
  return {
    ...actual,
    useEffect: () => {},
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      const index = hooks.index++;
      if (!(index in hooks.values)) hooks.values[index] = initial;
      return [
        hooks.values[index],
        (next: unknown) => {
          hooks.values[index] =
            typeof next === 'function'
              ? (next as (value: unknown) => unknown)(hooks.values[index])
              : next;
        }
      ];
    }
  };
});
import { VideoCourseModule } from '../../src/renderer/src/modules/VideoCourseModule';

function elements(node: unknown): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as ReactElement<any>;
  return [el, ...elements(el.props.children)];
}

describe('video speed menu', () => {
  beforeEach(() => {
    hooks.values = [];
    hooks.index = 0;
  });
  it('opens presets, selects a rate, closes and keeps step actions in sync with actual state', () => {
    const run = vi.fn(async () => ({ ok: true }));
    const state = {
      course: { url: 'https://example.test' },
      browserNav: { playbackRate: 1 },
      playback: {},
      audio: {}
    } as any;
    const props = {
      state,
      surfaceMode: 'docked',
      nativeViewVisible: false,
      onSetBounds: vi.fn(),
      onOpenCourse: vi.fn(),
      onReloadCourse: vi.fn(),
      onStartSelection: vi.fn(),
      onRequestAudio: vi.fn(),
      onRunWebOp: run,
      onToggleFocus: vi.fn()
    } as any;
    const render = () => {
      hooks.index = 0;
      return elements(VideoCourseModule(props));
    };
    let tree = render();
    const control = () => tree.find((el) => el.props['data-testid'] === 'btn-speed-rate')!;
    expect(control().props.idleLabel).toBe('1x');
    control().props.onClick();
    tree = render();
    const options = tree.filter((el) => el.props.role === 'menuitemradio');
    expect(options.map((el) => el.props.children.join(''))).toEqual([
      '0.75x',
      '1x',
      '1.25x',
      '1.5x',
      '1.75x',
      '2x',
      '2.5x',
      '3x'
    ]);
    expect(options[1].props['aria-checked']).toBe(true);
    options[7].props.onClick();
    expect(run).toHaveBeenLastCalledWith({ op: 'set-rate', rate: 3 });
    state.browserNav.playbackRate = 2;
    tree = render();
    expect(control().props.idleLabel).toBe('2x');
    expect(tree.some((el) => el.props.role === 'menu')).toBe(false);
    tree.find((el) => el.props['data-testid'] === 'btn-speed-down')!.props.onClick();
    expect(run).toHaveBeenLastCalledWith({ op: 'step-rate', delta: -0.25 });
    tree.find((el) => el.props['data-testid'] === 'btn-speed-up')!.props.onClick();
    expect(run).toHaveBeenLastCalledWith({ op: 'step-rate', delta: 0.25 });
  });
});

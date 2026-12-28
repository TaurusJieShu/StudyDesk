import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { splitDocument } from '../../src/entities/notes/frontmatterCodec';
import { VaultPropertiesPanel } from '../../src/renderer/src/modules/vault/VaultPropertiesPanel';
import { resolveStandaloneRoute } from '../../src/renderer/src/modules/parseStandaloneModule';
import { listenForPanePointerDrag } from '../../src/renderer/src/modules/PdfPptModule';
import { updateHiddenModuleIntent } from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import type { OptionalModuleId } from '../../src/shared/modules';
import type { PublicStudyDeskSettings, UpdateSettingsInput } from '../../src/shared/settings';

describe('RC3 frontend audit regressions', () => {
  it.each([
    ['meta:\n  author: Ann', 'Complex value'],
    ['x: A\n"x": B', 'Duplicate key'],
    ['type: [a, b]', 'Unsupported list value for type']
  ])('locks unsafe YAML properties in the codec and panel: %s', (yaml, reason) => {
    const properties = splitDocument(Buffer.from(`---\n${yaml}\n---\n`)).properties;
    expect(properties.length).toBeGreaterThan(0);
    expect(properties.every((p) => p.readonly && p.readonlyReason === reason)).toBe(true);
    const html = renderToStaticMarkup(
      createElement(VaultPropertiesPanel, {
        properties,
        editable: true,
        initialOpen: true,
        onPatchProperties: () => {}
      })
    );
    expect(html).toContain(reason);
    expect(html).not.toMatch(/aria-label="(?:编辑|删除属性|移除|添加 .*标签)/);
  });

  it('resolves detached windows before mounting and returns hidden vault subroutes to vault', () => {
    expect(resolveStandaloneRoute('pdf', 'pdf', false, [], [])).toEqual({
      effectiveModule: 'pdf',
      status: 'loading'
    });
    expect(resolveStandaloneRoute('practice', 'practice', false, [], [])).toEqual({
      effectiveModule: 'practice',
      status: 'loading'
    });
    expect(resolveStandaloneRoute('pdf', 'workbench', true, ['pdf'], [])).toEqual({
      effectiveModule: 'pdf',
      status: 'hidden'
    });
    expect(resolveStandaloneRoute('vault', 'pdf', true, ['pdf'], [])).toEqual({
      effectiveModule: 'vault',
      status: 'visible'
    });
    expect(resolveStandaloneRoute('vault', 'pdf', true, [], [])).toEqual({
      effectiveModule: 'pdf',
      status: 'visible'
    });
  });

  it('retries stale visibility snapshots preserving each individual intent', async () => {
    let saved: OptionalModuleId[] = [];
    const calls: UpdateSettingsInput[] = [];
    const getSettings = async () =>
      ({ plugins: { hiddenModules: [...saved] } }) as PublicStudyDeskSettings;
    const update = async (input: UpdateSettingsInput) => {
      calls.push(input);
      const base = input.expectedBase!.plugins!.hiddenModules!;
      if (JSON.stringify(base) !== JSON.stringify(saved))
        return { ok: false, conflicts: [{ path: 'plugins.hiddenModules' }] };
      saved = [...input.plugins!.hiddenModules!];
      return { ok: true };
    };
    const [a, b] = await Promise.all([
      updateHiddenModuleIntent('pdf', true, [], getSettings, update),
      updateHiddenModuleIntent('practice', true, [], getSettings, update)
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(saved).toEqual(['pdf', 'practice']);
    expect(calls[2]!.expectedBase?.plugins?.hiddenModules).toEqual(['pdf']);
    expect(calls[2]!.plugins?.hiddenModules).toEqual(['pdf', 'practice']);
  });

  it('ignores other pointers until the active pointer ends or the window blurs', () => {
    const target = new EventTarget();
    const moves: number[] = [];
    let finished = 0;
    const fire = (type: string, pointerId: number, clientX = 0) =>
      target.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX }));
    listenForPanePointerDrag(
      target as Window,
      1,
      (e) => moves.push(e.clientX),
      () => finished++
    );
    fire('pointermove', 2, 500);
    fire('pointerup', 2);
    fire('pointermove', 1, 40);
    expect(moves).toEqual([40]);
    expect(finished).toBe(0);
    fire('pointerup', 1);
    fire('pointermove', 1, 60);
    expect(moves).toEqual([40]);
    expect(finished).toBe(1);
    listenForPanePointerDrag(
      target as Window,
      1,
      (e) => moves.push(e.clientX),
      () => finished++
    );
    target.dispatchEvent(new Event('blur'));
    fire('pointermove', 1, 80);
    expect(moves).toEqual([40]);
    expect(finished).toBe(2);
    listenForPanePointerDrag(
      target as Window,
      1,
      (e) => moves.push(e.clientX),
      () => finished++
    );
    fire('pointercancel', 2);
    fire('pointermove', 1, 90);
    fire('pointercancel', 1);
    expect(moves).toEqual([40, 90]);
    expect(finished).toBe(3);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('RC2 integration wiring between parallel branches', () => {
  const main = read('src/main/main.ts');
  const migrator = read('src/entities/notes/vaultAssetMigrator.ts');
  const workbench = read('src/renderer/src/pages/WorkbenchPage.tsx');
  const drawer = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');

  it('P0-01: passes resolver ownership and lock evidence into the privacy gate', () => {
    expect(main).toContain('ownership: lock?.ownership');
    expect(main).toContain('lockOk: lock?.ok');
    expect(main).toContain('lockError: lock?.error');
    expect(main).toContain('ownership?: CardAsrOwnership');
    expect(main).toContain('type CardAsrOwnership');
  });

  it('P1-08: merges catalog and pending runs through the identity-aware helper', () => {
    expect(main).toContain('mergeVaultPublishRunSources(catalogRuns, pendingRuns)');
    expect(main).not.toContain('Contradictory pipeline run status');
    expect(main).not.toContain('byId.set(id, run)');
  });

  it('P1-10: registers issued flush ids before sending them to the renderer', () => {
    expect(main).toContain(
      'registerRendererAudioFlushPayload(payload as DistillAudioFlushPayload)'
    );
    expect(main).toContain('registerRendererAudioFlushPayload(flushPayload)');
    expect(main).toContain('service.registerRendererAudioFlush({');
    expect(main).toContain('flushRequestId: payload.flushRequestId');
  });

  it('Wave 1-A/B: wires the material lightbox through the shared top-modal stack', () => {
    expect(drawer).toContain("from './topModalStack'");
    expect(drawer).toContain('useTopModal({');
    expect(drawer).toContain('MATERIAL_LIGHTBOX_MODAL_ID');
    expect(drawer).toContain('data-top-modal="true"');
    expect(drawer).toContain('isTopModal(MATERIAL_LIGHTBOX_MODAL_ID)');
  });

  it('Wave 1-B: persists and double-click resets course split ratios per orientation', () => {
    expect(workbench).toContain("from '../modules/courseSplitState'");
    expect(workbench).toContain('loadCourseSplitRatios()');
    expect(workbench).toContain('saveCourseSplitRatios(next)');
    expect(workbench).toContain('resetCourseSplitRatioAndSave(');
    expect(workbench).toContain('onDoubleClick={() =>');
    expect(workbench).toContain(
      "resetSplitRatio(splitMode === 'vertical' ? 'vertical' : 'horizontal')"
    );
  });

  it('P2-04: uses Group A allowEmpty consistently for blank Markdown', () => {
    expect(main).toContain('allowEmpty: /\\.md$/i.test(relPath)');
    expect(migrator).toContain('allowEmpty: true');
    expect(main).not.toContain('readVaultMarkdownFile');
  });
});

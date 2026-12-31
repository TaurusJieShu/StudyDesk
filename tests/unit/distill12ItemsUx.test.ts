import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mergeRemainingLocalPaths,
  mergeRemainingWebInput,
  parseWebUrls
} from '../../src/renderer/src/modules/DistillQueueModule';
import {
  selectFrameRange,
  selectFrameRangeByCardId
} from '../../src/renderer/src/ui/TaskMaterialDrawer';

const read = (file: string): string =>
  fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
const styles = 'src/renderer/src/styles/';

describe('distill interaction refinements', () => {
  it('selects an inclusive range in either direction without losing existing selections', () => {
    const ids = ['a', 'b', 'c', 'd'];
    expect([...selectFrameRange(ids, new Set(['a']), 3, 1)]).toEqual(ids);
    expect([...selectFrameRange(ids, new Set(), 1, 2)]).toEqual(['b', 'c']);
    // Card-id anchored selection survives window shifts and ignores stale anchors.
    expect([...selectFrameRangeByCardId(ids, new Set(), 'b', 'd')]).toEqual(['b', 'c', 'd']);
    expect([...selectFrameRangeByCardId(ids, new Set(['a']), 'd', 'b')]).toEqual(ids);
    expect([...selectFrameRangeByCardId(ids, new Set(['a']), 'gone', 'b')]).toEqual(['a']);
  });
  it('trims, deduplicates and preserves order of pasted links', () => {
    expect(parseWebUrls(' https://a.test\n\nhttps://b.test\r\nhttps://a.test ')).toEqual([
      'https://a.test/',
      'https://b.test/'
    ]);
    // WHATWG URL normalisation deduplicates equivalent spellings while
    // preserving query parameters, and rejects non-http(s)/malformed lines.
    expect(
      parseWebUrls(
        'https://EXAMPLE.com/watch?v=1\nhttps://example.com/watch?v=1\nftp://x.test/a\nnot a url\nhttps://b.test/?q=%20x'
      )
    ).toEqual(['https://example.com/watch?v=1', 'https://b.test/?q=%20x']);
  });
  it('keeps the inspector controls uncompressed and thumbnail edges padded', () => {
    const css = read(`${styles}distill-subview.css`);
    expect(css).toMatch(/\.material-stat-strip,[\s\S]*?flex-shrink: 0;[\s\S]*?overflow: visible/);
    expect(css).toMatch(/\.task-thumb-strip \{\s*padding: 4px 2px/);
  });
  it('normalizes single-select arrows once in the shared form styles', () => {
    const app = read(`${styles}app.css`);
    expect(app).toMatch(
      /select:not\(\[multiple\]\)\s*\{[^}]*appearance:\s*none;[^}]*padding-right:\s*30px;[^}]*background-image:\s*url\("data:image\/svg\+xml/
    );
    expect(app).toContain('background-position: right 10px center');
    expect(app).toContain('background-size: 14px 14px');
    // Duplicate per-scope select overrides must not return.
    for (const file of ['distill-subview.css', 'overlays-polish.css', 'settings-polish.css']) {
      expect(read(styles + file)).not.toContain(
        ":is(.distill-modal-card, .distill-module, .settings-module, [role='dialog']) select {"
      );
    }
  });
  it('offers explicit preview, selection actions, and historical date context', () => {
    const drawer = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    const queue = read('src/renderer/src/modules/DistillQueueModule.tsx');
    for (const label of ['多选管理', '退出多选', '全选', '清空'])
      expect(drawer).toContain(label);
    expect(drawer).toContain('event.shiftKey');
    expect(queue).toContain('当前展示的是上次查看日期');
    expect(queue).toContain('selectDay(today)');
    expect(queue).toContain('manualCards.map');
  });
  it('preserves appended batch input and locks edits while local/web submission is in flight', () => {
    expect(mergeRemainingLocalPaths(['a', 'b'], ['b'], ['a', 'b', 'c'])).toEqual(['b', 'c']);
    expect(
      mergeRemainingWebInput(['https://a.test/'], [], 'https://a.test/\nhttps://b.test/x')
    ).toBe('https://b.test/x');
    expect(
      mergeRemainingWebInput(
        ['https://a.test/', 'https://b.test/'],
        ['https://a.test/'],
        'https://a.test/\nhttps://b.test/\nhttps://c.test/'
      )
    ).toBe('https://a.test/\nhttps://c.test/');

    const queue = read('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(queue).toContain('mergeRemainingLocalPaths');
    expect(queue).toContain('mergeRemainingWebInput');
    expect(queue).toContain('submitLocalVideoBatch');
    expect(queue).toContain('submitWebUrlBatch');
    expect(queue).toContain('if (submittingLocalRef.current) return;');
    expect(queue).toContain('readOnly={localVideoPaths.length > 1 || submittingLocal}');
    expect(queue).toContain('disabled={submittingLocal}');
    expect(queue).toContain('disabled={submittingWeb}');
    expect(queue).toContain('提交失败：${result.failed[0]!.error}');
  });
  it('tracks multiselect anchors by cardId and resets them on context changes', () => {
    const drawer = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    expect(drawer).toContain('selectFrameRangeByCardId');
    expect(drawer).toMatch(/onChange=\{\(event\) =>\s*selectFrame\(\s*(?:globalIdx|visibleIdx),/);
    expect(
      (drawer.match(/selectionAnchorCardId\.current = null/g) ?? []).length
    ).toBeGreaterThanOrEqual(5);
  });
});

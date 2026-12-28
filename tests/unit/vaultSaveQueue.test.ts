import { afterEach, describe, expect, it, vi } from 'vitest';
import { VaultSaveQueue } from '../../src/renderer/src/modules/vault/vaultSaveQueue';
import type { VaultSaveDocumentResult } from '../../src/shared/vaultWorkspace';
const ok = (sha256: string): VaultSaveDocumentResult => ({
  ok: true,
  sha256,
  relPath: 'a.md',
  mtimeMs: 1,
  unchanged: false
});
const setup = (save: ConstructorParameters<typeof VaultSaveQueue>[0]['save']) => {
  const q = new VaultSaveQueue({ save });
  q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: '', sha256: '0' });
  return q;
};
afterEach(() => vi.useRealTimers());
describe('vault save queue', () => {
  it('debounces for 800ms and immediate flush shares the scheduler', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => ok('1'));
    const q = setup(save);
    q.update('a', 'one');
    await vi.advanceTimersByTimeAsync(799);
    expect(save).not.toHaveBeenCalled();
    await q.flushTab('a');
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('keeps edits made during a property patch and saves against the patched hash', async () => {
    const save = vi.fn(async () => ok('next'));
    const q = setup(save);
    q.setComposing('a', true);
    q.update('a', 'draft');
    q.rebaseProperties('a', 'patched');
    expect(await q.flushTab('a')).toBe(false);
    q.setComposing('a', false);
    expect(await q.flushTab('a')).toBe(true);
    expect(save.mock.calls[0]?.[0]).toMatchObject({ body: 'draft', expectedSha256: 'patched' });
  });
  it('serializes in-flight edits and advances the CAS hash', async () => {
    let finish!: (value: VaultSaveDocumentResult) => void;
    const save = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
      .mockResolvedValueOnce(ok('2'));
    const q = setup(save);
    q.update('a', 'first');
    const flush = q.flushTab('a');
    q.update('a', 'second');
    const another = q.flushTab('a');
    expect(save).toHaveBeenCalledTimes(1);
    finish(ok('1'));
    expect(await flush).toBe(true);
    await another;
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0]).toMatchObject({ body: 'second', expectedSha256: '1' });
  });
  it('waits for an in-flight save even after undo to the baseline and saves the undo', async () => {
    let finish!: (value: VaultSaveDocumentResult) => void;
    const save = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
      .mockResolvedValueOnce(ok('2'));
    const q = setup(save);
    q.update('a', 'first');
    const first = q.flushTab('a');
    q.update('a', '');
    let completed = false;
    const closing = q.flushAll().then((result) => {
      completed = true;
      return result;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(q.hasPending()).toBe(true);
    finish(ok('1'));
    expect(await closing).toBe(true);
    expect(await first).toBe(true);
    expect(save.mock.calls[1]?.[0]).toMatchObject({ body: '', expectedSha256: '1' });
    expect(q.hasPending()).toBe(false);
  });
  it('pauses conflicts until explicit overwrite with disk hash', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: 'conflict',
        error: 'changed',
        diskSha256: 'disk',
        diskMtimeMs: 1,
        diskBody: 'external'
      })
      .mockResolvedValueOnce(ok('2'));
    const q = setup(save);
    q.update('a', 'draft');
    expect(await q.flushTab('a')).toBe(false);
    q.update('a', 'new');
    expect(await q.flushTab('a')).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await q.overwrite('a', 'disk')).toBe(true);
    expect(save.mock.calls[1]?.[0]).toMatchObject({
      expectedSha256: 'disk',
      forceOverwrite: true,
      body: 'new'
    });
  });
  it('defers composing and flushes all documents after composition', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => ok('1'));
    const q = setup(save);
    q.register({ vaultId: 'v', tabId: 'b', relPath: 'b.md', body: '', sha256: '0' });
    q.setComposing('a', true);
    q.update('a', '中');
    q.update('b', 'b');
    expect(await q.flushAll()).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    q.setComposing('a', false);
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledTimes(2);
    expect(await q.flushAll()).toBe(true);
  });
  it('ignores completion from a removed epoch', async () => {
    let finish!: (value: VaultSaveDocumentResult) => void;
    const onSaved = vi.fn();
    const q = new VaultSaveQueue({
      save: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      onSaved
    });
    q.register({ vaultId: 'v', tabId: 'a', relPath: 'a.md', body: '', sha256: '0' });
    q.update('a', 'old');
    const pending = q.flushTab('a');
    q.register({ vaultId: 'v2', tabId: 'a', relPath: 'b.md', body: 'new', sha256: 'x' });
    finish(ok('1'));
    expect(await pending).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('explicit save recovery', () => {
  it('overwrites the disk even when the draft equals the original baseline', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        code: 'conflict',
        error: 'changed',
        diskSha256: 'disk',
        diskMtimeMs: 1,
        diskBody: 'disk'
      })
      .mockResolvedValueOnce(ok('next'));
    const q = setup(save);
    q.update('a', 'draft');
    await q.flushTab('a');
    q.update('a', '');
    expect(await q.overwrite('a', 'disk')).toBe(true);
    expect(save.mock.calls[1]?.[0]).toMatchObject({
      body: '',
      expectedSha256: 'disk',
      forceOverwrite: true
    });
  });
  it('pauses locked and missing failures and can reload a disk baseline', async () => {
    for (const code of ['locked', 'missing'] as const) {
      const save = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, code, error: code })
        .mockResolvedValueOnce(ok('next'));
      const q = setup(save);
      q.update('a', 'draft');
      expect(await q.flushTab('a')).toBe(false);
      expect(await q.flushTab('a')).toBe(false);
      q.reload('a', 'disk', 'disk-hash');
      expect(await q.flushTab('a')).toBe(true);
      q.update('a', 'changed');
      expect(await q.flushTab('a')).toBe(true);
      expect(save.mock.calls[1]?.[0].expectedSha256).toBe('disk-hash');
    }
  });
});

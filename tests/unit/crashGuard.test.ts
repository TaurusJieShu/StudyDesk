import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CrashGuard } from '../../src/core/crashGuard';

describe('CrashGuard process listeners', () => {
  it('installs only one listener per process event across guard instances', () => {
    const target = new EventEmitter();
    const first = new CrashGuard({ logPath: 'unused' }, target);
    const second = new CrashGuard({ logPath: 'unused' }, target);
    const uncaught = vi.spyOn(first, 'handleUncaughtException').mockImplementation(() => undefined);
    const rejection = vi
      .spyOn(first, 'handleUnhandledRejection')
      .mockImplementation(() => undefined);

    first.install();
    first.install();
    second.install();
    second.uninstall();
    expect(first.isInstalled).toBe(true);
    expect(second.isInstalled).toBe(false);
    expect(target.listenerCount('uncaughtException')).toBe(1);
    expect(target.listenerCount('unhandledRejection')).toBe(1);
    target.emit('uncaughtException', 'first failure');
    target.emit('unhandledRejection', 'second failure');
    expect(uncaught).toHaveBeenCalledExactlyOnceWith('first failure');
    expect(rejection).toHaveBeenCalledExactlyOnceWith('second failure');

    first.uninstall();
    expect(target.listenerCount('uncaughtException')).toBe(0);
    expect(target.listenerCount('unhandledRejection')).toBe(0);
    second.install();
    expect(second.isInstalled).toBe(true);
    expect(target.listenerCount('uncaughtException')).toBe(1);
    expect(target.listenerCount('unhandledRejection')).toBe(1);
    second.uninstall();
  });

  it('rolls back a partial registration before another guard retries', () => {
    const target = new EventEmitter();
    const on = target.on.bind(target);
    vi.spyOn(target, 'on')
      .mockImplementationOnce(on)
      .mockImplementationOnce(() => {
        throw new Error('synthetic registration failure');
      });
    const first = new CrashGuard({ logPath: 'unused' }, target);
    const second = new CrashGuard({ logPath: 'unused' }, target);

    first.install();
    expect(first.isInstalled).toBe(false);
    expect(target.listenerCount('uncaughtException')).toBe(0);
    second.install();
    expect(second.isInstalled).toBe(true);
    expect(target.listenerCount('uncaughtException')).toBe(1);
    expect(target.listenerCount('unhandledRejection')).toBe(1);
    second.uninstall();
  });
});

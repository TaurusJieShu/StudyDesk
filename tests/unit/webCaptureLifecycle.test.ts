import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createWebCapturePlugin, type WebContentsLike } from '../../src/plugins/web-capture';

function contents(): WebContentsLike & EventEmitter {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false, getURL: () => '', getTitle: () => '', reload: () => {},
    insertCSS: async () => '', executeJavaScript: async () => undefined
  }) as WebContentsLike & EventEmitter;
}

describe('web capture window lifecycle', () => {
  it('removes listeners when changing or closing the course view', () => {
    const first = contents();
    const second = contents();
    let current = first;
    const plugin = createWebCapturePlugin({
      getWebContents: () => current, getSession: () => null, getExtensionDir: () => ''
    });
    plugin.attach();
    expect(first.listenerCount('did-navigate')).toBe(1);
    plugin.attach();
    expect(first.listenerCount('did-navigate')).toBe(1);
    current = second;
    plugin.attach();
    expect(first.listenerCount('did-navigate')).toBe(0);
    expect(second.listenerCount('did-navigate')).toBe(1);
    plugin.detach();
    expect(second.listenerCount('did-navigate')).toBe(0);
    plugin.attach();
    plugin.dispose();
    expect(second.listenerCount('did-navigate')).toBe(0);
  });
});

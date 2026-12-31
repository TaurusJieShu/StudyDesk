import { contextBridge, ipcRenderer } from 'electron';

/**
 * Minimal preload bridge for the isolated trusted local background recorder
 * surface (`resources/bg-recorder/recorder.html`).
 *
 * Exposes ONLY four narrow message primitives; no Node/fs/shell/settings/IPC
 * invoke access is granted to this surface, and remote course pages never
 * load this preload.
 */
const CHANNELS = {
  command: 'sd-bg-recorder:cmd',
  reply: 'sd-bg-recorder:reply',
  chunk: 'sd-bg-recorder:chunk',
  event: 'sd-bg-recorder:event'
} as const;

contextBridge.exposeInMainWorld('sdBgRecorder', {
  sendChunk(sessionId: string, sampleRate: number, chunk: Float32Array): void {
    ipcRenderer.send(CHANNELS.chunk, { sessionId, sampleRate, chunk });
  },
  sendEvent(sessionId: string, event: string, detail?: Record<string, unknown>): void {
    ipcRenderer.send(CHANNELS.event, { sessionId, event, detail: detail ?? null });
  },
  onCommand(handler: (cmd: unknown) => void): void {
    ipcRenderer.on(CHANNELS.command, (_ev, msg: unknown) => {
      handler(msg);
    });
  },
  reply(reqId: number, payload: unknown): void {
    ipcRenderer.send(CHANNELS.reply, { reqId, payload });
  }
});

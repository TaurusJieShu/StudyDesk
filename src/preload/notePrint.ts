import { contextBridge, ipcRenderer } from 'electron';

export interface NotePrintPayload {
  meta: {
    title: string;
    eyebrow?: string;
    subject?: string;
    course?: string;
    lesson?: string;
    date?: string;
    tags: string[];
  };
  markdown: string;
  assetKeys: string[];
}

export interface NotePrintBridge {
  getPayload(): Promise<NotePrintPayload>;
  notifyReady(status: { ok: boolean; error?: string }): void;
}

const api: NotePrintBridge = Object.freeze({
  getPayload: () => ipcRenderer.invoke('note-print:get-payload') as Promise<NotePrintPayload>,
  notifyReady: (status: { ok: boolean; error?: string }) => {
    ipcRenderer.send('note-print:ready', {
      ok: Boolean(status?.ok),
      ...(typeof status?.error === 'string' && status.error ? { error: status.error } : {})
    });
  }
});

contextBridge.exposeInMainWorld('studydeskNotePrint', api);

import { contextBridge, ipcRenderer } from 'electron';
import type { Rect } from '../entities/card/geometry';
import type { SelectorApi } from '../shared/api';
import { IPC } from '../shared/ipc';

const api: SelectorApi = {
  complete: (rect: Rect) => ipcRenderer.send(IPC.SelectionComplete, rect),
  cancel: () => ipcRenderer.send(IPC.SelectionCancel),
  onReset: (listener) => {
    const wrapped = (): void => listener();
    ipcRenderer.on(IPC.SelectorReset, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC.SelectorReset, wrapped);
    };
  }
};

contextBridge.exposeInMainWorld('selectorApi', api);

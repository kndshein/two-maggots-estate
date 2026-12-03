// The renderer's only door to core. Exposes `window.twerk`; nothing else.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { EVENT_CHANNEL, INVOKE_CHANNEL } from '../shared/channels';
import type { AppEvent, IpcResult, TwerkApi } from '../shared/ipc';

const api: TwerkApi = {
  async invoke(channel, input) {
    const res = (await ipcRenderer.invoke(INVOKE_CHANNEL, channel, input)) as IpcResult<never>;
    if (!res.ok) throw new Error(res.error);
    return res.value;
  },
  onEvent(listener) {
    const wrapped = (_e: IpcRendererEvent, event: AppEvent) => listener(event);
    ipcRenderer.on(EVENT_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, wrapped);
  },
};

contextBridge.exposeInMainWorld('twerk', api);

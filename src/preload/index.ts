// The renderer's only door to core. Exposes `window.twerk`; nothing else.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { EVENT_CHANNEL, INVOKE_CHANNEL, PTY_CHANNEL_PREFIX } from '../shared/channels';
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
  onTerminalData(terminalId, listener) {
    // Only ids main handed out (UUIDs): no listening on arbitrary channels.
    if (!/^[0-9a-f-]{36}$/i.test(terminalId)) throw new Error('Not a terminal id');
    const channel = PTY_CHANNEL_PREFIX + terminalId;
    const wrapped = (_e: IpcRendererEvent, data: string) => listener(data);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
};

contextBridge.exposeInMainWorld('twerk', api);

import type { TwerkApi } from '../shared/ipc';

declare global {
  interface Window {
    twerk: TwerkApi;
  }
}

/** The preload API. The renderer reaches core only through this. */
export const twerk: TwerkApi = window.twerk;

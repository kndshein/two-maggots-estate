import type { EstateApi } from '../shared/ipc';

declare global {
  interface Window {
    estate: EstateApi;
  }
}

/** The preload API. The renderer reaches core only through this. */
export const estate: EstateApi = window.estate;

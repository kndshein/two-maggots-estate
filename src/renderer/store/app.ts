import { create } from 'zustand';
import type { EngineLogin, OpenTerminal } from '../../shared/ipc';

interface AppState {
  logins: EngineLogin[];
  /** Agents whose session is open in a terminal. */
  terminals: OpenTerminal[];
  /** Last error to show in the toast, if any. */
  error: string | null;
  setLogins(logins: EngineLogin[]): void;
  setTerminals(terminals: OpenTerminal[]): void;
  showError(error: string | null): void;
}

export const useAppState = create<AppState>((set) => ({
  logins: [],
  terminals: [],
  error: null,
  setLogins: (logins) => set({ logins }),
  setTerminals: (terminals) => set({ terminals }),
  showError: (error) => set({ error }),
}));

/** Runs an action and shows its error, if any, instead of throwing. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    useAppState.getState().showError(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

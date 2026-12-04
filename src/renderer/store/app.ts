import { create } from 'zustand';
import type { EngineLogin, OpenTerminal } from '../../shared/ipc';
import type { IssueTime } from '../../shared/models';

interface AppState {
  logins: EngineLogin[];
  /** Time kept per issue not yet logged. */
  issueTimes: IssueTime[];
  /** Agents whose session is open in a terminal. */
  terminals: OpenTerminal[];
  /** Last error to show in the toast, if any. */
  error: string | null;
  setLogins(logins: EngineLogin[]): void;
  setIssueTimes(issueTimes: IssueTime[]): void;
  setTerminals(terminals: OpenTerminal[]): void;
  showError(error: string | null): void;
}

export const useAppState = create<AppState>((set) => ({
  logins: [],
  issueTimes: [],
  terminals: [],
  error: null,
  setLogins: (logins) => set({ logins }),
  setIssueTimes: (issueTimes) => set({ issueTimes }),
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

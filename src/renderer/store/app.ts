import { create } from 'zustand';
import type { EngineLogin, OpenTerminal, UpdateStatus } from '../../shared/ipc';
import type { LinearSignIn } from '../../shared/linear';
import type { DevServerInfo } from '../../shared/dev-servers';
import type { IssueTime, LongRunningWork, OwnTime, TimeAway, UatRun } from '../../shared/models';

interface AppState {
  logins: EngineLogin[];
  /** Time kept per issue not yet logged. */
  issueTimes: IssueTime[];
  /** The UAT timer running, if any. */
  uat: UatRun | null;
  /** Time away from the app still asked about, oldest first. */
  away: TimeAway[];
  /** The person's time in the app that's on no issue; null until main says. */
  own: OwnTime | null;
  /** Agents whose session is open in a terminal. */
  terminals: OpenTerminal[];
  /** Dev servers the app runs for agents. */
  devServers: DevServerInfo[];
  /** Background work agents have kept running past a check. */
  longRunning: LongRunningWork[];
  /** Where updating stands; null until main says. */
  update: UpdateStatus | null;
  /** A restart to update is under way, from wherever it was clicked. */
  restarting: boolean;
  /** The app's own Linear sign-in; null until main says. */
  linear: LinearSignIn | null;
  /** Last error to show in the toast, if any. */
  error: string | null;
  setLogins(logins: EngineLogin[]): void;
  setIssueTimes(issueTimes: IssueTime[]): void;
  setUat(uat: UatRun | null): void;
  setAway(away: TimeAway[]): void;
  setOwn(own: OwnTime): void;
  setTerminals(terminals: OpenTerminal[]): void;
  setDevServers(devServers: DevServerInfo[]): void;
  setLongRunning(longRunning: LongRunningWork[]): void;
  setUpdate(update: UpdateStatus): void;
  setRestarting(restarting: boolean): void;
  setLinear(linear: LinearSignIn): void;
  showError(error: string | null): void;
}

export const useAppState = create<AppState>((set) => ({
  logins: [],
  issueTimes: [],
  uat: null,
  away: [],
  own: null,
  terminals: [],
  devServers: [],
  longRunning: [],
  update: null,
  restarting: false,
  linear: null,
  error: null,
  setLogins: (logins) => set({ logins }),
  setIssueTimes: (issueTimes) => set({ issueTimes }),
  setUat: (uat) => set({ uat }),
  setAway: (away) => set({ away }),
  setOwn: (own) => set({ own }),
  setTerminals: (terminals) => set({ terminals }),
  setDevServers: (devServers) => set({ devServers }),
  setLongRunning: (longRunning) => set({ longRunning }),
  setUpdate: (update) => set({ update }),
  setRestarting: (restarting) => set({ restarting }),
  setLinear: (linear) => set({ linear }),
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

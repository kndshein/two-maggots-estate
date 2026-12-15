// A machine with no other processes, for tests that build the app: a real scan
// takes seconds on Windows, and would see whatever else the machine runs.

import type { ProcessInfo, ProcessScanner } from '../../src/core/util/processes';

export const noProcesses: ProcessScanner = {
  list: () => Promise.resolve([]),
  portOwners: () => Promise.resolve([]),
  listening: () => Promise.resolve([]),
};

/** A process as a scan shows it: its program is the command line's first word, or its quoted path. */
export const proc = (
  pid: number,
  ppid: number,
  commandLine: string,
  startedAt = 1_000 + pid,
): ProcessInfo => ({
  pid,
  ppid,
  commandLine,
  executable: (/^"([^"]+)"/.exec(commandLine)?.[1] ?? commandLine.split(' ')[0])!,
  startedAt,
});

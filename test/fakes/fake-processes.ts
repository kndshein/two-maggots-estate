// A machine with no other processes, for tests that build the app: a real scan
// takes seconds on Windows, and would see whatever else the machine runs.

import type { ProcessScanner } from '../../src/core/util/processes';

export const noProcesses: ProcessScanner = {
  list: () => Promise.resolve([]),
  portOwners: () => Promise.resolve([]),
  listening: () => Promise.resolve([]),
};

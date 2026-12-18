/**
 * The time limit for a test that runs real programs (git, PowerShell's process
 * scan, icacls, taskkill): their cost isn't the test's own, and it grows with
 * the machine's load. Measured on Windows, one such test takes 1-4 s alone and
 * up to 15 s (git worktrees) or 30 s (process scans) with three full suites
 * running at once, past the 10 s every other test gets. Waits inside such a
 * test wait on the real event, or up to this, so the test's limit is the only one.
 */
export const REAL_WORK_MS = 60_000;

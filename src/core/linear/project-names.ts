// Keeps the Linear project of each issue the person can put time on (ME-205),
// as its client's code comes from the project's name. Room pages and lookups
// tell most as they go (LinearService's `projects`); this asks Linear about the
// rest in the background, and again once a day, as a project can be renamed or
// an issue moved. A failed run (offline, say) tries again on the next tick.
// Offline or signed out, the names last told stay in use.

/** How often it looks for issues to ask about: also how soon a failed run tries again. */
export const PROJECTS_TICK_MS = 10 * 60_000;
/** A project told longer ago than this is asked about again. */
export const PROJECTS_FRESH_MS = 24 * 60 * 60_000;
/** Issues asked about per run, at most: one call each, and calls to Linear go one at a time. */
const PER_RUN = 25;

export interface ProjectNameDeps {
  signedIn(): boolean;
  /** Of the issues the person can pick, those whose project wasn't told since `before`. */
  due(before: number): string[];
  /** Asks Linear, telling each as it comes; throws on a failure. */
  fetch(ids: string[]): Promise<void>;
  now?: () => number;
}

/** Starts asking; returns what stops it. Not on a folder on hold: what's told is saved. */
export function keepProjectNames(deps: ProjectNameDeps): () => void {
  const now = deps.now ?? Date.now;
  let running = false;
  const run = async () => {
    if (running || !deps.signedIn()) return;
    running = true;
    try {
      const ids = deps.due(now() - PROJECTS_FRESH_MS).slice(0, PER_RUN);
      if (ids.length) await deps.fetch(ids);
    } catch {
      // Tried again on the next tick; the names known so far stay.
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), PROJECTS_TICK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

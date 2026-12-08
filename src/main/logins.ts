// Each engine's sign-in, plan and usage limits, for the status bar. Every
// engine is shown the same way, though they report different parts at
// different times: Claude's plan comes from its login check and its limits
// with each reply; Antigravity's limits from `agy usage` and its plan with each
// session. So the last ones known are kept (in settings) across restarts.

import type { EngineId, EngineInfo, EngineUsage, LoginStatus } from '../core/engines/types';
import type { EngineLogin } from '../shared/ipc';

/** How long a login check counts as fresh: agents' turns trigger another once it's older. */
export const USAGE_RECHECK_MS = 60_000;

interface Stored extends EngineUsage {
  /** Whose account these are (an opaque hash), when the engine says. */
  account?: string;
  /** When the limits were reported. */
  limitsAt?: number;
}

interface Settings {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export class Logins {
  private state = new Map<EngineId, EngineLogin>();
  /** Checks under way: a second asker waits for the same one (agy's goes online). */
  private checking = new Map<EngineId, Promise<void>>();

  constructor(
    private readonly deps: {
      engines: Partial<Record<EngineId, EngineInfo>>;
      settings: Settings;
      publish: (logins: EngineLogin[]) => void;
      now?: () => number;
    },
  ) {}

  list(): EngineLogin[] {
    return [...this.state.values()];
  }

  get(id: EngineId): EngineLogin | undefined {
    return this.state.get(id);
  }

  /** Checks every engine; each is shown as it comes, so a slow one doesn't hold up the rest. */
  async refreshAll(): Promise<EngineLogin[]> {
    await Promise.all(Object.values(this.deps.engines).map((e) => this.refresh(e.id)));
    return this.list();
  }

  refresh(id: EngineId): Promise<void> {
    const engine = this.deps.engines[id];
    if (!engine) return Promise.resolve();
    const running = this.checking.get(id);
    if (running) return running;
    const check = engine
      .checkLogin()
      .catch((err: Error): LoginStatus => ({ ok: false, detail: `Couldn't check: ${err.message}` }))
      .then((status) => this.checked(engine, status))
      .finally(() => this.checking.delete(id));
    this.checking.set(id, check);
    return check;
  }

  /** A session reported the plan or limits. */
  reported(id: EngineId, usage: EngineUsage): void {
    const stored = this.remember(id, usage);
    const current = this.state.get(id);
    // Not shown beside a failed check; the next good one shows it.
    if (!current?.ok) return;
    this.state.set(id, { ...current, ...shown(stored, this.now()) });
    this.publish();
  }

  /**
   * An agent of this engine finished a turn: checked again, at most once a
   * minute. That refreshes agy's limits (they come only from `agy usage`), and
   * for every engine confirms who's signed in: limits a session reports don't
   * say whose they are, so a switch to another account shows within a minute.
   */
  turnEnded(id: EngineId): void {
    const last = this.state.get(id)?.checkedAt ?? 0;
    if (this.now() - last < USAGE_RECHECK_MS || this.checking.has(id)) return;
    this.refresh(id).catch(() => undefined);
  }

  private checked(engine: EngineInfo, status: LoginStatus): void {
    let usage: Stored = {};
    if (status.signedOut) {
      // Whoever signs in next may be someone else.
      this.deps.settings.set(key(engine.id), {});
    } else if (status.ok) {
      const before = this.stored(engine.id);
      // Another account: the last one's plan and limits aren't this one's. Only
      // engines that say who's signed in can tell (agy doesn't): for them a
      // switch shows until the new account's session or check reports. A session
      // of the old account still running after a switch could report too.
      if (status.account && before.account && status.account !== before.account) {
        this.deps.settings.set(key(engine.id), {});
      }
      usage = this.remember(engine.id, status, status.account);
    }
    this.state.set(engine.id, {
      engine: engine.id,
      displayName: engine.displayName,
      usageNote: engine.usageNote,
      ok: status.ok,
      detail: status.detail,
      ...shown(usage, this.now()),
      checkedAt: this.now(),
    });
    this.publish();
  }

  private remember(id: EngineId, usage: EngineUsage, account?: string): Stored {
    const before = this.stored(id);
    // No limits this time (a check that doesn't tell them, or agy listing no
    // Gemini lines) leaves the last ones, with their own "as of".
    const fresh = Boolean(usage.limits?.length);
    const next: Stored = {
      account: account ?? before.account,
      plan: usage.plan ?? before.plan,
      limits: fresh ? usage.limits : before.limits,
      limitsAt: fresh ? this.now() : before.limitsAt,
    };
    this.deps.settings.set(key(id), next);
    return next;
  }

  private stored(id: EngineId): Stored {
    const v = this.deps.settings.get(key(id));
    return v && typeof v === 'object' ? (v as Stored) : {};
  }

  private publish(): void {
    this.deps.publish(this.list());
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

const key = (id: EngineId) => `engines.${id}.usage`;

/** What the window gets: never the account hash, nor limits whose window has reset since. */
const shown = (s: Stored, now: number): Pick<EngineLogin, 'plan' | 'limits' | 'limitsAt'> => ({
  plan: s.plan,
  limits: s.limits?.filter((l) => !l.resetsAt || l.resetsAt > now),
  limitsAt: s.limitsAt,
});

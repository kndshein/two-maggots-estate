// Standby names (ME-135): names a small model made up ahead of time, given to
// new agents once the app's own list of names runs out. Kept in the database
// so they outlast a restart, and topped up in the background from the start,
// so making an agent doesn't wait on the model unless the pool is empty.

import type { NamePoolRepo } from '../db';
import { nameKey } from '../../shared/name-key';
import type { NameStyle } from './names';

/** Asks a small model; resolves with its reply. `signal` stops it (the app is closing). */
export type AskModel = (prompt: string, system: string, signal?: AbortSignal) => Promise<string>;

/** Names kept on standby (the person's choice). */
export const POOL_SIZE = 100;
/** Most names asked for in one reply: a long list comes back worse. */
const BATCH = 50;
/** Replies in a row with no new name before refilling gives up, until it tries again. */
const MAX_DRY = 3;
/**
 * Most names an ask lists as already used. Every agent ever named would make
 * the prompt grow without end; the check after the reply is what keeps them out.
 */
const AVOID_HINT = 300;

export interface NamePoolDeps {
  repo: NamePoolRepo;
  style: NameStyle;
  /** Without it no names are made up: the pool only gives what it has. */
  ask?: AskModel;
  /** Names (by nameKey) a new agent can't have now (AgentManager.nameTaken). */
  taken: () => Set<string>;
  size?: number;
  /** After a failed refill, the wait before trying again: doubled each time, up to max. */
  retryMs?: { first: number; max: number };
  log?: (message: string) => void;
}

export class NamePool {
  private refilling: Promise<void> | undefined;
  /** Callers waiting for any name (whenAny): told after each batch, or when it fails. */
  private waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wait: number;
  private readonly closing = new AbortController();

  constructor(private readonly deps: NamePoolDeps) {
    this.wait = this.retry.first;
  }

  private get retry() {
    return this.deps.retryMs ?? { first: 60_000, max: 30 * 60_000 };
  }

  private get size() {
    return this.deps.size ?? POOL_SIZE;
  }

  private get closed() {
    return this.closing.signal.aborted;
  }

  /** The names on standby, oldest first. */
  list(): string[] {
    return this.deps.repo.list(this.deps.style.key);
  }

  /**
   * The oldest standby name `ok` accepts (checked again now: one may have been
   * given by hand since), taken out of the pool, which then tops up.
   */
  take(ok: (name: string) => boolean): string | undefined {
    const names = this.list();
    const i = names.findIndex(ok);
    // Those before it were refused: taken since they were made up, so of no use now.
    this.deps.repo.remove(this.deps.style.key, i === -1 ? names : names.slice(0, i + 1));
    this.refillSoon();
    return names[i];
  }

  /** Puts back a name taken (take) but not given, unless the pool has filled up since. */
  giveBack(name: string): void {
    if (this.list().length < this.size) this.deps.repo.add(this.deps.style.key, [name]);
  }

  /**
   * Tops the pool up in the background, if it's short. After a failure it
   * waits for its retry, unless `now` (what failed has changed: a sign-in).
   */
  refillSoon(opts: { now?: boolean } = {}): void {
    if (this.closed || !this.deps.ask || this.list().length >= this.size) return;
    if (this.timer) {
      if (!opts.now) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.refill().catch((err: Error) => this.deps.log?.(`Couldn't make up standby names: ${err.message}`));
  }

  /**
   * Resolves once a name is on standby, making more if none is (the first
   * batch is enough: the rest come in the background). Rejects with why, if
   * making them fails first.
   */
  whenAny(): Promise<void> {
    if (this.list().length) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      // Told after the first batch; and by how the refill ends, as one already
      // ending (its waiters told) may be the one shared.
      this.waiters.push({ resolve, reject });
      this.refill().then(resolve, reject);
    });
  }

  /** Tops the pool up; one at a time (a call alongside shares it). Rejects with why it couldn't. */
  refill(): Promise<void> {
    this.refilling ??= this.fill().finally(() => {
      this.refilling = undefined;
    });
    return this.refilling;
  }

  close(): void {
    this.closing.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.tell();
  }

  /** Settles the waiters: with an error, or (a batch came, or there's no more coming) for them to look. */
  private tell(err?: Error): void {
    for (const w of this.waiters.splice(0)) {
      if (err) w.reject(err);
      else w.resolve();
    }
  }

  private async fill(): Promise<void> {
    const { ask, style, repo } = this.deps;
    let dry = 0;
    try {
      if (!ask) throw new Error('nothing is set up to make them up');
      while (!this.closed) {
        const have = this.list();
        const need = this.size - have.length;
        if (need <= 0) break;
        const taken = [...this.deps.taken()];
        const hint = [...have, ...style.list, ...taken.slice(-AVOID_HINT)].slice(0, AVOID_HINT);
        const { system, prompt } = style.ask(
          Math.min(need, BATCH),
          hint.map((n) => n.toLowerCase()),
        );
        const reply = await ask(prompt, system, this.closing.signal);
        if (this.closed) break;
        // Checked against what's taken now: an agent may have been named while the model answered.
        const avoid = new Set([...this.deps.taken(), ...this.list(), ...style.list].map(nameKey));
        const fresh = style.parse(reply).filter((n) => !avoid.has(nameKey(n)));
        if (repo.add(style.key, fresh.slice(0, need))) {
          dry = 0;
          this.tell();
        } else if (++dry >= MAX_DRY) throw new Error(`the model gave no new names ${MAX_DRY} times in a row`);
      }
      this.wait = this.retry.first;
      this.tell();
    } catch (err) {
      this.tell(err as Error);
      if (this.closed) return;
      // Without a model, trying again changes nothing.
      if (ask) this.retryLater();
      throw err;
    }
  }

  private retryLater(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refillSoon();
    }, this.wait);
    this.timer.unref?.();
    this.wait = Math.min(this.wait * 2, this.retry.max);
  }
}

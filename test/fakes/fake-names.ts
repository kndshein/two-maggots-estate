// A stand-in for the small model that makes up standby names (NamePool), so
// tests never call a real one.

import type { AskModel } from '../../src/core/agents/name-pool';

/** Made-up names in order: Madea, Madeb, … Madeaa, … (single words, as the real ones). */
export function madeUpName(i: number): string {
  let s = '';
  for (let n = i; ; n = Math.floor(n / 26) - 1) {
    s = String.fromCharCode(97 + (n % 26)) + s;
    if (n < 26) break;
  }
  return `Made${s}`;
}

/**
 * A fake model. `reply` gives each answer from how many names were asked for
 * and the ask's number (0 first); by default, fresh names in order. Setting
 * `fail`, or throwing in `reply`, fails the asks, as being offline would.
 */
export function fakeNameModel(reply?: (count: number, call: number) => string[]) {
  let next = 0;
  const fresh = (count: number) => Array.from({ length: count }, () => madeUpName(next++));
  const model: { ask: AskModel; asks: { prompt: string; system: string }[]; fail?: Error } = {
    asks: [],
    ask: async (prompt, system) => {
      const call = model.asks.push({ prompt, system }) - 1;
      if (model.fail) throw model.fail;
      const count = Number(/Make up (\d+) new names/.exec(prompt)?.[1] ?? 0);
      return (reply ? reply(count, call) : fresh(count)).join('\n');
    },
  };
  return model;
}

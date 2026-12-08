import { describe, expect, it } from 'vitest';
import type { EngineId, EngineInfo, LoginStatus } from '../../src/core/engines/types';
import { Logins, USAGE_RECHECK_MS } from '../../src/main/logins';
import { loginSummary, loginTooltip, nextReset } from '../../src/renderer/usage-format';
import type { EngineLogin } from '../../src/shared/ipc';

const HOUR = 3_600_000;

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function fakeEngine(id: EngineId, name: string, statuses: LoginStatus[]) {
  let calls = 0;
  const engine = {
    id,
    displayName: name,
    usageNote: `${name}'s usage note.`,
    checkLogin: async () => {
      calls++;
      return statuses[Math.min(calls, statuses.length) - 1]!;
    },
  } as unknown as EngineInfo;
  return { engine, calls: () => calls };
}

function board(engines: Partial<Record<EngineId, EngineInfo>>, settings = new Map<string, unknown>()) {
  let now = 1_000 * HOUR;
  const published: EngineLogin[][] = [];
  const logins = new Logins({
    engines,
    settings: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) },
    publish: (l) => published.push(l),
    now: () => now,
  });
  return { logins, settings, published, tick: (ms: number) => (now += ms), now: () => now };
}

const limits = (left: number, resetsAt: number) => [
  { window: 'weekly' as const, leftPercent: left, resetsAt },
  { window: '5-hour' as const, leftPercent: left, resetsAt },
];

describe('engine logins in the status bar', () => {
  it('adds what sessions report to what the check said, and keeps both across restarts', async () => {
    const claude = fakeEngine('claude', 'Claude Code', [
      { ok: true, detail: 'Signed in', plan: 'Max', account: 'aaa' },
    ]);
    const b = board({ claude: claude.engine });
    await b.logins.refreshAll();
    expect(b.logins.get('claude')).toMatchObject({ ok: true, plan: 'Max', limits: undefined });

    b.logins.reported('claude', { limits: limits(96, b.now() + HOUR) });
    expect(b.logins.get('claude')).toMatchObject({ plan: 'Max', limits: limits(96, b.now() + HOUR) });
    // The window never sees the account hash.
    expect(JSON.stringify(b.published.at(-1))).not.toContain('aaa');

    // Next start: the check still has no limits, so the last ones show, with when they're from.
    const again = board({ claude: claude.engine }, b.settings);
    await again.logins.refreshAll();
    expect(again.logins.get('claude')).toMatchObject({ plan: 'Max', limitsAt: expect.any(Number) });
    expect(again.logins.get('claude')?.limits).toHaveLength(2);
  });

  it('forgets the plan and limits when signed out, or when another account signs in', async () => {
    const claude = fakeEngine('claude', 'Claude Code', [
      { ok: true, detail: 'Signed in', plan: 'Max', account: 'aaa' },
      { ok: true, detail: 'Signed in', plan: 'Pro', account: 'bbb' },
      { ok: false, signedOut: true, detail: 'Not logged in.' },
      { ok: true, detail: 'Signed in', plan: 'Pro', account: 'bbb' },
    ]);
    const b = board({ claude: claude.engine });
    await b.logins.refresh('claude');
    b.logins.reported('claude', { limits: limits(3, b.now() + HOUR) });

    await b.logins.refresh('claude'); // another account
    expect(b.logins.get('claude')).toMatchObject({ plan: 'Pro', limits: undefined });

    b.logins.reported('claude', { limits: limits(50, b.now() + HOUR) });
    await b.logins.refresh('claude'); // signed out
    expect(b.logins.get('claude')).toMatchObject({ ok: false, plan: undefined, limits: undefined });
    await b.logins.refresh('claude'); // back: nothing old comes back
    expect(b.logins.get('claude')).toMatchObject({ ok: true, plan: 'Pro', limits: undefined });
  });

  it('remembers what a session reports while the check is failing, and shows it once the check is good', async () => {
    const agy = fakeEngine('antigravity', 'Antigravity', [
      { ok: false, detail: 'Could not run `agy usage`' },
      { ok: true, detail: 'Signed in', limits: limits(97, 1_000 * HOUR + HOUR) },
    ]);
    const b = board({ antigravity: agy.engine });
    await b.logins.refresh('antigravity');
    b.logins.reported('antigravity', { plan: 'Google AI Pro' });
    expect(b.logins.get('antigravity')?.plan).toBeUndefined();
    await b.logins.refresh('antigravity');
    expect(b.logins.get('antigravity')).toMatchObject({ plan: 'Google AI Pro', limits: expect.any(Array) });
  });

  it('keeps the plan through a check that fails without signing out (a network blip)', async () => {
    const agy = fakeEngine('antigravity', 'Antigravity', [
      { ok: true, detail: 'Signed in', limits: limits(97, 1_000 * HOUR + 10 * HOUR) },
      { ok: false, detail: "Couldn't read `agy usage`: timeout" },
      { ok: true, detail: 'Signed in', limits: limits(95, 1_000 * HOUR + 10 * HOUR) },
    ]);
    const b = board({ antigravity: agy.engine });
    await b.logins.refresh('antigravity');
    b.logins.reported('antigravity', { plan: 'Google AI Pro' });
    await b.logins.refresh('antigravity');
    expect(b.logins.get('antigravity')).toMatchObject({ ok: false, plan: undefined });
    await b.logins.refresh('antigravity');
    expect(b.logins.get('antigravity')).toMatchObject({ ok: true, plan: 'Google AI Pro' });
  });

  it('shows a check that throws as a failed one, and still finishes the others', async () => {
    const broken = {
      id: 'antigravity',
      displayName: 'Antigravity',
      checkLogin: () => Promise.reject(new Error('agy not found')),
    } as unknown as EngineInfo;
    const claude = fakeEngine('claude', 'Claude Code', [{ ok: true, detail: 'Signed in', plan: 'Max' }]);
    const b = board({ claude: claude.engine, antigravity: broken });
    const all = await b.logins.refreshAll();
    expect(all.find((l) => l.engine === 'antigravity')).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/agy not found/),
    });
    expect(all.find((l) => l.engine === 'claude')).toMatchObject({ ok: true });
  });

  it('runs one check at a time per engine', async () => {
    const agy = fakeEngine('antigravity', 'Antigravity', [{ ok: true, detail: 'Signed in' }]);
    const b = board({ antigravity: agy.engine });
    await Promise.all([
      b.logins.refresh('antigravity'),
      b.logins.refresh('antigravity'),
      b.logins.refreshAll(),
    ]);
    expect(agy.calls()).toBe(1);
  });

  it("checks again after an agent's turn only when the last check is over a minute old", async () => {
    const agy = fakeEngine('antigravity', 'Antigravity', [
      { ok: true, detail: 'Signed in', limits: limits(97, 1_000 * HOUR + 10 * HOUR) },
    ]);
    const b = board({ antigravity: agy.engine });
    await b.logins.refresh('antigravity');
    b.logins.turnEnded('antigravity');
    expect(agy.calls()).toBe(1);
    b.tick(USAGE_RECHECK_MS + 1);
    b.logins.turnEnded('antigravity');
    await Promise.resolve();
    expect(agy.calls()).toBe(2);
  });

  it('notices a switch to another Claude account within a minute, though limits arrive with every reply', async () => {
    const claude = fakeEngine('claude', 'Claude Code', [
      { ok: true, detail: 'Signed in', plan: 'Max', account: 'aaa' },
      { ok: true, detail: 'Signed in', plan: 'Pro', account: 'bbb' },
    ]);
    const b = board({ claude: claude.engine });
    await b.logins.refresh('claude');
    // Replies keep bringing fresh limits...
    for (let i = 0; i < 3; i++) {
      b.tick(30_000);
      b.logins.reported('claude', { limits: limits(90, b.now() + HOUR) });
      b.logins.turnEnded('claude');
    }
    // ...but the sign-in is still checked once it's a minute old.
    await until(() => b.logins.get('claude')?.plan === 'Pro');
    expect(claude.calls()).toBe(2);
    expect(b.logins.get('claude')?.limits).toBeUndefined();
  });

  it('a check that brings no limits (or fails) still counts as recent', async () => {
    const claude = fakeEngine('claude', 'Claude Code', [{ ok: true, detail: 'Signed in', plan: 'Max' }]);
    const b = board({ claude: claude.engine });
    await b.logins.refresh('claude');
    b.logins.turnEnded('claude');
    b.logins.turnEnded('claude');
    expect(claude.calls()).toBe(1);
  });

  it('leaves out limits whose window has reset since they were reported', async () => {
    const claude = fakeEngine('claude', 'Claude Code', [{ ok: true, detail: 'Signed in', plan: 'Max' }]);
    const b = board({ claude: claude.engine });
    await b.logins.refresh('claude');
    b.logins.reported('claude', {
      limits: [
        { window: '5-hour', leftPercent: 3, resetsAt: b.now() + HOUR },
        { window: 'weekly', leftPercent: 40, resetsAt: b.now() + 100 * HOUR },
      ],
    });
    b.tick(2 * HOUR);
    await b.logins.refresh('claude');
    expect(b.logins.get('claude')?.limits).toEqual([
      { window: 'weekly', leftPercent: 40, resetsAt: expect.any(Number) },
    ]);
  });
});

describe('status bar wording', () => {
  const now = 1_000 * HOUR;
  const login = (over: Partial<EngineLogin>): EngineLogin => ({
    engine: 'claude',
    displayName: 'Claude Code',
    usageNote: 'Usage updates when a Claude agent replies; Recheck checks the sign-in.',
    ok: true,
    detail: 'Signed in',
    checkedAt: now,
    ...over,
  });

  it("says in the tooltip where each engine's usage comes from, with or without limits", async () => {
    const claude = fakeEngine('claude', 'Claude Code', [{ ok: true, detail: 'Signed in', plan: 'Max' }]);
    const b = board({ claude: claude.engine });
    await b.logins.refreshAll();
    const checked = b.logins.get('claude')!;
    expect(checked.usageNote).toBe("Claude Code's usage note.");
    expect(loginTooltip(checked, now).split('\n').at(-1)).toBe("Claude Code's usage note.");

    const withLimits = login({ plan: 'Max', limits: limits(96, now + HOUR) });
    expect(loginTooltip(withLimits, now).split('\n').at(-1)).toBe(withLimits.usageNote);
    // A failed check's tooltip is only what's wrong.
    expect(loginTooltip(login({ ok: false, detail: 'Not logged in.' }), now)).toBe('Not logged in.');
  });

  it('reads the same for every engine: plan, then weekly and 5-hour left', () => {
    const claude = login({ plan: 'Max', limits: limits(96, now + HOUR).reverse() });
    const agy = login({
      engine: 'antigravity',
      displayName: 'Antigravity',
      plan: 'Google AI Pro',
      limits: limits(97, now + HOUR),
    });
    expect(loginSummary(claude, now)).toBe('Max · 96% weekly, 96% 5-hour left');
    expect(loginSummary(agy, now)).toBe('Google AI Pro · 97% weekly, 97% 5-hour left');
  });

  it('says what is wrong for a bad login, and what is still missing otherwise', () => {
    expect(loginSummary(login({ ok: false, detail: 'Not logged in.' }), now)).toBe('Not logged in.');
    const bare = login({ engine: 'antigravity', displayName: 'Antigravity' });
    expect(loginSummary(bare, now)).toBe('Signed in');
    expect(loginTooltip(bare, now)).toContain('Limits show once Antigravity reports them.');
  });

  it('hides a limit once its window resets, and says when the next one does', () => {
    const l = login({
      plan: 'Max',
      limits: [
        { window: '5-hour', leftPercent: 3, resetsAt: now + HOUR },
        { window: 'weekly', leftPercent: 40, resetsAt: now + 100 * HOUR },
      ],
    });
    expect(nextReset([l], now)).toBe(now + HOUR);
    expect(loginSummary(l, now + 2 * HOUR)).toBe('Max · 40% weekly left');
  });
});

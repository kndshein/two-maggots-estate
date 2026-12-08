import { describe, expect, it } from 'vitest';
import type { EngineLogin } from '../../src/shared/ipc';
import { loginEntry, loginLabel, loginTooltip, nextReset, resetClock } from '../../src/renderer/usage-format';

// Local times, so the tests read the same in any time zone.
const at = (h: number, m = 0) => new Date(2026, 11, 8, h, m).getTime();
const NOW = at(13);

const login = (over: Partial<EngineLogin> = {}): EngineLogin => ({
  engine: 'claude',
  displayName: 'Claude Code',
  usageNote: 'Usage updates when a Claude agent replies; Recheck checks the sign-in.',
  ok: true,
  detail: 'Signed in',
  plan: 'Max',
  limits: [
    { window: 'weekly', leftPercent: 93, resetsAt: new Date(2026, 11, 12, 9).getTime() },
    { window: '5-hour', leftPercent: 40, resetsAt: at(15, 40) },
  ],
  limitsAt: at(12, 30),
  checkedAt: NOW,
  ...over,
});

describe('the reset clock', () => {
  it('reads 12-hour time short and lowercase, without :00', () => {
    expect(resetClock(at(15, 40), 'en-US')).toBe('3:40pm');
    expect(resetClock(at(9), 'en-US')).toBe('9am');
    expect(resetClock(at(0, 5), 'en-US')).toBe('12:05am');
  });

  it('keeps 24-hour time as the locale writes it', () => {
    expect(resetClock(at(15, 40), 'en-GB')).toBe('15:40');
    expect(resetClock(at(9), 'en-GB')).toBe('9:00');
  });

  it('keeps a period the locale writes first where it is', () => {
    expect(resetClock(at(15, 40), 'zh-TW')).toBe('下午3:40');
    expect(resetClock(at(9), 'zh-TW')).toBe('上午9');
  });

  it('drops :00 whatever digits the locale uses', () => {
    expect(resetClock(at(9), 'ar-EG')).toBe('٩ص');
    expect(resetClock(at(15, 40), 'ar-EG')).toBe('٣:٤٠م');
  });
});

describe("an engine's entry in the status bar", () => {
  it('shows the short name, the 5-hour limit left and when it resets', () => {
    expect(loginEntry(login(), NOW, 'en-US')).toBe('Claude 5h 40% ↻3:40pm');
    expect(loginEntry(login(), NOW, 'en-GB')).toBe('Claude 5h 40% ↻15:40');
    expect(loginEntry(login({ engine: 'antigravity', displayName: 'Antigravity' }), NOW, 'en-US')).toBe(
      'Antigravity 5h 40% ↻3:40pm',
    );
  });

  it('reads the same whatever order the engine lists its limits in', () => {
    const reversed = login({ limits: [...login().limits!].reverse() });
    expect(loginEntry(reversed, NOW, 'en-US')).toBe('Claude 5h 40% ↻3:40pm');
    expect(loginTooltip(reversed, NOW)).toBe(loginTooltip(login(), NOW));
  });

  it('leaves out the reset when it isn’t known', () => {
    const l = login({ limits: [{ window: '5-hour', leftPercent: 40 }] });
    expect(loginEntry(l, NOW, 'en-US')).toBe('Claude 5h 40%');
  });

  it('shows just the name with no 5-hour limit yet, or once it has reset', () => {
    expect(loginEntry(login({ limits: undefined }), NOW)).toBe('Claude');
    expect(loginEntry(login({ limits: [login().limits![0]!] }), NOW)).toBe('Claude');
    expect(loginEntry(login(), at(15, 40), 'en-US')).toBe('Claude');
  });

  it('never shows the plan or the weekly limit', () => {
    const entry = loginEntry(login(), NOW, 'en-US');
    expect(entry).not.toContain('Max');
    expect(entry).not.toContain('93');
  });

  it('says error when the login failed, whatever the reason', () => {
    const l = login({ ok: false, detail: 'Not logged in. Run `claude` in a terminal.' });
    expect(loginEntry(l, NOW)).toBe('Claude: error');
    expect(loginLabel(l, NOW)).toBe('Claude: error. Not logged in. Run `claude` in a terminal.');
  });

  it('spells the entry out for screen readers', () => {
    expect(loginLabel(login(), NOW, 'en-US')).toBe('Claude: 40% of the 5-hour limit left, resets at 3:40pm');
    expect(loginLabel(login({ limits: [{ window: '5-hour', leftPercent: 40 }] }), NOW)).toBe(
      'Claude: 40% of the 5-hour limit left',
    );
    // Not reported yet and reset since read the same: there's no current one either way.
    expect(loginLabel(login({ limits: undefined }), NOW)).toBe('Claude: Signed in, no current 5-hour limit');
    expect(loginLabel(login(), at(15, 40))).toBe('Claude: Signed in, no current 5-hour limit');
  });
});

describe("an engine's tooltip", () => {
  it('keeps the plan, both limits with their resets, when they were reported and where usage comes from', () => {
    const lines = loginTooltip(login(), NOW).split('\n');
    expect(lines[0]).toBe('Claude Code: Signed in (Max)');
    expect(lines[1]).toMatch(/^Weekly limit: 93% left, resets /);
    expect(lines[2]).toMatch(/^5-hour limit: 40% left, resets /);
    expect(lines[3]).toMatch(/^As of /);
    expect(lines.at(-1)).toBe(login().usageNote);
  });

  it('keeps the weekly limit once the 5-hour one has reset', () => {
    const tooltip = loginTooltip(login(), at(16));
    expect(tooltip).toMatch(/Weekly limit: 93% left/);
    expect(tooltip).not.toMatch(/5-hour/);
  });

  it('says limits show once reported when there are none, and the detail when the login failed', () => {
    expect(loginTooltip(login({ limits: undefined }), NOW)).toContain(
      'Limits show once Claude Code reports them.',
    );
    expect(loginTooltip(login({ ok: false, detail: 'Not logged in.' }), NOW)).toBe('Not logged in.');
  });
});

describe('the next reset', () => {
  it('is the soonest one still ahead, across engines and windows', () => {
    const other = login({
      engine: 'antigravity',
      limits: [{ window: '5-hour', leftPercent: 80, resetsAt: at(14) }],
    });
    expect(nextReset([login(), other], NOW)).toBe(at(14));
    expect(nextReset([login()], at(16))).toBe(new Date(2026, 11, 12, 9).getTime());
    expect(nextReset([login({ limits: undefined })], NOW)).toBeUndefined();
  });
});

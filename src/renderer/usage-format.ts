// The status bar's words for each engine's login. Every engine reads the same:
// its plan, then how much of its weekly and 5-hour limits is left.

import type { EngineLogin } from '../shared/ipc';
import type { UsageLimit } from '../shared/agent-events';

const ORDER: UsageLimit['window'][] = ['weekly', '5-hour'];

/** A limit from an earlier report whose window has since reset says nothing about now. */
function current(l: EngineLogin, w: UsageLimit['window'], now: number): UsageLimit | undefined {
  const limit = l.limits?.find((x) => x.window === w);
  return limit && !(limit.resetsAt && limit.resetsAt <= now) ? limit : undefined;
}

/** Every engine reads the same: its plan, then how much of each limit is left. */
export function loginSummary(l: EngineLogin, now: number): string {
  if (!l.ok) return l.detail;
  const limits = ORDER.flatMap((w) => {
    const limit = current(l, w, now);
    return limit ? [`${limit.leftPercent}% ${w}`] : [];
  });
  return [l.plan ?? l.detail, limits.length ? `${limits.join(', ')} left` : null].filter(Boolean).join(' · ');
}

export function loginTooltip(l: EngineLogin, now: number): string {
  if (!l.ok) return l.detail;
  const lines = [`${l.displayName}: ${l.detail}${l.plan ? ` (${l.plan})` : ''}`];
  const shown = ORDER.flatMap((w) => {
    const limit = current(l, w, now);
    if (!limit) return [];
    const reset = limit.resetsAt ? `, resets ${new Date(limit.resetsAt).toLocaleString()}` : '';
    return [`${w[0]!.toUpperCase()}${w.slice(1)} limit: ${limit.leftPercent}% left${reset}`];
  });
  lines.push(...shown);
  if (shown.length && l.limitsAt) lines.push(`As of ${new Date(l.limitsAt).toLocaleString()}.`);
  if (!shown.length) lines.push(`Limits show once ${l.displayName} reports them.`);
  lines.push(l.usageNote);
  return lines.join('\n');
}

/** When the next shown limit resets (and should drop out of the bar), if any. */
export function nextReset(logins: EngineLogin[], now: number): number | undefined {
  const times = logins.flatMap((l) => (l.limits ?? []).map((x) => x.resetsAt ?? 0)).filter((t) => t > now);
  return times.length ? Math.min(...times) : undefined;
}

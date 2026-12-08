// The status bar's words for each engine's login. Every engine reads the same:
// the bar shows only what changes during the day (the 5-hour limit and when it
// resets); the plan, the weekly limit and the rest wait in the tooltip.

import type { EngineLogin } from '../shared/ipc';
import type { UsageLimit } from '../shared/agent-events';
import { ENGINE_LABEL } from './status';

const ORDER: UsageLimit['window'][] = ['weekly', '5-hour'];

/** A limit from an earlier report whose window has since reset says nothing about now. */
function current(l: EngineLogin, w: UsageLimit['window'], now: number): UsageLimit | undefined {
  const limit = l.limits?.find((x) => x.window === w);
  return limit && !(limit.resetsAt && limit.resetsAt <= now) ? limit : undefined;
}

/**
 * A time of day in the locale's own 12- or 24-hour style, as short as it
 * reads: "3:40pm", "9am", "15:40". No day: a 5-hour reset is never more than
 * 5 hours off.
 */
export function resetClock(at: number, locale?: string): string {
  const parts = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).formatToParts(at);
  const period = parts.find((p) => p.type === 'dayPeriod');
  if (!period) return parts.map((p) => p.value).join('');
  const hour = parts.findIndex((p) => p.type === 'hour');
  const minute = parts.findIndex((p) => p.type === 'minute');
  const time =
    parts[minute]!.value === '00'
      ? parts[hour]!.value
      : parts
          .slice(Math.min(hour, minute), Math.max(hour, minute) + 1)
          .map((p) => p.value)
          .join('');
  return `${time}${period.value.toLowerCase()}`;
}

/** The engine's entry in the bar: "Claude 5h 40% ↻3:40pm", "Claude" before any 5-hour limit, "Claude: error". */
export function loginEntry(l: EngineLogin, now: number, locale?: string): string {
  const name = ENGINE_LABEL[l.engine];
  if (!l.ok) return `${name}: error`;
  const limit = current(l, '5-hour', now);
  if (!limit) return name;
  const reset = limit.resetsAt ? ` ↻${resetClock(limit.resetsAt, locale)}` : '';
  return `${name} 5h ${limit.leftPercent}%${reset}`;
}

/** The entry spelled out for screen readers, which don't read the tooltip reliably. */
export function loginLabel(l: EngineLogin, now: number, locale?: string): string {
  const name = ENGINE_LABEL[l.engine];
  if (!l.ok) return `${name}: error. ${l.detail}`;
  const limit = current(l, '5-hour', now);
  if (!limit) return `${name}: ${l.detail}, no 5-hour limit reported yet`;
  const reset = limit.resetsAt ? `, resets at ${resetClock(limit.resetsAt, locale)}` : '';
  return `${name}: ${limit.leftPercent}% of the 5-hour limit left${reset}`;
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

/** When the next shown limit resets (and should drop out of the bar or its tooltip), if any. */
export function nextReset(logins: EngineLogin[], now: number): number | undefined {
  const times = logins.flatMap((l) => (l.limits ?? []).map((x) => x.resetsAt ?? 0)).filter((t) => t > now);
  return times.length ? Math.min(...times) : undefined;
}

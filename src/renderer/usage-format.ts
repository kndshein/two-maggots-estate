// The status bar's words for each engine's login. Every engine reads the same:
// the bar shows only what changes during the day (the 5-hour limit and when it
// resets); the plan, the weekly limit and the rest wait in the tooltip.

import type { EngineLogin } from '../shared/ipc';
import type { UsageLimit } from '../shared/agent-events';
import { ENGINE_LABEL } from './status';

const ORDER: UsageLimit['window'][] = ['weekly', '5-hour'];

/** A limit from an earlier report whose window has since reset says nothing about now. */
export function current(l: EngineLogin, w: UsageLimit['window'], now: number): UsageLimit | undefined {
  const limit = l.limits?.find((x) => x.window === w);
  return limit && !(limit.resetsAt && limit.resetsAt <= now) ? limit : undefined;
}

// One formatter per locale, made once: making one is far slower than using it, and a chat
// formats a time for each of its messages (ME-218).
const clockFormats = new Map<string | undefined, Intl.DateTimeFormat>();
function clockFormat(locale?: string): Intl.DateTimeFormat {
  let f = clockFormats.get(locale);
  if (!f)
    clockFormats.set(locale, (f = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' })));
  return f;
}

/**
 * A time of day in the locale's own 12- or 24-hour style and order, as short as
 * it reads: "3:40pm", "9am", "15:40", "下午3:40". No day: a 5-hour reset is
 * never more than 5 hours off.
 */
export function resetClock(at: number, locale?: string): string {
  const parts = clockFormat(locale).formatToParts(at);
  const p = parts.findIndex((x) => x.type === 'dayPeriod');
  if (p < 0) return parts.map((x) => x.value).join('');
  // Checked on the date, not the digits, which needn't be Latin.
  const onTheHour = new Date(at).getMinutes() === 0;
  const hour = parts.findIndex((x) => x.type === 'hour');
  const kept = parts.filter((x, i) => {
    // On the hour, drop the minutes and the separator before them: "9am", not "9:00am".
    if (onTheHour && (x.type === 'minute' || (x.type === 'literal' && parts[i + 1]?.type === 'minute'))) {
      return false;
    }
    // A period after the time joins it ("3:40pm"); one written first keeps its spacing.
    return !(p > hour && i === p - 1 && x.type === 'literal' && !x.value.trim());
  });
  return kept.map((x) => (x.type === 'dayPeriod' ? x.value.toLocaleLowerCase(locale) : x.value)).join('');
}

/** A time that may be days off (a weekly or quota reset): resetClock, with the day once it isn't today. */
export function laterClock(at: number, now: number, locale?: string): string {
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return resetClock(at, locale);
  return `${day.toLocaleDateString(locale, { weekday: 'short' })} ${resetClock(at, locale)}`;
}

/** The entry spelled out for screen readers, which don't read the tooltip reliably. */
export function loginLabel(l: EngineLogin, now: number, locale?: string): string {
  const name = ENGINE_LABEL[l.engine];
  if (!l.ok) return `${name}: error. ${l.detail}`;
  const limit = current(l, '5-hour', now);
  if (!limit) return `${name}: ${l.detail}, no current 5-hour limit`;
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

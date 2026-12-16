// Date formatters, made once each: making one is far slower than using it, and a chat formats
// times for each of its messages (ME-218).

/**
 * The computer's time zone now. A formatter keeps the zone it was made in, while Date's getters
 * (midnight, the year, the minutes) follow the computer's, so a formatter is kept per zone: after
 * a trip, the times and their "Today" agree.
 */
export const currentZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

const made = new Map<string, Intl.DateTimeFormat>();

/** The formatter for `options` (always the same ones for a `name`) in `locale` and `zone`. */
export function dateFormat(
  name: string,
  options: Intl.DateTimeFormatOptions,
  locale?: string,
  zone = currentZone(),
): Intl.DateTimeFormat {
  const key = `${name}|${locale ?? ''}|${zone}`;
  let f = made.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone });
    } catch {
      // A zone the computer couldn't tell ("Etc/Unknown") is refused when given back: use its default.
      f = new Intl.DateTimeFormat(locale, options);
    }
    made.set(key, f);
  }
  return f;
}

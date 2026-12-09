// Local calendar days, for core (time per issue, tokens) and the renderer alike.

/** Local midnight starting the day `days` from the one `at` falls on (-1: yesterday's, 1: tomorrow's). */
export function midnight(at: number, days = 0): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

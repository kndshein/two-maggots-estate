// Reading tool-call inputs, which differ by engine: Claude's keys, then
// Antigravity's (as seen from `agy`: Path, CommandLine, Content).

export function inputString(input: unknown, ...keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  for (const k of keys) {
    const v = (input as Record<string, unknown>)[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

/** The file a tool call works on, if it names one. */
export function toolFile(input: unknown): string | undefined {
  return inputString(input, 'file_path', 'notebook_path', 'Path');
}

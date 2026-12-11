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

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/');
}

function clip(s: string, max = 80): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** The thing a tool call acts on, in a line: the chat's collapsed card, and the majordomo's read_chat. */
export function toolTarget(tool: string, input: unknown): string {
  const file = toolFile(input);
  if (file) return shortPath(file);
  const command = inputString(input, 'CommandLine');
  if (command) return clip(command);
  switch (tool) {
    case 'Bash':
      return clip(inputString(input, 'command') ?? '');
    case 'Grep':
    case 'Glob':
      return clip(inputString(input, 'pattern') ?? '');
    case 'WebFetch':
      return clip(inputString(input, 'url') ?? '');
    case 'WebSearch':
      return clip(inputString(input, 'query') ?? '');
    default:
      return clip(inputString(input, 'description', 'path', 'prompt') ?? '');
  }
}

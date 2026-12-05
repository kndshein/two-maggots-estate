// Short labels for tool calls: "Edit src/app.ts", "Bash npm test".

function str(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const v = (input as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : undefined;
}

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/');
}

function clip(s: string, max = 80): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** The file a tool call works on: Claude's names, then Antigravity's. */
export function toolFile(input: unknown): string | undefined {
  return str(input, 'file_path') ?? str(input, 'notebook_path') ?? str(input, 'Path');
}

/** The thing a tool call acts on, for the collapsed one-line card. */
export function toolTarget(tool: string, input: unknown): string {
  const file = toolFile(input);
  if (file) return shortPath(file);
  const command = str(input, 'CommandLine');
  if (command) return clip(command);
  switch (tool) {
    case 'Bash':
      return clip(str(input, 'command') ?? '');
    case 'Grep':
    case 'Glob':
      return clip(str(input, 'pattern') ?? '');
    case 'WebFetch':
      return clip(str(input, 'url') ?? '');
    case 'WebSearch':
      return clip(str(input, 'query') ?? '');
    default:
      return clip(str(input, 'description') ?? str(input, 'path') ?? str(input, 'prompt') ?? '');
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/** Old/new text for edit tools, so the card can show a small diff. */
export function editDiff(tool: string, input: unknown): { old: string; new: string }[] | null {
  if (tool === 'Edit') {
    const o = str(input, 'old_string');
    const n = str(input, 'new_string');
    return o !== undefined && n !== undefined ? [{ old: o, new: n }] : null;
  }
  if (tool === 'MultiEdit' && input && typeof input === 'object') {
    const edits = (input as { edits?: unknown }).edits;
    if (!Array.isArray(edits)) return null;
    return edits.map((e) => ({ old: str(e, 'old_string') ?? '', new: str(e, 'new_string') ?? '' }));
  }
  if (tool === 'Write' || tool === 'write_file') {
    const c = str(input, 'content') ?? str(input, 'Content');
    return c !== undefined ? [{ old: '', new: c }] : null;
  }
  return null;
}

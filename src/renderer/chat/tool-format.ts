// How the chat shows tool calls: durations, and small diffs for edit tools.
// The one-line labels ("Edit src/app.ts", "Bash npm test") are shared with the
// majordomo's read_chat, so they live in shared/tool-input.

export { toolFile, toolTarget } from '../../shared/tool-input';

function str(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const v = (input as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : undefined;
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

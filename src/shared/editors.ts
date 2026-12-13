// Code editors a room card's code button can open a room's folder in: each by
// the command it puts on PATH. Settings offers these, or any other command.

export const EDITORS = [
  { command: 'code', name: 'VS Code' },
  { command: 'cursor', name: 'Cursor' },
  { command: 'zed', name: 'Zed' },
] as const;

export const DEFAULT_EDITOR = EDITORS[0].command;

/**
 * A command main runs through cmd on Windows (main/open-room), so nothing that
 * could chain, redirect or expand into another command: a name on PATH or a
 * path to the editor, spaces allowed.
 */
export const editorCommand = /^[^"&|<>^%!;`$\r\n]+$/;

/** The editor's name, or the command itself for one Settings doesn't list. */
export function editorName(command: string): string {
  return EDITORS.find((e) => e.command === command)?.name ?? command;
}

// A room card's open buttons: the room's folder in File Explorer, or in the
// code editor Settings names.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { shell } from 'electron';
import { isOnPath } from '../core/engines/executable';
import { buildAgentEnv } from '../core/env';
import { EDITORS, editorCommand, editorName } from '../shared/editors';

export async function openInExplorer(folder: string): Promise<void> {
  const error = await shell.openPath(folder);
  if (error) throw new Error(`Couldn’t open ${folder}: ${error}`);
}

/**
 * Starts the editor on the folder and leaves it running. On Windows through
 * cmd, since editors' commands there are often .cmd files: the setting's own
 * check (shared/editors) keeps the command to one that can't chain another,
 * and the folder goes in as a variable, which cmd expands once and never reads
 * as more of the command, so a % or & in its name stays part of the name.
 * Elsewhere it's run directly, with no shell.
 */
export async function openInEditor(command: string, folder: string): Promise<void> {
  if (!editorCommand.test(command)) throw new Error(`“${command}” isn’t a command the app can run.`);
  const found = path.isAbsolute(command) ? existsSync(command) : await isOnPath(command);
  if (!found) {
    throw new Error(
      `Couldn’t find ${editorName(command)} (${command}) on this computer. Choose another editor in Settings.`,
    );
  }
  const options = { detached: true, stdio: 'ignore', windowsHide: true } as const;
  const child =
    process.platform === 'win32'
      ? spawn(`"${command}" "%ESTATE_OPEN_FOLDER%"`, {
          ...options,
          shell: true,
          // A trailing backslash would escape the closing quote (C:\ would reach the editor as C:").
          env: { ...buildAgentEnv(), ESTATE_OPEN_FOLDER: folder.replace(/\\$/, '\\.') },
        })
      : spawn(command, [folder], { ...options, env: buildAgentEnv() });
  child.on('error', (err) => console.error('[estate] could not start the editor', command, err));
  child.unref();
}

/** The commands of the editors Settings offers that are on PATH. */
export async function editorsFound(): Promise<string[]> {
  const found = await Promise.all(EDITORS.map(async (e) => ((await isOnPath(e.command)) ? e.command : null)));
  return found.filter((c) => c !== null);
}

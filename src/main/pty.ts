// Starts pseudo-terminals with node-pty, for the Terminal tab.

import { execFileSync } from 'node:child_process';
import { spawn } from 'node-pty';
import type { PtyLike, SpawnPty } from '../core/terminal/terminal-service';

export const spawnPty: SpawnPty = (file, args, o): PtyLike => {
  const pty = spawn(file, args, {
    name: 'xterm-256color',
    cwd: o.cwd,
    cols: o.cols,
    rows: o.rows,
    env: o.env,
    // On Windows, node-pty's default ConPTY path kills by forking a helper,
    // which the packaged app forbids (its RunAsNode fuse is off). With its own
    // conpty.dll and OpenConsole.exe it closes the pseudoconsole directly.
    useConptyDll: true,
  });
  return {
    onData: (listener) => pty.onData(listener),
    onExit: (listener) => pty.onExit(listener),
    write: (data) => pty.write(data),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: () => {
      if (process.platform === 'win32') {
        // End the whole process tree first and wait for it, so the agent's
        // folder is free (for Archive) once this returns.
        try {
          execFileSync('taskkill', ['/pid', String(pty.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          // Already gone.
        }
      }
      // Then close the pseudoconsole and its pipes.
      try {
        pty.kill();
      } catch {
        // Already closed.
      }
    },
  };
};

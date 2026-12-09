// Starts pseudo-terminals with node-pty, for the Terminal tab.

import { spawn } from 'node-pty';
import type { PtyLike, SpawnPty } from '../core/terminal/terminal-service';
import { killTreeSync } from '../core/util/kill-tree';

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
        killTreeSync(pty.pid);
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

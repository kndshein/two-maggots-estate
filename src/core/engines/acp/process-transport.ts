// An ACP transport over a child process's stdin and stdout.

import { execFile, spawn } from 'node:child_process';
import type { AcpTransport } from './connection';

/** How much of the process's stderr to keep for error messages. */
const STDERR_TAIL = 2_000;
/** After the process exits, how long to wait for its output pipes to close. */
const EXIT_GRACE_MS = 1_000;

export interface ProcessTransportOptions {
  cwd: string;
  /** Always from buildAgentEnv(): API keys stripped (hard rule 1). */
  env: Record<string, string>;
  /** How long close() waits after closing stdin before killing the process. */
  stopTimeoutMs: number;
}

export function processTransport(file: string, args: string[], opts: ProcessTransportOptions): AcpTransport {
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderr = '';
  let lineCb: (line: string) => void = () => undefined;
  let closeCb: (detail?: string) => void = () => undefined;
  let exited = false;
  const gone = new Promise<void>((resolve) => {
    const end = (detail?: string) => {
      if (exited) return;
      exited = true;
      closeCb(detail);
      resolve();
    };
    let settling = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settling) return;
      settling = true;
      if (buffer.trim()) lineCb(buffer.replace(/\r$/, ''));
      buffer = '';
      const tail = stderr.trim().split(/\r?\n/).slice(-3).join('\n');
      // A tick later, so a reply in that last line is handled before the connection counts as closed.
      setImmediate(() => end(code === 0 || signal ? undefined : tail || `exit code ${code}`));
    };
    child.on('error', (err) => end(err.message));
    // Normally 'close': by then stdout has been read to the end.
    child.on('close', settle);
    // But something the CLI started can keep its stdout open after it exits:
    // don't wait on that forever.
    child.on('exit', (code, signal) => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(code, signal);
      }, EXIT_GRACE_MS).unref?.();
    });
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
      lineCb(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  // Writing after the process died raises EPIPE here rather than crashing the app.
  child.stdin.on('error', () => undefined);

  const kill = () => {
    // Not a process that has already exited: Windows may have given its pid to another.
    if (exited || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      // The whole tree: the CLI may have started commands of its own.
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () =>
        child.kill(),
      );
    } else {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref?.();
    }
  };

  return {
    send(line) {
      if (!exited && child.stdin.writable) child.stdin.write(`${line}\n`);
    },
    onLine(cb) {
      lineCb = cb;
    },
    onClose(cb) {
      closeCb = cb;
    },
    async close() {
      if (exited) return;
      child.stdin.end();
      const timer = setTimeout(kill, opts.stopTimeoutMs);
      timer.unref?.();
      await gone;
      clearTimeout(timer);
    },
    async kill() {
      kill();
      await gone;
    },
  };
}

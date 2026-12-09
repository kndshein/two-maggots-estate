// How a room's dev server starts: its command, the flag that sets its port,
// and the port it's used to. Worked out from the worktree's package.json,
// unless the room's settings say otherwise.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoomDevConfig } from '../../shared/models';

export type Framework = 'astro' | 'vite' | 'next' | 'other';

/** The port each framework starts on by itself, so a room's port matches what its README says. */
export const DEFAULT_PORT: Record<Framework, number> = { astro: 4321, vite: 5173, next: 3000, other: 3000 };

/** What the dev script runs. Electron apps (ME-97) and scripts with nothing to serve get no server. */
export function detectFramework(script: string): Framework | 'electron' {
  if (/\belectron(-vite|-forge)?\b/.test(script)) return 'electron';
  if (/\bastro\b/.test(script)) return 'astro';
  if (/\bnext\b/.test(script)) return 'next';
  if (/\bvite\b/.test(script)) return 'vite';
  return 'other';
}

/** Arguments after `npm run dev --` that put the server on `port`, and only there. */
function portArgs(framework: Framework, port: number): string {
  switch (framework) {
    case 'astro':
      return ` -- --port ${port}`;
    case 'vite':
      // Without it, vite takes the next port when this one's taken, and the URL given out is wrong.
      return ` -- --port ${port} --strictPort`;
    case 'next':
      return ` -- -p ${port}`;
    default:
      // Most servers read PORT from the environment (set for every server).
      return '';
  }
}

export interface DevSetup {
  framework: Framework;
  /** The command for a port: the room's own, or `npm run dev` with the port flag. */
  command(port: number): string;
  /** The room's command, or the dev script it runs. */
  label: string;
  /** engines.node from package.json. */
  engines: string | null;
}

export type DevSetupResult = ({ ok: true } & DevSetup) | { ok: false; reason: string };

interface PackageJson {
  scripts?: Record<string, string>;
  engines?: { node?: string };
}

function readPackage(dir: string): PackageJson | null {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as PackageJson;
  } catch {
    return null;
  }
}

/** The "dev" script in `dir`'s package.json, if any. */
export function devScriptOf(dir: string): string | null {
  return readPackage(dir)?.scripts?.dev ?? null;
}

/** How a server for `dir` (an agent's worktree, or the room's folder) starts, or why it can't. */
export function devSetup(
  dir: string,
  config: RoomDevConfig,
  opts: { needModules?: boolean } = {},
): DevSetupResult {
  const pkg = readPackage(dir);
  const engines = pkg?.engines?.node ?? null;
  const custom = config.command?.trim();
  if (custom) {
    const framework = detectFramework(custom);
    const fw: Framework = framework === 'electron' ? 'other' : framework;
    return {
      ok: true,
      framework: fw,
      label: custom,
      engines,
      command: (port) => custom.replaceAll('{port}', String(port)),
    };
  }
  if (!pkg) return { ok: false, reason: 'It has no package.json, so there is no dev script to run.' };
  const script = pkg.scripts?.dev;
  if (!script) return { ok: false, reason: 'Its package.json has no "dev" script.' };
  const framework = detectFramework(script);
  if (framework === 'electron')
    return { ok: false, reason: `Its dev script starts an Electron app ("${script}"), not a web server.` };
  if (opts.needModules && !existsSync(join(dir, 'node_modules')))
    return {
      ok: false,
      reason: 'Its worktree has no node_modules yet. Run npm install there first (the agent can).',
    };
  return {
    ok: true,
    framework,
    label: `npm run dev (${script})`,
    engines,
    command: (port) => `npm run dev${portArgs(framework, port)}`,
  };
}

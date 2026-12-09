// Which Node a room's dev server runs on. Repos pin different versions
// (engines.node, .nvmrc), and the machine's own `node` may not fit them.
// Never switches nvm itself: the chosen version's folder goes first on PATH,
// for the server alone.

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Version = [number, number, number];

export interface NodeInstall {
  version: string;
  /** The folder holding the node executable; null for the machine's own `node` on PATH. */
  dir: string | null;
}

export function parseVersion(v: string): Version | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

function cmp(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

type Bound = { op: '>=' | '<' | '<=' | '>'; v: Version };

/** A partial version (22, 22.3, 22.x) as its lower bound and the first version past it. */
function partial(s: string): { lo: Version; hi: Version | null } | null {
  const parts = s.replace(/^v/, '').split('.');
  const nums: number[] = [];
  for (const p of parts) {
    if (p === '' || p === 'x' || p === 'X' || p === '*') break;
    if (!/^\d+$/.test(p)) return null;
    nums.push(Number(p));
  }
  if (nums.length === 0) return { lo: [0, 0, 0], hi: null };
  const lo: Version = [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
  if (nums.length === 3) return { lo, hi: null };
  const hi: Version = nums.length === 1 ? [lo[0] + 1, 0, 0] : [lo[0], lo[1] + 1, 0];
  return { lo, hi };
}

function bounds(comp: string): Bound[] | null {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(comp);
  if (!m) return null;
  const op = m[1] ?? '';
  const p = partial(m[2] ?? '');
  if (!p) return null;
  const exact = p.hi === null && /^v?\d+\.\d+\.\d+/.test(m[2] ?? '');
  const upper = (hi: Version | null): Bound[] => (hi ? [{ op: '<', v: hi }] : []);
  switch (op) {
    case '>=':
      return [{ op: '>=', v: p.lo }];
    case '>':
      return exact ? [{ op: '>', v: p.lo }] : p.hi ? [{ op: '>=', v: p.hi }] : [{ op: '>', v: p.lo }];
    case '<':
      return [{ op: '<', v: p.lo }];
    case '<=':
      return exact ? [{ op: '<=', v: p.lo }] : upper(p.hi ?? p.lo);
    case '^': {
      const [maj, min] = p.lo;
      const hi: Version = maj > 0 ? [maj + 1, 0, 0] : [0, min + 1, 0];
      return [
        { op: '>=', v: p.lo },
        { op: '<', v: hi },
      ];
    }
    case '~': {
      const hi: Version = p.hi && p.hi[1] === 0 && p.hi[2] === 0 ? p.hi : [p.lo[0], p.lo[1] + 1, 0];
      return [
        { op: '>=', v: p.lo },
        { op: '<', v: hi },
      ];
    }
    default:
      // "22", "22.x", "=22.3.1": the versions it names.
      return exact
        ? [
            { op: '>=', v: p.lo },
            { op: '<=', v: p.lo },
          ]
        : [{ op: '>=', v: p.lo }, ...upper(p.hi)];
  }
}

function holds(v: Version, b: Bound): boolean {
  const c = cmp(v, b.v);
  return b.op === '>=' ? c >= 0 : b.op === '>' ? c > 0 : b.op === '<' ? c < 0 : c <= 0;
}

/** Whether a version is in an npm range (`>=22.12`, `^20 || >=22`, `18 - 20`, `22.x`). Unreadable ranges allow any. */
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  return range.split('||').some((alt) => {
    const set = alt.trim();
    if (!set || set === '*') return true;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set);
    const comps = hyphen
      ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
      : set.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
    for (const c of comps) {
      const b = bounds(c);
      if (b === null) return true;
      if (!b.every((x) => holds(v, x))) return false;
    }
    return true;
  });
}

/** Whether a version is the one a short pin names: "22" matches 22.x.y, "24.13" matches 24.13.y. */
export function matchesPin(version: string, pin: string): boolean {
  const p = partial(pin.trim());
  return p !== null && satisfies(version, p.hi ? `>=${p.lo.join('.')} <${p.hi.join('.')}` : p.lo.join('.'));
}

function newest(installs: NodeInstall[]): NodeInstall | undefined {
  return [...installs].sort((a, b) => cmp(parseVersion(b.version)!, parseVersion(a.version)!))[0];
}

export type NodePick = { ok: true; install: NodeInstall; why: string } | { ok: false; reason: string };

/**
 * The room's setting first, then the repo's pin (.nvmrc or .node-version),
 * then the machine's own node if it fits engines.node, then the newest
 * installed version that does.
 */
export function pickNode(o: {
  setting: string | null;
  pin: string | null;
  engines: string | null;
  system: NodeInstall | null;
  installed: NodeInstall[];
}): NodePick {
  const all = [...(o.system ? [o.system] : []), ...o.installed].filter((i) => parseVersion(i.version));
  const have = () =>
    all.length
      ? `Installed: ${[...new Set(all.map((i) => i.version))].join(', ')}.`
      : 'No Node install was found.';
  const byPin = (pin: string, from: string): NodePick => {
    const fits = all.filter((i) => matchesPin(i.version, pin));
    // The machine's own node, if it's the version asked for, else the newest that is.
    const pick = fits.find((i) => i.dir === null) ?? newest(fits);
    return pick
      ? { ok: true, install: pick, why: `${from} asks for Node ${pin}` }
      : { ok: false, reason: `${from} asks for Node ${pin}, which isn't installed. ${have()}` };
  };
  if (o.setting) return byPin(o.setting, 'The room’s setting');
  // lts/* and other names nvm resolves online: go by engines instead.
  if (o.pin && parseVersion(o.pin)) return byPin(o.pin.replace(/^v/, ''), 'The repo’s .nvmrc');
  if (o.engines) {
    const range = o.engines;
    if (o.system && satisfies(o.system.version, range))
      return { ok: true, install: o.system, why: `the machine's Node fits engines.node (${range})` };
    const pick = newest(o.installed.filter((i) => satisfies(i.version, range)));
    return pick
      ? { ok: true, install: pick, why: `engines.node asks for ${range}` }
      : {
          ok: false,
          reason: `package.json's engines.node asks for Node ${range}, which isn't installed. ${have()}`,
        };
  }
  if (o.system) return { ok: true, install: o.system, why: "the machine's Node" };
  const pick = newest(o.installed);
  return pick ? { ok: true, install: pick, why: 'the newest installed Node' } : { ok: false, reason: have() };
}

/** The repo's pin, from .nvmrc or .node-version. */
export function readPin(dir: string): string | null {
  for (const f of ['.nvmrc', '.node-version']) {
    const file = join(dir, f);
    if (!existsSync(file)) continue;
    const line = readFileSync(file, 'utf8').split(/\r?\n/)[0]?.trim();
    if (line) return line;
  }
  return null;
}

export interface NodeFinder {
  /** The machine's own `node`, and the versions a version manager installed. */
  installs(): Promise<{ system: NodeInstall | null; installed: NodeInstall[] }>;
}

function versionDirs(root: string | undefined, bin: (dir: string) => string): NodeInstall[] {
  if (!root || !existsSync(root)) return [];
  try {
    return readdirSync(root)
      .filter((d) => /^v\d+\.\d+\.\d+$/.test(d))
      .map((d) => ({ version: d.slice(1), dir: bin(join(root, d)) }))
      .filter(
        (i) => i.dir !== null && existsSync(join(i.dir, process.platform === 'win32' ? 'node.exe' : 'node')),
      );
  } catch {
    return [];
  }
}

/** nvm-windows, nvm, and the `node` on PATH. */
export const systemNode: NodeFinder = {
  async installs() {
    const installed =
      process.platform === 'win32'
        ? versionDirs(process.env.NVM_HOME ?? join(process.env.APPDATA ?? homedir(), 'nvm'), (d) => d)
        : versionDirs(join(process.env.NVM_DIR ?? join(homedir(), '.nvm'), 'versions', 'node'), (d) =>
            join(d, 'bin'),
          );
    const version = await new Promise<string | null>((resolve) => {
      execFile('node', ['--version'], { windowsHide: true, timeout: 10_000 }, (err, out) =>
        resolve(err ? null : String(out).trim()),
      );
    });
    const parsed = version && parseVersion(version);
    return { system: parsed ? { version: parsed.join('.'), dir: null } : null, installed };
  },
};

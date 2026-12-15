// Runs agy at low integrity on Windows, so that neither agy nor any command it
// runs can change the person's files (only folders already labelled Low, like
// AppData\LocalLow; the network it can still reach): a process started from a program file
// labelled Low runs at low integrity, and so does everything it starts. Such a
// process can still read most files, but can write only to folders labelled
// Low. agy's own sandbox can't start at low integrity, so agy offers no auto
// mode there: the app answers its prompts (read-only.ts).
//
// agy keeps its conversations in its data folder, which it must write. The
// person's own (~/.gemini) isn't labelled Low, so agents get one of their own.
// Only the folders agy writes in it are Low. Some files in them decide what agy
// does unasked, or starts: the app owns those, and checks them before every
// turn and every answer, since an agent's command could replace them.

import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

/** Runs a program and returns what it printed. Fails if it exits non-zero. */
export type RunProgram = (file: string, args: string[]) => Promise<string>;

const runProgram: RunProgram = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${String(stderr || stdout).trim() || err.message}`));
      else resolve(String(stdout));
    });
  });

const icacls = (): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');

/**
 * icacls names the label in English ("Mandatory Label\Low Mandatory Level").
 * On a Windows in another language the check fails, and agents refuse to start
 * rather than run unchecked.
 */
const LOW_LABEL = /Mandatory Label\\Low Mandatory Level/i;
const MEDIUM_LABEL = /Mandatory Label\\Medium Mandatory Level/i;

/**
 * agy's settings for agents: ask before every action, which the app then
 * answers. A setting like `always-proceed` would run actions unasked, past the
 * app's refusals.
 */
export const AGENT_SETTINGS = `${JSON.stringify({ toolPermission: 'request-review' }, null, 2)}\n`;

/**
 * The folders in agy's data folder that it writes. The data folder itself
 * stays Medium, so an agent can't swap these for its own, or add files agy
 * reads beside them. Inside them it can: the app checks the files it owns.
 */
const AGY_WRITES = ['antigravity-cli', 'config'];

/** agy's files the app owns, as paths in its data folder. */
const OWNED: Array<{ path: string[]; content: string }> = [
  { path: ['antigravity-cli', 'settings.json'], content: AGENT_SETTINGS },
  // No MCP servers: one an agent listed here would start with every later agent. Empty, as agy makes it.
  { path: ['config', 'mcp_config.json'], content: '' },
];

const COPY = /^agy-\d+-\d+\.exe(\.\d+\.tmp)?$/;

/** Why Antigravity agents can't run on this system, if they can't. */
export function lowIntegrityUnsupported(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') return undefined;
  return 'Antigravity agents run only on Windows for now: the app keeps them read-only with Windows’ low integrity, which this system doesn’t have.';
}

export interface LowIntegrity {
  /** The low-integrity copy of agy to run in its place: made (or renewed after an update) as needed. */
  program(exe: string): Promise<string>;
  /**
   * Gets ready the folders agy writes: its own data folder (for `--gemini-dir`),
   * with the app's files in it put back if they were changed, and variables
   * pointing temp files and caches at folders a low-integrity process can write.
   */
  prepare(): Promise<{ geminiDir: string; env: Record<string, string> }>;
  /** Which of the app's files in agy's data folder were changed since, if any was. */
  tampered(): Promise<string | undefined>;
}

/**
 * Keeps, in `dir`, a copy of agy labelled Low, named by the original's size
 * and time so an updated agy gets a fresh copy. Each start checks the copy's
 * label, so a copy that lost it never runs.
 */
export function lowIntegrity(dir: string, run: RunProgram = runProgram): LowIntegrity {
  const making = new Map<string, Promise<string>>();
  const lowDir = join(dir, 'low');
  const geminiDir = join(dir, 'gemini');
  const owned = OWNED.map(({ path, content }) => ({ file: join(geminiDir, ...path), content }));
  const env = {
    TEMP: join(lowDir, 'temp'),
    TMP: join(lowDir, 'temp'),
    npm_config_cache: join(lowDir, 'npm-cache'),
    // Read-only git commands then don't refresh the index, which they couldn't write.
    GIT_OPTIONAL_LOCKS: '0',
  };
  // One at a time: another start's rewrite of a file would be unlabelled when this one checks it.
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(task);
    queue = next;
    return next;
  };

  const isLow = async (path: string): Promise<boolean> => LOW_LABEL.test(await run(icacls(), [path]));

  /** Inherited by whatever is made inside, so agy and its commands can write there. */
  const labelLow = async (folder: string): Promise<void> => {
    if (await isLow(folder)) return;
    await run(icacls(), [folder, '/setintegritylevel', '(OI)(CI)Low']);
    if (!(await isLow(folder))) throw new Error(`Couldn’t label ${folder} low integrity.`);
  };

  /** Labelled Medium, a file can't be edited from low integrity, though it can be replaced. */
  const changed = async ({ file, content }: { file: string; content: string }): Promise<boolean> =>
    !existsSync(file) ||
    readFileSync(file, 'utf8') !== content ||
    !MEDIUM_LABEL.test(await run(icacls(), [file]));

  /**
   * Made in the data folder, where no low process can open it, and only then
   * moved in: written in place, it would be Low until labelled, long enough
   * for an agent's command to open it and keep writing to it after.
   */
  const own = async (f: { file: string; content: string }): Promise<void> => {
    if (!(await changed(f))) return;
    const tmp = join(geminiDir, `${basename(f.file)}.${process.pid}.tmp`);
    writeFileSync(tmp, f.content);
    await run(icacls(), [tmp, '/setintegritylevel', 'Medium']);
    renameSync(tmp, f.file);
    if (await changed(f)) throw new Error(`Couldn’t write ${f.file} for Antigravity agents.`);
  };

  const setUp = async (): Promise<void> => {
    const writes = AGY_WRITES.map((d) => join(geminiDir, d));
    for (const folder of [env.TEMP, env.npm_config_cache, ...writes]) mkdirSync(folder, { recursive: true });
    if (await isLow(geminiDir)) {
      throw new Error(
        `${geminiDir} is labelled low integrity, so agents could change agy’s settings. Delete it, and the app will make it again.`,
      );
    }
    for (const folder of [lowDir, ...writes]) await labelLow(folder);
    for (const f of owned) await own(f);
  };

  /** Copies that are no longer the current one, unless a session still runs them (Windows won't delete those). */
  const tidy = (keep: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === keep || !COPY.test(name)) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // In use: tried again next time.
      }
    }
  };

  const make = async (exe: string, name: string): Promise<string> => {
    const target = join(dir, name);
    if (!existsSync(target)) {
      mkdirSync(dir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      copyFileSync(exe, tmp);
      await run(icacls(), [tmp, '/setintegritylevel', 'Low']);
      renameSync(tmp, target);
      tidy(name);
    }
    return target;
  };

  return {
    async program(exe) {
      const st = statSync(exe);
      const name = `agy-${st.size}-${Math.floor(st.mtimeMs)}.exe`;
      // Shared while it's being made; after that, make() finds it, or makes it again if it was deleted.
      let made = making.get(name);
      if (!made) {
        made = make(exe, name).finally(() => making.delete(name));
        making.set(name, made);
      }
      const target = await made;
      if (!(await isLow(target))) {
        throw new Error(
          `The copy of agy at ${target} isn’t labelled low integrity, so it could change files. Delete it, and the app will make it again.`,
        );
      }
      return target;
    },

    async prepare() {
      await oneAtATime(setUp);
      return { geminiDir, env: { ...env } };
    },

    tampered() {
      return oneAtATime(async () => {
        for (const f of owned) if (await changed(f)) return `${f.file} was changed`;
        return undefined;
      });
    },
  };
}

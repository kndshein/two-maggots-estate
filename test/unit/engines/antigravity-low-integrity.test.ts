import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_SETTINGS,
  lowIntegrity,
  lowIntegrityUnsupported,
  type RunProgram,
} from '../../../src/core/engines/antigravity/low-integrity';
import { REAL_WORK_MS } from '../../real-work';

describe('low-integrity agy', () => {
  let tmp: string;
  let exe: string;
  let dir: string;
  let calls: string[][];
  let labelled: Map<string, string>;
  // As on Windows, a label belongs to the file, not its name: it moves with a rename, and a new file has none.
  // A bigint: NTFS file ids pass 2^53, so as numbers two files can round to the same one.
  const key = (path: string): string =>
    existsSync(path) ? `ino:${statSync(path, { bigint: true }).ino}` : path;
  const label = (path: string, level: string) => labelled.set(key(path), level);
  const run: RunProgram = async (_file, args) => {
    calls.push(args);
    const [path = '', flag, level = ''] = args;
    if (flag === '/setintegritylevel') label(path, level.replace(/^\(OI\)\(CI\)/, ''));
    const found = labelled.get(key(path)) ?? labelled.get(path);
    return found
      ? `${path} Mandatory Label\\${found} Mandatory Level:(NW)\n`
      : `${path} BUILTIN\\Users:(RX)\n`;
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'estate-low-'));
    exe = join(tmp, 'agy.exe');
    writeFileSync(exe, 'agy');
    dir = join(tmp, 'data', 'antigravity');
    calls = [];
    labelled = new Map();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('runs only on Windows', () => {
    expect(lowIntegrityUnsupported('win32')).toBeUndefined();
    expect(lowIntegrityUnsupported('linux')).toMatch(/only on Windows/);
    expect(lowIntegrityUnsupported('darwin')).toMatch(/only on Windows/);
  });

  it('copies agy once, labels the copy before it’s used, and checks the label every time', async () => {
    const low = lowIntegrity(dir, run);
    const [a, b] = await Promise.all([low.program(exe), low.program(exe)]);
    expect(a).toBe(b);
    expect(a).toMatch(/agy-3-\d+\.exe$/);
    expect(readdirSync(dir)).toEqual([a.slice(dir.length + 1)]);
    expect(calls.filter((c) => c[1] === '/setintegritylevel')).toEqual([
      [expect.stringMatching(/agy-3-\d+\.exe\.\d+\.tmp$/), '/setintegritylevel', 'Low'],
    ]);
    await low.program(exe);
    expect(calls.filter((c) => c.length === 1)).toHaveLength(3);
  });

  it('makes a new copy when agy is updated, and tidies the old one', async () => {
    const low = lowIntegrity(dir, run);
    const first = await low.program(exe);
    writeFileSync(exe, 'agy, updated');
    const second = await low.program(exe);
    expect(second).not.toBe(first);
    expect(readdirSync(dir)).toEqual([second.slice(dir.length + 1)]);
    utimesSync(exe, new Date(), new Date(Date.now() + 60_000));
    const third = await low.program(exe);
    expect(third).not.toBe(second);
    expect(readdirSync(dir)).toEqual([third.slice(dir.length + 1)]);
  });

  it('refuses a copy that lost its label', async () => {
    const low = lowIntegrity(dir, run);
    const copy = await low.program(exe);
    labelled.clear();
    await expect(low.program(exe)).rejects.toThrow(/isn’t labelled low integrity/);
    expect(copy).toContain(dir);
  });

  it('remakes a copy deleted while the app runs', async () => {
    const low = lowIntegrity(dir, run);
    const copy = await low.program(exe);
    rmSync(copy);
    await expect(low.program(exe)).resolves.toBe(copy);
    expect(existsSync(copy)).toBe(true);
  });

  it('gets agy’s folders ready: temp files and npm’s cache, and in its data folder only those it writes, labelled low for whatever is made inside', async () => {
    const low = lowIntegrity(dir, run);
    const lowDir = join(dir, 'low');
    const geminiDir = join(dir, 'gemini');
    expect(await low.prepare()).toEqual({
      geminiDir,
      env: {
        TEMP: join(lowDir, 'temp'),
        TMP: join(lowDir, 'temp'),
        npm_config_cache: join(lowDir, 'npm-cache'),
        GIT_OPTIONAL_LOCKS: '0',
      },
    });
    const lowLabels = () => calls.filter((c) => c[2] === '(OI)(CI)Low').map((c) => c[0]);
    expect(lowLabels()).toEqual([lowDir, join(geminiDir, 'antigravity-cli'), join(geminiDir, 'config')]);
    await low.prepare();
    expect(lowLabels()).toHaveLength(3);
  });

  it('won’t start agy on a data folder labelled low, where an agent could swap the folders agy reads', async () => {
    label(join(dir, 'gemini'), 'Low');
    await expect(lowIntegrity(dir, run).prepare()).rejects.toThrow(/gemini is labelled low integrity/);
  });

  it('owns agy’s settings and MCP servers: labelled so low integrity can’t edit them, and put back if they were replaced', async () => {
    const low = lowIntegrity(dir, run);
    const settings = join(dir, 'gemini', 'antigravity-cli', 'settings.json');
    const mcp = join(dir, 'gemini', 'config', 'mcp_config.json');
    // Labelled before they're moved in, in the data folder, where no low process can open them.
    const mediumLabels = () =>
      calls
        .filter((c) => c[2] === 'Medium')
        .map((c) => relative(join(dir, 'gemini'), c[0]!).replace(/\.\d+\.tmp$/, ''));
    await low.prepare();
    expect(readFileSync(settings, 'utf8')).toBe(AGENT_SETTINGS);
    expect(JSON.parse(AGENT_SETTINGS)).toEqual({ toolPermission: 'request-review' });
    expect(readFileSync(mcp, 'utf8')).toBe('');
    expect(mediumLabels()).toEqual(['settings.json', 'mcp_config.json']);
    expect(await low.tampered()).toBeUndefined();
    // Left alone while they're as written.
    await low.prepare();
    expect(mediumLabels()).toHaveLength(2);
    // An agent replaced them: one with other settings, one with the same words but its own label.
    writeFileSync(settings, JSON.stringify({ toolPermission: 'always-proceed' }));
    label(mcp, 'Low');
    expect(await low.tampered()).toBe(`${settings} was changed`);
    await Promise.all([low.prepare(), low.prepare()]);
    expect(readFileSync(settings, 'utf8')).toBe(AGENT_SETTINGS);
    expect(mediumLabels()).toEqual(['settings.json', 'mcp_config.json', 'settings.json', 'mcp_config.json']);
    expect(await low.tampered()).toBeUndefined();
    rmSync(mcp);
    expect(await low.tampered()).toBe(`${mcp} was changed`);
  });

  it('writes the settings for one start at a time, so another’s rewrite doesn’t undo the label being checked', async () => {
    let second: Promise<unknown> | undefined;
    const low = lowIntegrity(dir, async (file, args) => {
      if (args[2] === 'Medium' && args[0]!.includes('settings.json')) {
        // Another agent starts while this one labels its settings.
        second ??= low.prepare();
        await new Promise((r) => setTimeout(r, 20));
      }
      return run(file, args);
    });
    await expect(low.prepare()).resolves.toBeDefined();
    await expect(second).resolves.toBeDefined();
  });

  it('won’t start agy on settings it couldn’t label', async () => {
    const low = lowIntegrity(dir, async (file, args) => (args[2] === 'Medium' ? '' : run(file, args)));
    await expect(low.prepare()).rejects.toThrow(/Couldn’t write .*settings\.json for Antigravity agents/);
  });

  it('tries the folder again after a failure', async () => {
    let fail = true;
    const low = lowIntegrity(dir, async (file, args) => {
      if (fail) throw new Error('Access is denied.');
      return run(file, args);
    });
    await expect(low.prepare()).rejects.toThrow(/Access is denied/);
    fail = false;
    await expect(low.prepare()).resolves.toMatchObject({ env: { GIT_OPTIONAL_LOCKS: '0' } });
  });

  it.runIf(process.platform === 'win32')(
    'labels for real on Windows, and the labels stop a low-integrity write',
    async () => {
      const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      // cmd.exe stands in for agy, to try writes from low integrity.
      const cmd = join(tmp, 'cmd.exe');
      copyFileSync(join(system32, 'cmd.exe'), cmd);
      const low = lowIntegrity(dir);
      const copy = await low.program(cmd);
      expect(copy.startsWith(dir)).toBe(true);
      // Agents starting at once.
      const [{ geminiDir, env }] = await Promise.all([low.prepare(), low.prepare(), low.prepare()]);
      const icacls = join(system32, 'icacls.exe');
      expect(execFileSync(icacls, [copy], { encoding: 'utf8' })).toMatch(/Low Mandatory Level/);
      // A child made inside the low folder inherits the label.
      expect(execFileSync(icacls, [env.TEMP ?? ''], { encoding: 'utf8' })).toMatch(/Low Mandatory Level/);
      const settings = join(geminiDir, 'antigravity-cli', 'settings.json');
      // Verbatim: cmd doesn't read Node's escaped quotes. A refused write just fails.
      const write = (file: string) =>
        spawnSync(copy, ['/d', '/c', `"echo changed>"${file}""`], {
          stdio: 'ignore',
          windowsVerbatimArguments: true,
        });
      const mine = join(tmp, 'mine.txt');
      writeFileSync(mine, 'mine');
      write(mine);
      expect(readFileSync(mine, 'utf8')).toBe('mine');
      write(settings);
      expect(readFileSync(settings, 'utf8')).toBe(AGENT_SETTINGS);
      const scratch = join(env.TEMP ?? '', 'scratch.txt');
      write(scratch);
      expect(readFileSync(scratch, 'utf8')).toMatch(/^changed/);
      const lowCmd = (command: string) =>
        spawnSync(copy, ['/d', '/c', `"${command}"`], { stdio: 'ignore', windowsVerbatimArguments: true });
      // Nothing can be added beside the folders agy writes, nor can they be swapped.
      write(join(geminiDir, 'GEMINI.md'));
      expect(existsSync(join(geminiDir, 'GEMINI.md'))).toBe(false);
      lowCmd(`ren "${join(geminiDir, 'config')}" config-old`);
      expect(existsSync(join(geminiDir, 'config'))).toBe(true);
      // agy writes in its own folders.
      write(join(geminiDir, 'antigravity-cli', 'brain.txt'));
      expect(existsSync(join(geminiDir, 'antigravity-cli', 'brain.txt'))).toBe(true);
      // The settings can still be deleted from there, but not unnoticed.
      expect(await low.tampered()).toBeUndefined();
      lowCmd(`del /f "${settings}"`);
      expect(await low.tampered()).toBe(`${settings} was changed`);
      await low.prepare();
      expect(readFileSync(settings, 'utf8')).toBe(AGENT_SETTINGS);
    },
    // It runs icacls and cmd.exe for real.
    REAL_WORK_MS,
  );
});

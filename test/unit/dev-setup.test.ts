import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { devScriptOf, devSetup } from '../../src/core/dev/dev-config';
import { matchesPin, pickNode, readPin, satisfies } from '../../src/core/dev/node-versions';
import { DEV_SERVER_PROMPT, devServerTool, workerSession } from '../../src/core/dev/worker-tools';
import type { DevServerService } from '../../src/core/dev/dev-servers';
import type { DevServerInfo } from '../../src/shared/dev-servers';
import type { Agent, Room } from '../../src/shared/models';
import { toolCall } from '../fakes/tool-call';

const noDev = { command: null, node: null, port: null };

describe('dev setup', () => {
  let dir: string;
  const pkg = (p: object, modules = true) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(p));
    if (modules) mkdirSync(join(dir, 'node_modules'), { recursive: true });
  };
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'estate-setup-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('runs npm run dev with each framework’s port flag', () => {
    const cmd = (script: string) => {
      pkg({ scripts: { dev: script } });
      const s = devSetup(dir, noDev);
      return s.ok ? [s.framework, s.command(4000)] : s.reason;
    };
    expect(cmd('astro dev')).toEqual(['astro', 'npm run dev -- --port 4000']);
    expect(cmd('vite')).toEqual(['vite', 'npm run dev -- --port 4000 --strictPort']);
    expect(cmd('next dev')).toEqual(['next', 'npm run dev -- -p 4000']);
    expect(cmd('node server.js')).toEqual(['other', 'npm run dev']);
  });

  it('uses the room’s own command, with {port} filled in', () => {
    const s = devSetup(dir, { ...noDev, command: 'pnpm dev --port {port}' });
    expect(s.ok && s.command(4001)).toBe('pnpm dev --port 4001');
  });

  it('gives no server, saying why, for no package.json, no dev script or missing modules', () => {
    expect(devSetup(dir, noDev)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no package\.json/),
    });
    writeFileSync(join(dir, 'package.json'), '{ not json');
    expect(devSetup(dir, noDev)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no package\.json/),
    });
    pkg({ scripts: { build: 'x' } });
    expect(devSetup(dir, noDev)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no "dev" script/),
    });
    // An Electron app runs as it is, needing no port (ME-159).
    pkg({ scripts: { dev: 'electron-forge start' } });
    expect(devSetup(dir, noDev)).toMatchObject({ ok: true, framework: 'other', usesPort: false });
    rmSync(join(dir, 'node_modules'), { recursive: true });
    pkg({ scripts: { dev: 'vite' } }, false);
    expect(devSetup(dir, noDev).ok).toBe(true);
    expect(devSetup(dir, noDev, { needModules: true })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/no node_modules yet/),
    });
    expect(devScriptOf(dir)).toBe('vite');
  });

  it('reads the repo’s Node pin', () => {
    expect(readPin(dir)).toBeNull();
    writeFileSync(join(dir, '.node-version'), '22.12\n');
    expect(readPin(dir)).toBe('22.12');
    writeFileSync(join(dir, '.nvmrc'), 'v24\n');
    expect(readPin(dir)).toBe('v24');
  });
});

describe('choosing Node', () => {
  const sys = { version: '22.12.0', dir: null };
  const v20 = { version: '20.18.1', dir: 'C:\\nvm\\v20.18.1' };
  const v24 = { version: '24.13.0', dir: 'C:\\nvm\\v24.13.0' };

  it('reads npm ranges', () => {
    expect(satisfies('22.12.0', '>=22.12')).toBe(true);
    expect(satisfies('22.11.9', '>=22.12')).toBe(false);
    expect(satisfies('20.1.0', '^20 || >=22')).toBe(true);
    expect(satisfies('21.0.0', '^20 || >=22')).toBe(false);
    expect(satisfies('19.0.0', '18 - 20')).toBe(true);
    expect(satisfies('22.3.0', '22.x')).toBe(true);
    expect(satisfies('23.0.0', '22.x')).toBe(false);
    expect(satisfies('22.3.0', '~22.2')).toBe(false);
    expect(satisfies('22.0.0', 'what')).toBe(true);
    expect(matchesPin('24.13.5', '24.13')).toBe(true);
    expect(matchesPin('24.14.0', '24.13')).toBe(false);
  });

  it('goes by the room’s setting, then the pin, then engines, then the machine’s', () => {
    const base = { setting: null, pin: null, engines: null, system: sys, installed: [v20, v24] };
    expect(pickNode({ ...base, setting: '24' })).toMatchObject({ ok: true, install: v24 });
    expect(pickNode({ ...base, pin: 'v20' })).toMatchObject({ ok: true, install: v20 });
    // nvm's names that need the network: engines decides instead.
    expect(pickNode({ ...base, pin: 'lts/*', engines: '>=24' })).toMatchObject({ ok: true, install: v24 });
    expect(pickNode({ ...base, engines: '>=22' })).toMatchObject({ ok: true, install: sys });
    expect(pickNode(base)).toMatchObject({ ok: true, install: sys });
    expect(pickNode({ ...base, system: null })).toMatchObject({ ok: true, install: v24 });
  });

  it('says what is installed when nothing fits', () => {
    const base = { setting: null, pin: null, engines: null, system: sys, installed: [v20] };
    expect(pickNode({ ...base, setting: '18' })).toEqual({
      ok: false,
      reason: "The room’s setting asks for Node 18, which isn't installed. Installed: 22.12.0, 20.18.1.",
    });
    expect(pickNode({ ...base, engines: '>=26' })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/engines\.node asks for Node >=26/),
    });
    expect(pickNode({ ...base, system: null, installed: [] })).toEqual({
      ok: false,
      reason: 'No Node install was found.',
    });
  });
});

describe('a worker’s dev-server tool', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'estate-tool-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const info: DevServerInfo = {
    agentId: 'a',
    agentName: 'Pip',
    name: 'dev',
    roomId: 'r',
    roomName: 'Garden',
    port: 4322,
    url: 'http://localhost:4322/',
    dir: 'C:\\wt\\pip',
    status: 'running',
    command: 'npm run dev -- --port 4322',
    env: [],
    node: '22.12.0',
    startedAt: 0,
  };

  const fake = () => ({
    start: vi.fn((_a: string, _m: string, spec: { name: string }) =>
      Promise.resolve(spec.name === 'dev' ? info : { ...info, name: spec.name, port: null, url: null }),
    ),
    get: vi.fn((): DevServerInfo | null => null),
    ofAgent: vi.fn((): DevServerInfo[] => []),
    stop: vi.fn(() => Promise.resolve()),
    logs: vi.fn(() => 'line 1\nline 2'),
  });

  it('starts its own server side by side, asks first, and says where it answers', async () => {
    const devServers = fake();
    const tool = devServerTool(devServers as unknown as DevServerService, 'a');
    expect(tool.ask).toBe(true);
    expect(await tool.run({ action: 'start' }, toolCall())).toBe(
      'Your "dev" answers at http://localhost:4322/ (port 4322), in C:\\wt\\pip, Node 22.12.0: "npm run dev -- --port 4322".',
    );
    expect(devServers.start).toHaveBeenCalledWith('a', 'self', { name: 'dev' });
    expect(await tool.run({ action: 'stop' }, toolCall())).toBe('You have nothing running.');
    expect(await tool.run({ action: 'stop', name: 'dev' }, toolCall())).toBe('You have no "dev" running.');
    expect(devServers.stop).not.toHaveBeenCalled();
    devServers.get.mockReturnValue({ ...info, status: 'crashed', error: 'It exited with code 1.' });
    expect(await tool.run({ action: 'status', name: 'dev' }, toolCall())).toMatch(
      /is stopped: It exited with code 1\..*\nline 1\nline 2$/s,
    );
  });

  it('passes a named process’s command, dir, readiness and env references on', async () => {
    const devServers = fake();
    const tool = devServerTool(devServers as unknown as DevServerService, 'a');
    const env = { KEY: { file: '.env', key: 'STRIPE_KEY' } };
    expect(
      await tool.run(
        { action: 'start', name: 'hook', command: 'stripe listen', dir: 'site', output: 'Ready!', env },
        toolCall(),
      ),
    ).toBe('Your "hook" is running in C:\\wt\\pip, Node 22.12.0: "npm run dev -- --port 4322".');
    expect(devServers.start).toHaveBeenCalledWith('a', 'self', {
      name: 'hook',
      command: 'stripe listen',
      dir: 'site',
      ready: { output: 'Ready!' },
      env,
    });
    await expect(tool.run({ action: 'start', name: 'x', ready: 'output' }, toolCall())).rejects.toThrow(
      /needs output/,
    );
    await expect(
      tool.run({ action: 'start', name: 'x', ready: 'now', output: 'y' }, toolCall()),
    ).rejects.toThrow(/only for ready "output"/);
  });

  it('lists and stops all of its processes when no name is given, showing env names only', async () => {
    const devServers = fake();
    const two = [info, { ...info, name: 'w', port: null, url: null, command: 'tsc --watch', env: ['TOKEN'] }];
    devServers.ofAgent.mockReturnValue(two);
    const tool = devServerTool(devServers as unknown as DevServerService, 'a');
    const status = await tool.run({ action: 'status' }, toolCall());
    expect(status.split('\n')).toEqual([
      '"dev" at http://localhost:4322/ is running ("npm run dev -- --port 4322" in C:\\wt\\pip, Node 22.12.0)',
      '"w" (no port) is running ("tsc --watch" in C:\\wt\\pip, Node 22.12.0, env TOKEN)',
    ]);
    expect(await tool.run({ action: 'stop' }, toolCall())).toBe('Stopped "dev", "w".');
    expect(devServers.stop).toHaveBeenCalledWith('a');
  });

  it('adds the prompt line and guard for every worker, whether or not its room has a dev script', () => {
    const room = { id: 'r', path: dir, dev: noDev } as Room;
    const agent = { id: 'a', worktreePath: dir, repoWorktrees: [] as Agent['repoWorktrees'] } as Agent;
    const svc = {} as DevServerService;
    const none = workerSession(svc, agent, () => room);
    expect(none.prompt).toBe(DEV_SERVER_PROMPT);
    expect(none.appTools.map((t) => t.name)).toEqual(['dev_server']);
    expect(none.shellGuard('npm run dev')).toMatch(
      /dev_server \{"action":"start","name":"dev","command":"npm run dev"\}/,
    );
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'node serve.mjs' } }));
    const serves = workerSession(svc, agent, () => room);
    // The room's own dev script, run as written: the default call.
    expect(serves.shellGuard('node serve.mjs')).toMatch(/dev_server \{"action":"start"\}\./);
    expect(serves.shellGuard('npm run build')).toBeNull();
  });
});

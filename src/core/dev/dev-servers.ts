// Runs agents' dev servers: one per agent, each in that agent's worktree.
// The room has a fixed port; the server switched to (from the sidebar, or by
// the majordomo) takes it, and a worker that starts one for itself while
// another agent's server holds it gets the next free port.

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { delimiter } from 'node:path';
import type { DevServerRepo } from '../db';
import type { Agent, Room, RoomDevConfig } from '../../shared/models';
import type { DevServerInfo, DevServerStatus, DevSetupInfo } from '../../shared/dev-servers';
import { buildAgentEnv } from '../env';
import { killTree, killTreeSync } from '../util/kill-tree';
import {
  describeProcess,
  descendants,
  MAY_STILL_HOLD,
  namesInside,
  orphansUnder,
  runsFrom,
  runsFromAgent,
  sameExecutable,
  startsMatch,
  stopTrees,
  STOP_IT_YOURSELF,
  type ProcessInfo,
  type KillTree,
  type ProcessScanner,
} from '../util/processes';
import { DEFAULT_PORT, devSetup, type DevSetup } from './dev-config';
import { pickNode, readPin, type NodeFinder, type NodeInstall, type NodePick } from './node-versions';

/** How long a server gets to start answering on its port. */
const READY_TIMEOUT_MS = 90_000;
const PROBE_EVERY_MS = 500;
/** Lines of its output kept, for Logs and for saying why it stopped. */
const OUTPUT_LINES = 300;
/** How far past the room's port a side-by-side server looks for a free one. */
const PORT_SEARCH = 50;
/** A row's process started within this of the row (and runs its program and command): it's the same one, not a reused pid. */
const SAME_START_MS = 15_000;
/** How long a stop waits for the server to exit (off Windows, SIGKILL follows SIGTERM after 2 s). */
const EXIT_WAIT_MS = 5_000;

export type SpawnServer = (
  command: string,
  opts: { cwd: string; env: Record<string, string> },
) => Pick<ChildProcess, 'pid' | 'stdout' | 'stderr' | 'once' | 'spawnfile' | 'spawnargs'>;

export interface DevServerDeps {
  agents: {
    get(id: string): Agent | undefined;
    list(): Agent[];
    roomOf(agent: Agent): Room | undefined;
  };
  rooms: {
    list(): Room[];
    get(id: string): Room | undefined;
    setDevPort(id: string, port: number): void;
  };
  repo: Pick<DevServerRepo, 'list' | 'put' | 'remove' | 'clear'>;
  scanner: ProcessScanner;
  node: NodeFinder;
  /** Agents' worktrees: a process run from one, whose parent is gone, was left behind. */
  worktreesDir: string;
  /** A note in the agent's chat, and a message to the majordomo. */
  report(agentId: string | null, text: string): void;
  changed(): void;
  spawn?: SpawnServer;
  /** Whether something answers on the port. */
  probe?: (port: number) => Promise<boolean>;
  kill?: KillTree;
  readyTimeoutMs?: number;
  probeEveryMs?: number;
}

interface Server {
  agentId: string;
  roomId: string;
  port: number;
  cwd: string;
  command: string;
  node: string;
  pid: number;
  startedAt: number;
  status: DevServerStatus;
  /** It answered on its port once: a later exit is a crash worth telling. */
  answered: boolean;
  error?: string;
  output: string[];
  /** Set once the app stops it, so its exit is no crash; resolves once it has exited (or the wait ran out). */
  stopping?: Promise<void>;
  exited: Promise<number | null>;
  ready: Promise<void>;
}

export type StartMode = 'switch' | 'self';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function defaultSpawn(command: string, opts: { cwd: string; env: Record<string, string> }) {
  return nodeSpawn(command, {
    cwd: opts.cwd,
    env: opts.env,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group off Windows, so the whole tree can be signalled.
    detached: process.platform !== 'win32',
  });
}

function answers(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Astro and Vite listen on localhost, which may be IPv6 only. */
async function defaultProbe(port: number): Promise<boolean> {
  return (await answers(port, '127.0.0.1')) || (await answers(port, '::1'));
}

/** PATH with the chosen Node's folder first; Windows spells the key any way. */
function withNode(env: Record<string, string>, install: NodeInstall): Record<string, string> {
  if (!install.dir) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: `${install.dir}${delimiter}${env[key] ?? ''}` };
}

export class DevServerService {
  private readonly servers = new Map<string, Server>();
  /** One start or stop at a time per room: two starts racing could both take the room's port. */
  private readonly roomLocks = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private readonly deps: DevServerDeps) {}

  list(): DevServerInfo[] {
    return [...this.servers.values()].map((s) => this.info(s)).filter((i): i is DevServerInfo => i !== null);
  }

  get(agentId: string): DevServerInfo | null {
    const s = this.servers.get(agentId);
    return s ? this.info(s) : null;
  }

  /** Its last lines of output. */
  logs(agentId: string): string {
    return this.servers.get(agentId)?.output.join('\n') ?? '';
  }

  /** The URL of a server the app runs, for opening it; null for anything else. */
  urlOf(agentId: string): string | null {
    const s = this.servers.get(agentId);
    return s && s.status !== 'crashed' ? this.url(s.port) : null;
  }

  /** How the room's server would start, for its settings. */
  async setup(roomId: string): Promise<DevSetupInfo> {
    const room = this.requireRoom(roomId);
    const found = devSetup(room.path, room.dev);
    const port = room.dev.port ?? this.freshPort(room, found.ok ? found.framework : 'other');
    const node = found.ok ? await this.pickNode(room.path, room.dev, found) : null;
    return {
      roomId,
      command: found.ok ? found.command(port) : null,
      ...(found.ok ? {} : { reason: found.reason }),
      port,
      node: node?.ok ? node.install.version : null,
      nodeWhy: node ? (node.ok ? node.why : node.reason) : '',
    };
  }

  /**
   * Starts the agent's server and resolves once it answers. `switch` (the
   * sidebar, the majordomo) puts it on the room's port, replacing whichever
   * server had it. `self` (a worker's own tool) leaves another agent's server
   * running and takes the next free port; a server it already has is reused.
   */
  async start(agentId: string, mode: StartMode): Promise<DevServerInfo> {
    const server = await this.begin(agentId, mode);
    await server.ready;
    const info = this.info(server);
    if (!info) throw new Error(`${this.requireAgent(agentId).name}'s room no longer exists.`);
    return info;
  }

  /** Takes the port and spawns the server; its `ready` says whether it came up. */
  private async begin(agentId: string, mode: StartMode): Promise<Server> {
    const roomId = this.roomOf(this.requireAgent(agentId)).id;
    // The lock covers taking the port, not the wait for an answer: Stop must work meanwhile.
    return this.inRoom(roomId, () => {
      // Read again inside the lock: a start queued behind another sees settings changed meanwhile.
      const agent = this.requireAgent(agentId);
      return this.startLocked(agent, this.roomOf(agent), mode);
    });
  }

  /** Stops the agent's server, if it has one. */
  async stop(agentId: string): Promise<void> {
    const s = this.servers.get(agentId);
    if (!s) return;
    await this.inRoom(s.roomId, () => this.stopServer(s));
  }

  /** Every server in the room. */
  async stopRoom(roomId: string): Promise<void> {
    const inRoom = [...this.servers.values()].filter((s) => s.roomId === roomId);
    await Promise.all(inRoom.map((s) => this.stop(s.agentId)));
  }

  /**
   * Runs `fn` (a branch switch) with the agent's server stopped: on Windows a
   * running server locks files in the worktree. It starts again afterwards on
   * the same terms, whether or not `fn` worked, since the worktree is still there.
   */
  async around<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const s = this.servers.get(agentId);
    if (!s || s.status === 'crashed') return fn();
    const mode: StartMode = s.port === this.deps.rooms.get(s.roomId)?.dev.port ? 'switch' : 'self';
    await this.stop(agentId);
    try {
      return await fn();
    } finally {
      // The switch waits for the port to be taken, not for the server to answer (up to 90 s).
      const failed = (err: Error) =>
        this.deps.report(
          agentId,
          `Its dev server didn't start again after the branch switch: ${err.message}`,
        );
      await this.begin(agentId, mode).then((s) => void s.ready.catch(failed), failed);
    }
  }

  /** At quit: ends every server's tree and waits for them, so no worktree is left locked. */
  stopAll(): void {
    this.closed = true;
    const pids: number[] = [];
    for (const s of this.servers.values()) {
      s.stopping ??= Promise.resolve();
      if (s.status !== 'crashed') pids.push(s.pid);
    }
    killTreeSync(...pids);
    this.servers.clear();
    this.deps.repo.clear();
  }

  /**
   * At start: stops servers a crash left running (named by the rows they
   * left), then forgets them. A row's pid is stopped only if it's still the
   * process the app started: same program and command, started then, and
   * not running from another folder (elsewhere). A row from before the app
   * kept the program and command can't be told from a reused pid, so it's
   * only forgotten.
   */
  async cleanUpAfterCrash(): Promise<void> {
    const rows = this.deps.repo.list();
    if (rows.length === 0) return;
    // Forgotten now, not after the scans: a server started meanwhile writes a row that must stay.
    for (const row of rows) this.deps.repo.remove(row.agentId, row.pid);
    const known = rows.filter((r) => r.executable && r.commandLine);
    if (known.length === 0) return;
    const list = await this.deps.scanner.list();
    const byPid = new Map(list.map((p) => [p.pid, p]));
    for (const row of known) {
      const p = byPid.get(row.pid);
      if (
        !p ||
        !sameExecutable(p.executable, row.executable!) ||
        p.commandLine !== row.commandLine ||
        p.startedAt === undefined ||
        !startsMatch(p.startedAt, row.startedAt, SAME_START_MS) ||
        this.elsewhere([p, ...descendants(p.pid, list)], row.cwd)
      )
        continue;
      const res = await stopTrees(this.deps.scanner, [p], this.kill);
      const name = this.deps.agents.get(row.agentId)?.name ?? 'An agent';
      this.deps.report(
        row.agentId,
        res.failed.length
          ? `Couldn't stop ${name}'s dev server on port ${row.port}, left running when the app last closed: ${describeProcess(p)}. ${STOP_IT_YOURSELF}`
          : `Stopped ${name}'s dev server on port ${row.port}, left running when the app last closed.`,
      );
    }
  }

  private async startLocked(agent: Agent, room: Room, mode: StartMode): Promise<Server> {
    if (this.closed) throw new Error('Two Maggots Estate is closing.');
    const cwd = agent.worktreePath ?? room.path;
    const found = devSetup(cwd, room.dev, { needModules: true });
    if (!found.ok) throw new Error(`${room.name} gets no dev server: ${found.reason}`);
    const node = await this.pickNode(cwd, room.dev, found);
    if (!node.ok) throw new Error(node.reason);

    const roomPort = room.dev.port ?? this.assignPort(room, found);
    const own = this.servers.get(agent.id);
    const live = own && own.status !== 'crashed' ? own : undefined;
    // Already where it was asked to be.
    if (live && (mode === 'self' || live.port === roomPort)) return live;
    let port = roomPort;
    if (mode === 'switch') {
      // Whoever had the room's port gives it up, and this agent's other server goes too.
      for (const s of [...this.servers.values()])
        if (s.agentId === agent.id || (s.roomId === room.id && s.port === roomPort)) await this.stopServer(s);
    } else {
      if (own) await this.stopServer(own);
      const taken = [...this.servers.values()].some((s) => s.roomId === room.id && s.port === roomPort);
      if (taken) port = await this.nextFreePort(room, roomPort);
    }
    await this.clearPort(port, agent);

    const command = found.command(port);
    const env = withNode(buildAgentEnv(process.env, { PORT: String(port) }), node.install);
    const child = (this.deps.spawn ?? defaultSpawn)(command, { cwd, env });
    if (child.pid === undefined) throw new Error(`Couldn't start "${command}" in ${cwd}.`);
    // Node starts it with these, which is how a scan shows it on Windows, where cmd.exe stays (see learnIdentity).
    const executable = child.spawnfile;
    const commandLine = child.spawnargs.join(' ');
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const server: Server = {
      agentId: agent.id,
      roomId: room.id,
      port,
      cwd,
      command,
      node: node.install.version,
      pid: child.pid,
      startedAt: Date.now(),
      status: 'starting',
      answered: false,
      output: [],
      exited,
      ready: Promise.resolve(),
    };
    this.servers.set(agent.id, server);
    this.deps.repo.put({
      agentId: agent.id,
      roomId: room.id,
      pid: child.pid,
      port,
      cwd,
      startedAt: server.startedAt,
      executable,
      commandLine,
    });
    const keep = (chunk: Buffer | string) => {
      const lines = String(chunk).replace(ANSI, '').split(/\r?\n/).filter(Boolean);
      server.output.push(...lines);
      if (server.output.length > OUTPUT_LINES) server.output.splice(0, server.output.length - OUTPUT_LINES);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    void exited.then((code) => this.exited(server, code));
    server.ready = this.waitReady(server, exited);
    // Whoever started it hears how it went; this keeps a failure nobody awaits from going unhandled.
    server.ready.catch(() => undefined);
    this.deps.changed();
    return server;
  }

  /**
   * Keeps the server's program and command as a scan shows them. Off Windows,
   * sh runs a simple command by replacing itself in the same pid, so what
   * Node started (`/bin/sh -c …`) is gone from the scan by the time it answers.
   */
  private async learnIdentity(s: Server): Promise<void> {
    const p = (await this.deps.scanner.list().catch(() => [])).find((x) => x.pid === s.pid);
    // Stopped or exited meanwhile: its row is gone and mustn't come back.
    if (!p || this.servers.get(s.agentId) !== s || s.stopping || s.status !== 'running') return;
    const { agentId, roomId, pid, port, cwd, startedAt } = s;
    this.deps.repo.put({
      agentId,
      roomId,
      pid,
      port,
      cwd,
      startedAt,
      executable: p.executable,
      commandLine: p.commandLine,
    });
  }

  private async waitReady(s: Server, exited: Promise<number | null>): Promise<void> {
    const probe = this.deps.probe ?? defaultProbe;
    const timeout = this.deps.readyTimeoutMs ?? READY_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    let gone = false;
    void exited.then(() => (gone = true));
    while (!gone && !s.stopping) {
      if (await probe(s.port)) {
        // It may have been stopped or have exited during the probe.
        if (gone || s.stopping) break;
        s.status = 'running';
        s.answered = true;
        this.deps.changed();
        void this.learnIdentity(s);
        return;
      }
      if (Date.now() > deadline) {
        // Likely serving on some other port, where nobody would find it: it goes.
        await this.inRoom(s.roomId, () => this.stopServer(s));
        throw new Error(
          `Nothing answered on port ${s.port} after ${Math.round(timeout / 1000)} s, so it was stopped. Its last output:\n${this.tail(s)}`,
        );
      }
      await new Promise((r) => setTimeout(r, this.deps.probeEveryMs ?? PROBE_EVERY_MS));
    }
    if (s.stopping) throw new Error('It was stopped before it answered.');
    await exited;
    throw new Error(
      `"${s.command}" exited before it answered on port ${s.port}. Its last output:\n${this.tail(s)}`,
    );
  }

  private exited(s: Server, code: number | null): void {
    if (s.stopping || this.servers.get(s.agentId) !== s) return;
    this.deps.repo.remove(s.agentId);
    s.status = 'crashed';
    s.error = `It exited${code === null ? '' : ` with code ${code}`}.`;
    this.deps.changed();
    // One that never answered is its start's error, told to whoever started it.
    if (s.answered)
      this.deps.report(
        s.agentId,
        `Its dev server on port ${s.port} stopped. ${s.error} Last output:\n${this.tail(s)}`,
      );
  }

  private tail(s: Server): string {
    return s.output.slice(-15).join('\n') || '(no output)';
  }

  private async stopServer(s: Server): Promise<void> {
    if (this.servers.get(s.agentId) === s) {
      this.servers.delete(s.agentId);
      this.deps.repo.remove(s.agentId);
    }
    // Waits for the exit, not just the kill: off Windows the port is only free once it has gone.
    s.stopping ??=
      s.status === 'crashed'
        ? Promise.resolve()
        : this.kill(s.pid).then(() =>
            Promise.race([s.exited, new Promise((r) => setTimeout(r, EXIT_WAIT_MS))]).then(() => undefined),
          );
    await s.stopping;
    this.deps.changed();
  }

  /**
   * Makes sure `port` is free. A process left behind in an agent's worktree
   * is stopped (and that's said); anything else holding it is named in the
   * error and left alone: the app didn't start it, so it's not the app's to stop.
   */
  private async clearPort(port: number, agent: Agent): Promise<void> {
    const probe = this.deps.probe ?? defaultProbe;
    const owners = await this.deps.scanner.portOwners(port);
    const another = () => this.anotherPort(this.roomOf(agent), port);
    if (owners.length === 0) {
      if (await probe(port))
        throw new Error(`Port ${port} is in use by a program the app can't see. ${await another()}`);
      return;
    }
    const list = await this.deps.scanner.list();
    const byPid = new Map(list.map((p) => [p.pid, p]));
    const orphans = orphansUnder(this.deps.worktreesDir, list);
    const under = (top: number, pid: number) =>
      top === pid || descendants(top, list).some((d) => d.pid === pid);
    for (const pid of owners) {
      // A server the app runs (another room's side-by-side one, say): named as that.
      const ours = [...this.servers.values()].find((s) => under(s.pid, pid));
      if (ours) {
        const who = this.info(ours);
        throw new Error(
          `Port ${port} is in use by ${who ? `${who.agentName}'s dev server in ${who.roomName}` : 'another dev server'}. Stop it, or give the room another port in Settings.`,
        );
      }
      const root = orphans.find((o) => under(o.pid, pid));
      if (!root) {
        const owner = byPid.get(pid);
        const from = owner && this.agentRunning(owner);
        throw new Error(
          `Port ${port} is in use by ${owner ? describeProcess(owner) : `PID ${pid}`}, ${from ? `running from ${from.name}'s worktree but not as one of the app's dev servers` : "which the app didn't start"}, so it was left alone. ${await another()}`,
        );
      }
      const res = await stopTrees(this.deps.scanner, [root], this.kill);
      const from = this.agentRunning(root) ?? this.agentRunning(byPid.get(pid) ?? root);
      const what = `${describeProcess(root)}, left running from ${from ? `${from.name}'s worktree` : 'an agent worktree'}, which held port ${port}`;
      if (res.failed.length) {
        this.deps.report(from?.id ?? agent.id, `Couldn't stop ${what}. ${MAY_STILL_HOLD}`);
        throw new Error(`Port ${port} is held by ${what}, and it wouldn't stop. ${await another()}`);
      }
      this.deps.report(from?.id ?? agent.id, `Stopped ${what}.`);
    }
  }

  /** The agent whose worktree a process runs from. */
  private agentRunning(p: ProcessInfo): Agent | undefined {
    return this.deps.agents.list().find((a) => runsFromAgent(p, a));
  }

  /** Ports other rooms have, which a side-by-side or fresh port must skip. */
  private otherRoomPorts(room: Room): Set<number | null> {
    return new Set(
      this.deps.rooms
        .list()
        .filter((r) => r.id !== room.id)
        .map((r) => r.dev.port),
    );
  }

  /**
   * Whether the tree names another of the app's folders (an agent's worktree
   * or a room's) and not `cwd`: the same command run elsewhere. The system
   * doesn't say what folder a process runs in, and a script like `node
   * server.js` names none, so only a folder its tree names counts.
   */
  private elsewhere(tree: ProcessInfo[], cwd: string): boolean {
    if (tree.some((d) => runsFrom(d, cwd))) return false;
    const rooms = this.deps.rooms.list();
    return tree.some(
      (d) => namesInside(d.commandLine, this.deps.worktreesDir) || rooms.some((r) => runsFrom(d, r.path)),
    );
  }

  /** Where the person can move the room's server to, naming a free port if there is one. */
  private async anotherPort(room: Room, taken: number): Promise<string> {
    const free = await this.nextFreePort(room, taken).catch(() => null);
    return `Give the room another port in Settings${free === null ? '.' : `: ${free} is free.`}`;
  }

  private async nextFreePort(room: Room, from: number): Promise<number> {
    const skip = this.otherRoomPorts(room);
    for (const s of this.servers.values()) skip.add(s.port);
    const probe = this.deps.probe ?? defaultProbe;
    for (let port = from + 1; port <= Math.min(from + PORT_SEARCH, 65_535); port++) {
      if (!skip.has(port) && !(await probe(port))) return port;
    }
    throw new Error(`No free port between ${from + 1} and ${from + PORT_SEARCH}.`);
  }

  /** The framework's usual port, or the next one no other room has and no running server is on. */
  private freshPort(room: Room, framework: DevSetup['framework']): number {
    const taken = this.otherRoomPorts(room);
    for (const s of this.servers.values()) taken.add(s.port);
    let port = DEFAULT_PORT[framework];
    while (taken.has(port)) port++;
    return port;
  }

  /** Given out once and stored, so the room keeps it. */
  private assignPort(room: Room, found: DevSetup): number {
    const port = this.freshPort(room, found.framework);
    this.deps.rooms.setDevPort(room.id, port);
    return port;
  }

  private async pickNode(dir: string, config: RoomDevConfig, found: DevSetup): Promise<NodePick> {
    const { system, installed } = await this.deps.node.installs();
    return pickNode({ setting: config.node, pin: readPin(dir), engines: found.engines, system, installed });
  }

  private url(port: number): string {
    return `http://localhost:${port}/`;
  }

  private info(s: Server): DevServerInfo | null {
    const agent = this.deps.agents.get(s.agentId);
    const room = this.deps.rooms.get(s.roomId);
    if (!agent || !room) return null;
    return {
      agentId: s.agentId,
      agentName: agent.name,
      roomId: s.roomId,
      roomName: room.name,
      port: s.port,
      url: this.url(s.port),
      status: s.status,
      command: s.command,
      node: s.node,
      startedAt: s.startedAt,
      ...(s.error ? { error: s.error } : {}),
    };
  }

  private inRoom<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.roomLocks.get(roomId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.roomLocks.set(roomId, next);
    return next;
  }

  private requireAgent(id: string): Agent {
    const a = this.deps.agents.get(id);
    if (!a) throw new Error('That agent no longer exists.');
    return a;
  }

  private get kill(): KillTree {
    return this.deps.kill ?? killTree;
  }

  private roomOf(agent: Agent): Room {
    const room = this.deps.agents.roomOf(agent);
    if (!room) throw new Error(`${agent.name} isn't in a room.`);
    return room;
  }

  private requireRoom(id: string): Room {
    const r = this.deps.rooms.get(id);
    if (!r) throw new Error('That room no longer exists.');
    return r;
  }
}

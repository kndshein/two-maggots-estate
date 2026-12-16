// Runs agents' long-running processes (ME-105, ME-159): each agent's dev
// servers, watchers, webhook listeners and Electron dev builds, by name, in one
// of its worktrees, where the app can see and stop them. The room's dev script
// is the one named "dev". The room has a fixed port; the dev script switched to
// (from the sidebar, or by the majordomo) takes it, and one a worker starts for
// itself while another agent's holds it gets the next free port, as does any
// other process that asks for a port.

import { exec, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { delimiter, isAbsolute, relative, resolve } from 'node:path';
import type { DevServerRepo } from '../db';
import type { Agent, Room, RoomDevConfig } from '../../shared/models';
import {
  DEV_SCRIPT_NAME,
  type DevServerInfo,
  type DevServerStatus,
  type DevSetupInfo,
} from '../../shared/dev-servers';
import { buildAgentEnv, STRIPPED_ENV_KEYS } from '../env';
import { readDotenv } from '../util/dotenv';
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
import { DEFAULT_PORT, devSetup, enginesOf, scriptsOf, type Framework } from './dev-config';
import { pickNode, readPin, type NodeFinder, type NodeInstall, type NodePick } from './node-versions';

/** How long a process gets to be ready (its port answers, or its output says so), unless it asks for longer. */
const READY_TIMEOUT_MS = 90_000;
/** The longest wait one may ask for: a production build before it starts takes minutes. */
export const LONGEST_WAIT_S = 30 * 60;
const PROBE_EVERY_MS = 500;
/** One that's ready at once still gets this long to fail at once (a program that isn't there, say). */
const SETTLE_MS = 1_500;
/** Lines of its output kept, for Logs and for saying why it stopped. */
const OUTPUT_LINES = 300;
/** A line this long with no end yet is kept as it is. */
const LONGEST_LINE = 64 * 1024;
/** How far past a port the next free one is looked for. */
const PORT_SEARCH = 50;
/** A row's process started within this of the row (and runs its program and command): it's the same one, not a reused pid. */
const SAME_START_MS = 15_000;
/** How long a stop waits for the process to exit (off Windows, SIGKILL follows SIGTERM after 2 s). */
const EXIT_WAIT_MS = 5_000;
/** How long an env reference's command may take to print its value. */
const ENV_COMMAND_TIMEOUT_MS = 30_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type SpawnServer = (
  command: string,
  opts: { cwd: string; env: Record<string, string> },
) => Pick<ChildProcess, 'pid' | 'stdout' | 'stderr' | 'once' | 'spawnfile' | 'spawnargs'>;

/** Runs an env reference's command; resolves to what it printed. */
export type RunForValue = (
  command: string,
  opts: { cwd: string; env: Record<string, string> },
) => Promise<string>;

/** When a process counts as ready: its port answers, a line of its output matches, or once it's running. */
export type ReadyWhen = 'port' | 'now' | { output: string };

/** Where an environment variable's value comes from. Resolved at each start, kept in memory only, and never shown. */
export type EnvRef = { value: string } | { file: string; key: string } | { command: string };

/** What an agent asks to run. Without a command, the room's dev script. */
export interface ProcessSpec {
  /** Default DEV_SCRIPT_NAME. */
  name?: string;
  /** May hold {port}, for the port the app gives it. */
  command?: string;
  /** One of the agent's worktrees, or a folder inside one (relative to its own); default its own. */
  dir?: string;
  /** Default: its port answers when it has one, else once it's running. */
  ready?: ReadyWhen;
  /** Seconds it gets to be ready by its port or output, up to LONGEST_WAIT_S; default 90. */
  waitSeconds?: number;
  env?: Record<string, EnvRef>;
}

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
  runForValue?: RunForValue;
  /** Whether something answers on the port. */
  probe?: (port: number) => Promise<boolean>;
  kill?: KillTree;
  readyTimeoutMs?: number;
  probeEveryMs?: number;
  settleMs?: number;
}

interface Server {
  agentId: string;
  name: string;
  roomId: string;
  port: number | null;
  cwd: string;
  command: string;
  node: string;
  pid: number;
  startedAt: number;
  status: DevServerStatus;
  readyWhen: ReadyWhen;
  /** What it was asked to run as: a restart runs it the same way, resolving its env again. */
  spec: ProcessSpec;
  /** Its env references' names and values: every value is hidden wherever its output goes. */
  secrets: Array<[string, string]>;
  /** It was ready once: a later exit is a crash worth telling. */
  answered: boolean;
  /** A line of its output matched readyWhen's. */
  matched: boolean;
  error?: string;
  output: string[];
  /** Set once the app stops it, so its exit is no crash; resolves once it has exited (or the wait ran out). */
  stopping?: Promise<void>;
  exited: Promise<number | null>;
  ready: Promise<void>;
}

export type StartMode = 'switch' | 'self';

/** What a spec runs, worked out before anything starts. */
interface Plan {
  name: string;
  cwd: string;
  custom: string | undefined;
  framework: Framework;
  usesPort: boolean;
  /** The room's dev script on a port: the one that goes on the room's port. */
  roomScript: boolean;
  makeCommand: (port: number) => string;
  engines: string | null;
  readyWhen: ReadyWhen;
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
/** A colour code begun at the end, which the next piece finishes; one longer is no colour code. */
const ANSI_BEGUN = new RegExp(`${String.fromCharCode(27)}(\\[[0-9;?]{0,24}[ -/]{0,4})?$`);

const keyOf = (agentId: string, name: string) => `${agentId}\u0000${name}`;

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

function defaultRunForValue(command: string, opts: { cwd: string; env: Record<string, string> }) {
  return new Promise<string>((done, fail) => {
    exec(
      command,
      { ...opts, timeout: ENV_COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        // Only stderr is told: stdout may be the secret, cut short.
        if (err) fail(new Error(String(stderr).trim().split('\n').at(-1) || err.message.split('\n')[0]));
        else done(String(stdout));
      },
    );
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

/**
 * Refuses a spec before anything is read or run for it. A value from a file
 * or a command reaches the process through its environment only: a command
 * naming it (%NAME%, $NAME) would have the shell put the value on a command
 * line, which any process list shows, and a crash leaves it there with no
 * value in memory to hide it by. `commands` is read only when a value comes
 * from a file or a command.
 */
function checkSpec(spec: ProcessSpec, commands: () => Array<readonly [string | null, string]>): void {
  const wait = spec.waitSeconds;
  if (wait !== undefined && !(Number.isInteger(wait) && wait >= 1 && wait <= LONGEST_WAIT_S))
    throw new Error(`The wait for it to be ready is 1 to ${LONGEST_WAIT_S} seconds.`);
  const stripped = new Set<string>(STRIPPED_ENV_KEYS);
  let run: Array<readonly [string | null, string]> | undefined;
  for (const [name, ref] of Object.entries(spec.env ?? {})) {
    if (!ENV_NAME.test(name)) throw new Error(`"${name}" can't be the name of an environment variable.`);
    if (stripped.has(name.toUpperCase()))
      throw new Error(`The app never sets ${name}: agents' work runs on the person's login, not an API key.`);
    if ('value' in ref) continue;
    // cmd's %N%, %N:~0,4%, !N! and !N:a=b!; sh's $N and ${N}; PowerShell's $env:N and ${env:N}.
    const naming = new RegExp(
      `%${name}(:[^%]*)?%|!${name}(:[^!]*)?!|\\$\\{?(env:)?${name}(?![A-Za-z0-9_])`,
      'i',
    );
    for (const [where, text] of (run ??= commands())) {
      const named = naming.exec(text);
      if (named)
        throw new Error(
          where === null
            ? `The command it runs names ${name} (${named[0]}), so the shell would put its value on the command line, where any process list shows it. Leave it out: the program reads ${name} from its environment.`
            : `Its package.json script "${where}" names ${name} (${named[0]}), and every script there is checked, run or not, since the shell would put the value on a command line, where any process list shows it. Leave ${name} out of the script, or give the variable another name.`,
        );
    }
  }
}

/**
 * The command (null), and every script in the package.json in its folder, by
 * name. Runners name the scripts they run in too many ways to follow (npm run
 * "dev", npm:api, run-p "dev:{api,web}", pnpm's /regex/, npm i running
 * prepare, npm t), so each is read: one naming a value but never run only
 * refuses a start. A workspace package's scripts and files a script calls
 * aren't read.
 */
function commandsRun(command: string, cwd: string): Array<readonly [string | null, string]> {
  const scripts = Object.entries(scriptsOf(cwd)).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  );
  return [[null, command], ...scripts];
}

/** PATH with the chosen Node's folder first; Windows spells the key any way. */
function withNode(env: Record<string, string>, install: NodeInstall): Record<string, string> {
  if (!install.dir) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: `${install.dir}${delimiter}${env[key] ?? ''}` };
}

/** `path` is `dir` or inside it. */
function within(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Its pattern as a regular expression, or as plain text if it isn't one. */
function lineMatcher(pattern: string): (line: string) => boolean {
  try {
    const re = new RegExp(pattern);
    return (line) => re.test(line);
  } catch {
    return (line) => line.includes(pattern);
  }
}

/**
 * Each value replaced by its name in brackets; values that overlap go as one.
 * A value of several lines (a key from a .env file, say) is also hidden line
 * by line, since output is hidden a line at a time. What is before `from` was
 * shown already (see cutLine): a value begun there is hidden through its end
 * with no name again.
 */
export function hideSecrets(
  text: string,
  secrets: ReadonlyArray<readonly [string, string]>,
  from = 0,
): string {
  return shown(text, secretSpans(text, secrets), from, text.length);
}

/** `text` from `from` to `to`, spans hidden; `to` never falls inside a span. */
function shown(
  text: string,
  spans: ReadonlyArray<{ start: number; end: number; name: string }>,
  from: number,
  to: number,
): string {
  let out = '';
  let at = from;
  for (const span of spans) {
    if (span.end <= at || span.start >= to) continue;
    if (span.start >= at) out += `${text.slice(at, span.start)}[${span.name}]`;
    at = span.end;
  }
  return out + text.slice(at, Math.max(at, to));
}

/** Each value, and each line of one of several lines: what hideSecrets looks for. */
function hiddenParts(secrets: ReadonlyArray<readonly [string, string]>): Array<readonly [string, string]> {
  return secrets.flatMap(([name, value]) => [
    [name, value] as const,
    ...(/[\r\n]/.test(value)
      ? value.split(/\r\n|\r|\n/).flatMap((line) => (line.trim() ? [[name, line.trim()] as const] : []))
      : []),
  ]);
}

/**
 * Where hideSecrets puts a name, in order. Every place a value occurs counts,
 * and places that overlap become one, named for the one starting first (the
 * longest of those), so no part of either shows.
 */
function secretSpans(
  text: string,
  secrets: ReadonlyArray<readonly [string, string]>,
): Array<{ start: number; end: number; name: string }> {
  const found: Array<{ start: number; end: number; name: string }> = [];
  for (const [name, value] of hiddenParts(secrets))
    if (value)
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1))
        found.push({ start: at, end: at + value.length, name });
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const spans: typeof found = [];
  for (const span of found) {
    const last = spans.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else spans.push({ ...span });
  }
  return spans;
}

/**
 * A line too long to wait for its end: what to show of it now, and what to
 * keep for the next piece. The tail is at least as long as the longest value
 * but one character, so a value only begun is whole there later; a value
 * crossing the cut moves it back to that value's start. Values overlapping
 * from what was shown already past the cut (one repeated end to end) leave no
 * place to cut between them: they go hidden through their end, and the tail
 * is still the last characters, with `from` saying how many of them went, so
 * one finishing in the next piece is found whole there. Lines hold no line
 * break, so only one-line values count. `from` is what of the line was shown.
 */
export function cutLine(
  line: string,
  secrets: ReadonlyArray<readonly [string, string]>,
  from = 0,
): { head: string; tail: string; from: number } {
  const carry = Math.max(
    0,
    ...hiddenParts(secrets)
      .filter(([, value]) => !/[\r\n]/.test(value))
      .map(([, value]) => value.length - 1),
  );
  const cut = line.length - carry;
  if (cut <= from) return { head: '', tail: line, from };
  const spans = secretSpans(line, secrets);
  // Spans never overlap, so one crosses the cut at most.
  const across = spans.find((s) => s.start < cut && cut < s.end);
  if (!across || across.start > from) {
    const at = across ? across.start : cut;
    return { head: shown(line, spans, from, at), tail: line.slice(at), from: 0 };
  }
  return { head: shown(line, spans, from, across.end), tail: line.slice(cut), from: across.end - cut };
}

export class DevServerService {
  private readonly servers = new Map<string, Server>();
  /** One start or stop at a time per room: two starts racing could both take the same port. */
  private readonly roomLocks = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private readonly deps: DevServerDeps) {}

  list(): DevServerInfo[] {
    return [...this.servers.values()].map((s) => this.info(s)).filter((i): i is DevServerInfo => i !== null);
  }

  get(agentId: string, name = DEV_SCRIPT_NAME): DevServerInfo | null {
    const s = this.servers.get(keyOf(agentId, name));
    return s ? this.info(s) : null;
  }

  /** All the agent's processes. */
  ofAgent(agentId: string): DevServerInfo[] {
    return this.list().filter((s) => s.agentId === agentId);
  }

  /** Its last lines of output. */
  logs(agentId: string, name = DEV_SCRIPT_NAME): string {
    return this.servers.get(keyOf(agentId, name))?.output.join('\n') ?? '';
  }

  /** The URL of a server the app runs, for opening it; null for anything else. */
  urlOf(agentId: string, name = DEV_SCRIPT_NAME): string | null {
    const s = this.servers.get(keyOf(agentId, name));
    return s && s.status !== 'crashed' && s.port !== null ? this.url(s.port) : null;
  }

  /** How the room's dev script would start, for its settings. */
  async setup(roomId: string): Promise<DevSetupInfo> {
    const room = this.requireRoom(roomId);
    const found = devSetup(room.path, room.dev);
    const port = room.dev.port ?? this.freshPort(room, found.ok ? found.framework : 'other');
    const node = found.ok ? await this.pickNode(room.path, room.dev, found.engines) : null;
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
   * Starts one of the agent's processes and resolves once it's ready.
   * `switch` (the sidebar, the majordomo) puts the room's dev script on the
   * room's port, replacing whichever had it. `self` (a worker's own tool)
   * leaves others running and takes the next free port; one it already runs
   * the same way is reused, and one under the same name run another way is
   * replaced.
   */
  async start(agentId: string, mode: StartMode, spec: ProcessSpec = {}): Promise<DevServerInfo> {
    const server = await this.begin(agentId, mode, spec);
    await server.ready;
    const info = this.info(server);
    if (!info) throw new Error(`${this.requireAgent(agentId).name}'s room no longer exists.`);
    return info;
  }

  /** Takes the port and spawns it; its `ready` says whether it came up. */
  private async begin(agentId: string, mode: StartMode, spec: ProcessSpec): Promise<Server> {
    const agent = this.requireAgent(agentId);
    const room = this.roomOf(agent);
    const cwd = this.dirFor(agent, room, spec.dir);
    checkSpec(spec, () =>
      commandsRun(spec.command?.trim() || room.dev.command?.trim() || 'npm run dev', cwd),
    );
    const refs = spec.env ?? {};
    if (Object.keys(refs).length) {
      // Already running as asked: nothing new starts, so its references aren't read (or their commands run) again.
      const live = await this.inRoom(room.id, async () => {
        const now = this.requireAgent(agentId);
        const nowRoom = this.roomOf(now);
        const plan = this.plan(now, nowRoom, spec);
        // A room with no port yet gets one stored by startLocked, running or not.
        if (plan.roomScript && nowRoom.dev.port === null) return undefined;
        return this.runningAsAsked(now, mode, spec, plan, nowRoom.dev.port);
      });
      if (live) return live;
    }
    // Before the lock: a reference's command may take a while, and the room's other starts and stops shouldn't wait on it.
    const secrets = await this.resolveEnv(refs, cwd);
    // The lock covers taking the port, not the wait for it to be ready: Stop must work meanwhile.
    return this.inRoom(room.id, () => {
      // Read again inside the lock: a start queued behind another sees settings changed meanwhile.
      const now = this.requireAgent(agentId);
      return this.startLocked(now, this.roomOf(now), mode, spec, secrets);
    });
  }

  /** Stops one of the agent's processes, or (no name) all of them. */
  stop(agentId: string, name?: string): Promise<void> {
    return this.stopWhere((s) => s.agentId === agentId && (name === undefined || s.name === name));
  }

  /** The agent's processes running in `dir` (a worktree it gives up), or inside it. */
  stopIn(agentId: string, dir: string): Promise<void> {
    return this.stopWhere((s) => s.agentId === agentId && within(dir, s.cwd));
  }

  /** Every process in the room. */
  stopRoom(roomId: string): Promise<void> {
    return this.stopWhere((s) => s.roomId === roomId);
  }

  private async stopWhere(which: (s: Server) => boolean): Promise<void> {
    const these = [...this.servers.values()].filter(which);
    await Promise.all(these.map((s) => this.inRoom(s.roomId, () => this.stopServer(s))));
  }

  /**
   * Runs `fn` (a branch switch) with the agent's processes stopped: on Windows
   * a running one locks files in the worktree. Each starts again afterwards on
   * the same terms (its env resolved again), whether or not `fn` worked, since
   * the worktree is still there.
   */
  async around<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const live = [...this.servers.values()].filter((s) => s.agentId === agentId && s.status !== 'crashed');
    if (!live.length) return fn();
    const again = live.map((s) => ({
      spec: s.spec,
      what: this.what(s),
      mode: (s.name === DEV_SCRIPT_NAME &&
      s.spec.command === undefined &&
      (s.port === null || s.port === this.deps.rooms.get(s.roomId)?.dev.port)
        ? 'switch'
        : 'self') as StartMode,
    }));
    await this.stop(agentId);
    try {
      return await fn();
    } finally {
      // The switch waits for each to be started, not for it to be ready (up to 90 s).
      await Promise.all(
        again.map(({ spec, what, mode }) => {
          const failed = (err: Error) =>
            this.deps.report(
              agentId,
              `Its ${what} didn't start again after the branch switch: ${err.message}`,
            );
          return this.begin(agentId, mode, spec).then((s) => void s.ready.catch(failed), failed);
        }),
      );
    }
  }

  /** At quit: ends every process's tree and waits for them, so no worktree is left locked. */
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
   * At start: stops processes a crash left running (named by the rows they
   * left), then forgets them. A row's pid is stopped only if it's still the
   * process the app started: same program and command, started then, and
   * not running from another folder (elsewhere). A row from before the app
   * kept the program and command can't be told from a reused pid, so it's
   * only forgotten.
   */
  async cleanUpAfterCrash(): Promise<void> {
    const rows = this.deps.repo.list();
    if (rows.length === 0) return;
    // Forgotten now, not after the scans: one started meanwhile writes a row that must stay.
    for (const row of rows) this.deps.repo.remove(row.agentId, row.name, row.pid);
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
      const what = this.what(row);
      this.deps.report(
        row.agentId,
        res.failed.length
          ? `Couldn't stop ${name}'s ${what}, left running when the app last closed: ${this.describe(p)}. ${STOP_IT_YOURSELF}`
          : `Stopped ${name}'s ${what}, left running when the app last closed.`,
      );
    }
  }

  private async startLocked(
    agent: Agent,
    room: Room,
    mode: StartMode,
    spec: ProcessSpec,
    secrets: Array<[string, string]>,
  ): Promise<Server> {
    if (this.closed) throw new Error('Two Maggots Estate is closing.');
    const plan = this.plan(agent, room, spec);
    const { name, cwd, framework, usesPort, roomScript, makeCommand, readyWhen } = plan;
    const node = await this.pickNode(cwd, room.dev, plan.engines);
    if (!node.ok) throw new Error(node.reason);

    // Only the dev script stores the room's port: a process of another kind would fix it at that kind's default.
    const roomPort = !usesPort
      ? null
      : (room.dev.port ?? (roomScript ? this.assignPort(room, framework) : this.freshPort(room, framework)));
    const live = this.runningAsAsked(agent, mode, spec, plan, roomPort);
    if (live) return live;
    const own = this.servers.get(keyOf(agent.id, name));
    if (own) await this.stopServer(own);
    let port: number | null = null;
    if (roomPort !== null) {
      port = roomPort;
      if (roomScript && mode === 'switch') {
        // Whoever had the room's port gives it up.
        for (const s of [...this.servers.values()])
          if (s.roomId === room.id && s.port === roomPort) await this.stopServer(s);
      } else if (
        !roomScript ||
        [...this.servers.values()].some(
          (s) => s.roomId === room.id && s.port === roomPort && s.status !== 'crashed',
        )
      ) {
        port = await this.nextFreePort(room, roomPort);
      }
      await this.clearPort(port, agent);
    }

    const command = port === null ? makeCommand(0) : makeCommand(port);
    // Every value set through buildAgentEnv: the keys it keeps from agents stay out of here too.
    const env = withNode(
      buildAgentEnv(process.env, {
        ...Object.fromEntries(secrets),
        ...(port === null ? {} : { PORT: String(port) }),
      }),
      node.install,
    );
    const child = (this.deps.spawn ?? defaultSpawn)(command, { cwd, env });
    if (child.pid === undefined) throw new Error(`Couldn't start "${command}" in ${cwd}.`);
    // Node starts it with these, which is how a scan shows it on Windows, where cmd.exe stays (see learnIdentity).
    const executable = child.spawnfile;
    const commandLine = child.spawnargs.join(' ');
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const server: Server = {
      agentId: agent.id,
      name,
      roomId: room.id,
      port,
      cwd,
      command,
      node: node.install.version,
      pid: child.pid,
      startedAt: Date.now(),
      status: 'starting',
      readyWhen,
      spec: { ...spec, name },
      secrets,
      answered: false,
      matched: false,
      output: [],
      exited,
      ready: Promise.resolve(),
    };
    this.servers.set(keyOf(agent.id, name), server);
    this.deps.repo.put({
      agentId: agent.id,
      name,
      roomId: room.id,
      pid: child.pid,
      port,
      cwd,
      startedAt: server.startedAt,
      executable,
      commandLine,
    });
    const matches = typeof readyWhen === 'object' ? lineMatcher(readyWhen.output) : null;
    // Whole lines only, so a value split across two chunks is still found and hidden. Colour codes
    // go before the split, so `from` (what of `partial` was shown) counts the same text.
    const reader = () => {
      let partial = '';
      let from = 0;
      const keep = (lines: string[]) => {
        for (const line of lines) {
          if (!line.trim()) continue;
          server.output.push(line);
          if (matches && !server.matched && matches(line)) server.matched = true;
        }
        if (server.output.length > OUTPUT_LINES) server.output.splice(0, server.output.length - OUTPUT_LINES);
      };
      return {
        data: (chunk: Buffer | string) => {
          const lines = (partial + String(chunk)).replace(ANSI, '').split(/\r\n|\r|\n/);
          partial = lines.pop() ?? '';
          const out = lines.map((line, i) => hideSecrets(line, secrets, i === 0 ? from : 0));
          if (lines.length) from = 0;
          if (partial.length > LONGEST_LINE) {
            // A colour code the next piece finishes isn't text yet: cut what's before it, so the
            // tail keeps enough real characters to find a value whole.
            const open = ANSI_BEGUN.exec(partial)?.[0] ?? '';
            const cut = cutLine(partial.slice(0, partial.length - open.length), secrets, from);
            out.push(cut.head);
            partial = cut.tail + open;
            from = cut.from;
          }
          keep(out);
        },
        end: () => {
          keep([hideSecrets(partial, secrets, from)]);
          partial = '';
          from = 0;
        },
      };
    };
    for (const stream of [child.stdout, child.stderr]) {
      const r = reader();
      stream?.on('data', r.data);
      stream?.on('end', r.end);
    }
    void exited.then((code) => this.exited(server, code));
    server.ready = this.waitReady(server, exited);
    // Whoever started it hears how it went; this keeps a failure nobody awaits from going unhandled.
    server.ready.catch(() => undefined);
    this.deps.changed();
    return server;
  }

  /** What the spec would run, and how; reads the room's dev script, but starts and stores nothing. */
  private plan(agent: Agent, room: Room, spec: ProcessSpec): Plan {
    const name = spec.name ?? DEV_SCRIPT_NAME;
    const cwd = this.dirFor(agent, room, spec.dir);
    const custom = spec.command?.trim();
    let framework: Framework = 'other';
    let usesPort: boolean;
    let makeCommand: (port: number) => string;
    let engines: string | null;
    if (custom) {
      usesPort = custom.includes('{port}') || spec.ready === 'port';
      makeCommand = (port) => custom.replaceAll('{port}', String(port));
      engines = enginesOf(cwd);
    } else {
      const found = devSetup(cwd, room.dev, { needModules: true });
      if (!found.ok) throw new Error(`${room.name} gets no dev server: ${found.reason}`);
      ({ framework, usesPort, engines } = found);
      makeCommand = found.command;
    }
    const readyWhen: ReadyWhen = spec.ready ?? (usesPort ? 'port' : 'now');
    if (readyWhen === 'port' && !usesPort)
      throw new Error(
        `${room.name}'s dev script takes no port, so it can't be ready by one: use ready "now" or "output".`,
      );
    // Only the room's dev script goes on the room's port: anything else gets a free one past it.
    const roomScript = !custom && usesPort;
    return { name, cwd, custom, framework, usesPort, roomScript, makeCommand, engines, readyWhen };
  }

  /** The agent's process by that name, if it already runs as asked (and, switched to, on the room's port). */
  private runningAsAsked(
    agent: Agent,
    mode: StartMode,
    spec: ProcessSpec,
    plan: Plan,
    roomPort: number | null,
  ): Server | undefined {
    const own = this.servers.get(keyOf(agent.id, plan.name));
    if (!own || own.status === 'crashed' || !this.sameRun(own, plan.cwd, plan.custom, spec)) return undefined;
    return mode === 'self' || !plan.roomScript || own.port === roomPort ? own : undefined;
  }

  /** It runs what was asked now: same command, folder, readiness and env references. A wait counts only at a start. */
  private sameRun(s: Server, cwd: string, custom: string | undefined, spec: ProcessSpec): boolean {
    const was = s.spec;
    return (
      s.cwd === cwd &&
      (was.command?.trim() || undefined) === custom &&
      JSON.stringify(was.ready ?? null) === JSON.stringify(spec.ready ?? null) &&
      JSON.stringify(was.env ?? {}) === JSON.stringify(spec.env ?? {})
    );
  }

  /** The folder to run in: the agent's own worktree (or room folder), or one of its worktrees named by `dir`. */
  private dirFor(agent: Agent, room: Room, dir?: string): string {
    const home = agent.worktreePath ?? room.path;
    if (!dir?.trim()) return home;
    const roots = [home, ...agent.repoWorktrees.map((w) => w.path)];
    const full = resolve(home, dir.trim());
    if (!roots.some((r) => within(r, full)))
      throw new Error(`${dir} isn't in one of ${agent.name}'s worktrees: ${roots.join(', ')}.`);
    if (!existsSync(full)) throw new Error(`${full} doesn't exist.`);
    return full;
  }

  /** Each reference's value, by name, in the order given. Nothing of them is stored. */
  private async resolveEnv(refs: Record<string, EnvRef>, cwd: string): Promise<Array<[string, string]>> {
    const out: Array<[string, string]> = [];
    for (const [name, ref] of Object.entries(refs)) {
      if ('value' in ref) out.push([name, ref.value]);
      else if ('file' in ref) {
        const file = resolve(cwd, ref.file);
        let vars: Record<string, string>;
        try {
          vars = readDotenv(file);
        } catch (err) {
          throw new Error(`Couldn't read ${file} for ${name}: ${(err as Error).message}`, { cause: err });
        }
        const value = vars[ref.key];
        if (value === undefined) throw new Error(`${file} has no ${ref.key}, for ${name}.`);
        out.push([name, value]);
      } else {
        const run = this.deps.runForValue ?? defaultRunForValue;
        let value: string;
        try {
          value = (await run(ref.command, { cwd, env: buildAgentEnv(process.env) })).trim();
        } catch (err) {
          // No cause: exec's error carries the command's stdout, which may be the secret.
          // eslint-disable-next-line preserve-caught-error
          throw new Error(`"${ref.command}" (for ${name}) failed: ${(err as Error).message}`);
        }
        if (!value) throw new Error(`"${ref.command}" (for ${name}) printed nothing.`);
        out.push([name, value]);
      }
    }
    return out;
  }

  /**
   * Keeps its program and command as a scan shows them. Off Windows, sh runs
   * a simple command by replacing itself in the same pid, so what Node started
   * (`/bin/sh -c …`) is gone from the scan by the time it's ready.
   */
  private async learnIdentity(s: Server): Promise<void> {
    const p = (await this.deps.scanner.list().catch(() => [])).find((x) => x.pid === s.pid);
    // Stopped or exited meanwhile: its row is gone and mustn't come back.
    if (!p || this.servers.get(keyOf(s.agentId, s.name)) !== s || s.stopping || s.status !== 'running')
      return;
    // A command line the shell put an env value into isn't stored: the row keeps what Node started.
    if (hideSecrets(p.commandLine, s.secrets) !== p.commandLine) return;
    const { agentId, name, roomId, pid, port, cwd, startedAt } = s;
    this.deps.repo.put({
      agentId,
      name,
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
    let gone = false;
    void exited.then(() => (gone = true));
    const up = () => {
      s.status = 'running';
      s.answered = true;
      this.deps.changed();
      void this.learnIdentity(s);
    };
    if (s.readyWhen === 'now') {
      await Promise.race([exited, new Promise((r) => setTimeout(r, this.deps.settleMs ?? SETTLE_MS))]);
      if (!gone && !s.stopping) return up();
    } else {
      const probe = this.deps.probe ?? defaultProbe;
      const timeout =
        s.spec.waitSeconds !== undefined
          ? s.spec.waitSeconds * 1000
          : (this.deps.readyTimeoutMs ?? READY_TIMEOUT_MS);
      const deadline = Date.now() + timeout;
      while (!gone && !s.stopping) {
        if (s.readyWhen === 'port' ? await probe(s.port!) : s.matched) {
          // It may have been stopped or have exited during the probe.
          if (gone || s.stopping) break;
          return up();
        }
        if (Date.now() > deadline) {
          // Likely serving somewhere nobody would find it: it goes.
          await this.inRoom(s.roomId, () => this.stopServer(s));
          throw new Error(
            `${this.readyText(s, 'Nothing answered', 'No line of its output matched')} after ${Math.round(timeout / 1000)} s, so it was stopped. Its last output:\n${this.tail(s)}`,
          );
        }
        await new Promise((r) => setTimeout(r, this.deps.probeEveryMs ?? PROBE_EVERY_MS));
      }
    }
    if (s.stopping) throw new Error('It was stopped before it was ready.');
    await exited;
    throw new Error(
      `"${s.command}" exited before ${this.readyText(s, 'it answered', 'a line of its output matched')}. Its last output:\n${this.tail(s)}`,
    );
  }

  private readyText(s: Server, port: string, output: string): string {
    if (typeof s.readyWhen === 'object') return `${output} "${s.readyWhen.output}"`;
    return s.readyWhen === 'port' ? `${port} on port ${s.port}` : 'it got going';
  }

  private exited(s: Server, code: number | null): void {
    if (s.stopping || this.servers.get(keyOf(s.agentId, s.name)) !== s) return;
    this.deps.repo.remove(s.agentId, s.name);
    s.status = 'crashed';
    s.error = `It exited${code === null ? '' : ` with code ${code}`}.`;
    this.deps.changed();
    // One that never got ready is its start's error, told to whoever started it.
    if (s.answered)
      this.deps.report(s.agentId, `Its ${this.what(s)} stopped. ${s.error} Last output:\n${this.tail(s)}`);
  }

  /** How it's named in notes: the dev server on its port, or a process by its name. */
  private what(s: { name: string; port: number | null }): string {
    const on = s.port === null ? '' : ` on port ${s.port}`;
    return s.name === DEV_SCRIPT_NAME ? `dev server${on}` : `"${s.name}" process${on}`;
  }

  private tail(s: Server): string {
    return s.output.slice(-15).join('\n') || '(no output)';
  }

  private async stopServer(s: Server): Promise<void> {
    const key = keyOf(s.agentId, s.name);
    if (this.servers.get(key) === s) {
      this.servers.delete(key);
      this.deps.repo.remove(s.agentId, s.name);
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
      // A process the app runs (another room's side-by-side server, say): named as that.
      const ours = [...this.servers.values()].find((s) => under(s.pid, pid));
      if (ours) {
        const who = this.info(ours);
        throw new Error(
          `Port ${port} is in use by ${who ? `${who.agentName}'s ${this.what({ name: ours.name, port: null })} in ${who.roomName}` : 'another dev server'}. Stop it, or give the room another port in Settings.`,
        );
      }
      const root = orphans.find((o) => under(o.pid, pid));
      if (!root) {
        const owner = byPid.get(pid);
        const from = owner && this.agentRunning(owner);
        throw new Error(
          `Port ${port} is in use by ${owner ? this.describe(owner) : `PID ${pid}`}, ${from ? `running from ${from.name}'s worktree but not as one of the app's dev servers` : "which the app didn't start"}, so it was left alone. ${await another()}`,
        );
      }
      const res = await stopTrees(this.deps.scanner, [root], this.kill);
      const from = this.agentRunning(root) ?? this.agentRunning(byPid.get(pid) ?? root);
      const what = `${this.describe(root)}, left running from ${from ? `${from.name}'s worktree` : 'an agent worktree'}, which held port ${port}`;
      if (res.failed.length) {
        this.deps.report(from?.id ?? agent.id, `Couldn't stop ${what}. ${MAY_STILL_HOLD}`);
        throw new Error(`Port ${port} is held by ${what}, and it wouldn't stop. ${await another()}`);
      }
      this.deps.report(from?.id ?? agent.id, `Stopped ${what}.`);
    }
  }

  /**
   * A process as notes name it, every value the app holds hidden. checkSpec
   * keeps file and command values off command lines; this covers what a
   * running process's values put on another's (a port holder's, say). After a
   * crash nothing is held, so only checkSpec keeps them off.
   */
  private describe(p: ProcessInfo): string {
    return hideSecrets(
      describeProcess(p),
      [...this.servers.values()].flatMap((s) => s.secrets),
    );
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
  private freshPort(room: Room, framework: Framework): number {
    const taken = this.otherRoomPorts(room);
    for (const s of this.servers.values()) taken.add(s.port);
    let port = DEFAULT_PORT[framework];
    while (taken.has(port)) port++;
    return port;
  }

  /** Given out once and stored, so the room keeps it. */
  private assignPort(room: Room, framework: Framework): number {
    const port = this.freshPort(room, framework);
    this.deps.rooms.setDevPort(room.id, port);
    return port;
  }

  private async pickNode(dir: string, config: RoomDevConfig, engines: string | null): Promise<NodePick> {
    const { system, installed } = await this.deps.node.installs();
    return pickNode({ setting: config.node, pin: readPin(dir), engines, system, installed });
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
      name: s.name,
      roomId: s.roomId,
      roomName: room.name,
      port: s.port,
      url: s.port === null ? null : this.url(s.port),
      dir: s.cwd,
      status: s.status,
      command: s.command,
      env: s.secrets.map(([name]) => name),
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

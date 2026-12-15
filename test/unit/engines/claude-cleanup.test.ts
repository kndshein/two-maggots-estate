import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { HookCallback, Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeEngine, type QueryFn } from '../../../src/core/engines/claude/engine';
import type { AgentEvent } from '../../../src/core/engines/types';
import type { ProcessInfo, ProcessScanner } from '../../../src/core/util/processes';
import { fakeClaudeQuery } from '../../fakes/fake-claude-query';
import { proc } from '../../fakes/fake-processes';

const CLI = 500;
/** The clock when the CLI is spawned, and when it ends: processes start at 1,000 + pid, so in between. */
const SPAWNED_AT = 1_000;
const ENDED_AT = 5_000;

/** A process table: kill ends a process and everything under it, unless it's stubborn. */
function machine(initial: ProcessInfo[], stubborn: number[] = []) {
  let table = [...initial];
  const killed: number[] = [];
  /** The spawned CLI, which says when it exits. */
  const cli = new EventEmitter();
  const under = (pid: number): number[] => {
    const kids = table.filter((p) => p.ppid === pid).map((p) => p.pid);
    return [pid, ...kids.flatMap(under)];
  };
  const scanner: ProcessScanner = {
    list: async () => table.map((p) => ({ ...p })),
    portOwners: async () => [],
    listening: async () => [],
  };
  return {
    scanner,
    killed,
    cli,
    add: (p: ProcessInfo) => table.push(p),
    end: (pid: number) => {
      table = table.filter((p) => p.pid !== pid);
      if (pid === CLI) {
        vi.setSystemTime(ENDED_AT);
        cli.emit('exit', 0, null);
      }
    },
    kill: async (pid: number) => {
      killed.push(pid);
      const gone = new Set(under(pid).filter((p) => !stubborn.includes(p)));
      table = table.filter((p) => !gone.has(p.pid));
    },
  };
}

/** Starts a session and has the SDK "spawn" the CLI as pid CLI, as the real one would. */
async function started(
  m: ReturnType<typeof machine>,
  extra: {
    shellGuard?: (c: string) => string | null;
    onStop?: (lastText?: string) => string | undefined;
    query?: QueryFn;
    stderr?: PassThrough;
  } = {},
) {
  const query = fakeClaudeQuery();
  const leftovers: string[] = [];
  const session = await new ClaudeEngine({
    query: extra.query ?? query,
    processes: m.scanner,
    kill: m.kill,
    leftoverGraceMs: 0,
    stopTimeoutMs: 50,
    spawn: () => Object.assign(m.cli, { pid: CLI, stderr: extra.stderr ?? null }) as never,
  }).start({
    agentId: 'a1',
    cwd: process.cwd(),
    onPermission: async () => ({ behavior: 'allow' }),
    onLeftovers: (t) => leftovers.push(t),
    shellGuard: extra.shellGuard,
    onStop: extra.onStop,
  });
  return { query, session, leftovers };
}

function spawnCli(opts: Options): void {
  opts.spawnClaudeCodeProcess!({
    command: 'claude',
    args: [],
    env: {},
    signal: new AbortController().signal,
  } as SpawnOptions);
}

describe('Claude session cleanup', () => {
  // Only the clock: the session's own timers run as usual.
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: SPAWNED_AT }));
  afterEach(() => void vi.useRealTimers());

  it('stops what the session left running when it ends, and says so', async () => {
    const m = machine([
      proc(CLI, 1, 'claude'),
      proc(600, CLI, 'cmd /c npm run dev'),
      proc(601, 600, 'node vite'),
    ]);
    const { query, session, leftovers } = await started(m);
    spawnCli(query.calls[0]!);
    // The CLI ends with its input; its shell's children don't.
    m.end(CLI);
    await session.stop();
    expect(m.killed).toEqual([600]);
    expect(leftovers.join('\n')).toMatch(/Stopped PID 600 .*left running after its session ended\./);
  });

  it('says what wouldn’t stop', async () => {
    const m = machine([proc(CLI, 1, 'claude'), proc(600, CLI, 'node server.js')], [600]);
    const { query, session, leftovers } = await started(m);
    spawnCli(query.calls[0]!);
    m.end(CLI);
    await session.stop();
    expect(leftovers.join('\n')).toMatch(/Couldn't stop PID 600 .*Stop it .+\./);
  });

  it('stops nothing, and says nothing, when the session leaves nothing behind', async () => {
    const m = machine([proc(CLI, 1, 'claude'), proc(600, CLI, 'node mcp-server.js')]);
    const { query, session, leftovers } = await started(m);
    spawnCli(query.calls[0]!);
    m.end(CLI);
    m.end(600);
    await session.stop();
    expect(m.killed).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  it('stops nothing run by a process given the CLI’s pid after it ended, only what the CLI started', async () => {
    const m = machine([proc(CLI, 1, 'claude'), proc(600, CLI, 'node server.js')]);
    const { query, session, leftovers } = await started(m);
    spawnCli(query.calls[0]!);
    m.end(CLI);
    // Windows gives the pid to a program started after the CLI ended, which starts one of its own.
    m.add(proc(CLI, 1, 'C:\\Tools\\notepad.exe', 6_000));
    m.add(proc(800, CLI, 'C:\\Tools\\notepad-helper.exe', 6_100));
    await session.stop();
    expect(m.killed).toEqual([600]);
    expect(leftovers.join('\n')).not.toMatch(/notepad/);
  });

  it('stops nothing when it never learned the CLI’s pid', async () => {
    const m = machine([proc(600, 1, 'node vite')]);
    const { session, leftovers } = await started(m);
    await session.stop();
    expect(m.killed).toEqual([]);
    expect(leftovers).toEqual([]);
  });

  it('after stopping background work, stops what outlived it but keeps the CLI’s own children', async () => {
    const m = machine([
      proc(CLI, 1, 'claude'),
      proc(600, CLI, 'node mcp-server.js'),
      proc(700, CLI, 'bash -c "npm run dev"'),
      proc(701, 700, 'node vite'),
    ]);
    const { query, session, leftovers } = await started(m);
    spawnCli(query.calls[0]!);
    const q = query.queries[0]!;
    q.push({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'npm run dev' }],
    });
    void (async () => {
      for await (const _ of session.events);
    })();
    await new Promise((r) => setTimeout(r, 10));
    // Stopping the task ends its shell, but not the server under it.
    const stopTask = q.stopTask.bind(q);
    q.stopTask = async (id) => {
      m.end(700);
      await stopTask(id);
    };
    await session.stopBackground!();
    expect(q.stoppedTasks).toEqual(['b1']);
    expect(m.killed).toEqual([701]);
    expect(leftovers.join('\n')).toMatch(/Stopped PID 701 .*after its background work was stopped\./);
    await session.stop();
  });

  it('refuses a shell command the guard says no to, with its reason, and lets others run', async () => {
    const m = machine([]);
    const guard = (c: string) => (c.includes('npm run dev') ? 'Use the dev_server tool.' : null);
    const { query, session } = await started(m, { shellGuard: guard });
    const matcher = query.calls[0]!.hooks!.PreToolUse![0]!;
    expect(matcher.matcher).toBe('Bash|PowerShell');
    const hook = matcher.hooks[0]!;
    const ask = (command: string) =>
      hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as never, 't1', {
        signal: new AbortController().signal,
      });
    expect(await ask('npm run dev')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Use the dev_server tool.',
      },
    });
    expect(await ask('npm test')).toEqual({});
    await session.stop();
  });

  describe('the stop check', () => {
    const stopping = (hook: HookCallback, last: string, signal = new AbortController().signal) =>
      hook(
        { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: last } as never,
        undefined,
        { signal },
      );

    it('keeps the turn going with its reason, given the reply’s last words, and ends it on none', async () => {
      const seen: Array<string | undefined> = [];
      const onStop = (last?: string) => {
        seen.push(last);
        return last?.endsWith('?') ? 'Ask it on a card.' : undefined;
      };
      const guard = () => null;
      const { query, session } = await started(machine([]), { shellGuard: guard, onStop });
      // Alongside the shell guard, not in its place.
      expect(query.calls[0]!.hooks!.PreToolUse).toHaveLength(1);
      const hook = query.calls[0]!.hooks!.Stop![0]!.hooks[0]!;
      expect(await stopping(hook, 'Which name?')).toEqual({ decision: 'block', reason: 'Ask it on a card.' });
      expect(await stopping(hook, 'Done.')).toEqual({});
      expect(seen).toEqual(['Which name?', 'Done.']);
      await session.stop();
    });

    it('never keeps a turn going once its call was cancelled or the session is stopping', async () => {
      const onStop = vi.fn(() => 'Ask it on a card.');
      const { query, session } = await started(machine([]), { onStop });
      const hook = query.calls[0]!.hooks!.Stop![0]!.hooks[0]!;
      const cancelled = new AbortController();
      cancelled.abort();
      expect(await stopping(hook, 'Which name?', cancelled.signal)).toEqual({});
      await session.stop();
      expect(await stopping(hook, 'Which name?')).toEqual({});
      expect(onStop).not.toHaveBeenCalled();
    });
  });

  it('adds no hooks without a guard', async () => {
    const { query, session } = await started(machine([]));
    expect(query.calls[0]!.hooks).toBeUndefined();
    await session.stop();
  });

  it('says what the CLI wrote to stderr when it fails', async () => {
    const fake = fakeClaudeQuery();
    let fail!: () => void;
    const failed = new Promise<void>((r) => (fail = r));
    const query: QueryFn = (params) => {
      const q = fake(params);
      return Object.assign(q, {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<never>> => {
            await failed;
            throw new Error('Claude Code process exited with code 1');
          },
        }),
      });
    };
    const stderr = new PassThrough();
    const { session } = await started(machine([]), { query, stderr });
    spawnCli(fake.calls[0]!);
    stderr.write('Error: settings.json is not valid JSON\n');
    await new Promise((r) => setTimeout(r, 5));
    fail();
    const events: AgentEvent[] = [];
    for await (const e of session.events) events.push(e);
    expect(events).toContainEqual({
      kind: 'error',
      message: 'Claude Code process exited with code 1\nError: settings.json is not valid JSON',
    });
  });
});

describe('app tools that ask', () => {
  it('leaves tools that ask the person off the allow list', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      appTools: [
        { name: 'list_rooms', description: 'Lists rooms.', input: {}, run: async () => '[]' },
        { name: 'stop_background', description: 'Stops it.', input: {}, ask: true, run: async () => '' },
      ],
      onPermission: async () => ({ behavior: 'allow' }),
    });
    expect(query.calls[0]!.allowedTools).toEqual(['mcp__estate__list_rooms']);
    await session.stop();
  });
});

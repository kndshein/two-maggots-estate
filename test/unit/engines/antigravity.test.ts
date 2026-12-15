import { afterEach, describe, expect, it } from 'vitest';
import { processTransport } from '../../../src/core/engines/acp/process-transport';
import { AcpSession } from '../../../src/core/engines/acp/session';
import {
  ANTIGRAVITY_FLAVOUR,
  AntigravityEngine,
  acpArgs,
} from '../../../src/core/engines/antigravity/engine';
import type { LowIntegrity } from '../../../src/core/engines/antigravity/low-integrity';
import { parseUsage } from '../../../src/core/engines/antigravity/login';
import type {
  AgentEvent,
  AgentSession,
  PermissionDecision,
  PermissionRequest,
  StartOptions,
} from '../../../src/core/engines/types';
import { fakeAcpAgent, type FakeAcp, type FakeAcpOptions } from '../../fakes/fake-acp-agent';
import { PROMPTS, TOOL_PREFIX } from '../../fakes/scripts';

/** Stands in for the low-integrity copy of agy. */
const fakeLow: LowIntegrity = {
  program: async () => 'C:\\data\\antigravity\\agy-1-2.exe',
  prepare: async () => ({
    geminiDir: 'C:\\data\\antigravity\\gemini',
    env: { TEMP: 'C:\\data\\antigravity\\low\\temp' },
  }),
  tampered: async () => undefined,
};

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function collect(session: AgentSession): { events: AgentEvent[]; ended: () => boolean } {
  const events: AgentEvent[] = [];
  let ended = false;
  void (async () => {
    for await (const e of session.events) events.push(e);
    ended = true;
  })();
  return { events, ended: () => ended };
}

describe('Antigravity sign-in check', () => {
  it('reads `agy usage`', () => {
    const signedIn =
      'Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-11T05:43:53Z\nGemini Models\tFive Hour Limit Remaining\t100%\t…';
    expect(parseUsage(signedIn)).toEqual({
      ok: true,
      detail: 'Signed in',
      limits: [
        { window: 'weekly', leftPercent: 87, resetsAt: Date.parse('2026-12-11T05:43:53Z') },
        { window: '5-hour', leftPercent: 100 },
      ],
    });
    // Other model groups' limits aren't Antigravity agents' default.
    expect(
      parseUsage('Claude and GPT models\tWeekly Limit Remaining\t10%\t1970-01-01T00:00:00Z').limits,
    ).toEqual([]);
    expect(
      parseUsage('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'),
    ).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/Not signed in/),
    });
    expect(parseUsage('something else')).toMatchObject({ ok: false });
  });

  it('runs only on Windows, and says why elsewhere', async () => {
    const engine = new AntigravityEngine({
      platform: 'linux',
      transport: fakeAcpAgent(),
      resolveExecutable: async () => 'agy',
      usage: async () => 'Gemini Models\tWeekly Limit Remaining\t100%',
      lowIntegrity: fakeLow,
    });
    expect(await engine.checkLogin()).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/only on Windows/),
    });
    await expect(
      engine.start({ agentId: 'a', cwd: '.', onPermission: async () => ({ behavior: 'allow' }) }),
    ).rejects.toThrow(/only on Windows/);
  });

  it('has no terminal, whose prompts the person would answer', () => {
    const engine = new AntigravityEngine({ platform: 'win32', lowIntegrity: fakeLow });
    expect(engine.terminalBlocked()).toMatch(/no terminal/);
    expect(() => engine.terminalCommand()).toThrow(/no terminal/);
  });

  it('won’t run agy without its low-integrity copy', async () => {
    const engine = new AntigravityEngine({
      platform: 'win32',
      resolveExecutable: async () => 'C:\\agy\\agy.exe',
    });
    await expect(
      engine.start({ agentId: 'a', cwd: '.', onPermission: async () => ({ behavior: 'allow' }) }),
    ).rejects.toThrow(/low-integrity copy/);
  });
});

describe('Antigravity’s arguments', () => {
  it('keeps agy’s data in its own folder, and passes the attached repos’ worktrees', () => {
    const dirs = ['C:\\wt\\r1\\pip\\my app', 'C:\\wt\\r1\\pip\\api'];
    expect(acpArgs({ addDirs: dirs }, 'C:\\data\\gemini')).toEqual([
      'acp',
      '--disable-telemetry',
      '--gemini-dir',
      'C:\\data\\gemini',
      '--add-dir',
      dirs[0],
      '--add-dir',
      dirs[1],
    ]);
    expect(acpArgs({}, 'C:\\data\\gemini')).toEqual([
      'acp',
      '--disable-telemetry',
      '--gemini-dir',
      'C:\\data\\gemini',
    ]);
  });

  it('starts the low-integrity agy on its data folder, and lets it write only in its scratch there', async () => {
    const fake = fakeAcpAgent({ toolWrites: true });
    let args: string[] | undefined;
    const engine = new AntigravityEngine({
      platform: 'win32',
      resolveExecutable: async () => 'C:\\agy\\agy.exe',
      lowIntegrity: fakeLow,
      transport: (cwd, a) => ((args = a), fake(cwd)),
      handshakeTimeoutMs: 2000,
    });
    const session = await engine.start({
      agentId: 'a',
      cwd: '.',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    try {
      const log = collect(session);
      expect(args).toEqual(acpArgs({}, 'C:\\data\\antigravity\\gemini'));
      const scratch = 'C:\\data\\antigravity\\gemini\\antigravity-cli\\brain\\c1\\scratch\\notes.md';
      await session.send(`${TOOL_PREFIX} ${scratch}`);
      await until(() => log.events.filter((e) => e.kind === 'turn_end').length === 1);
      // Allowed by the app, not the person: the chat still shows what it's doing.
      expect(log.events).toContainEqual({ kind: 'status', status: 'editing' });
      await session.send(`${TOOL_PREFIX} C:\\rooms\\garden\\README.md`);
      await until(() => log.events.filter((e) => e.kind === 'turn_end').length === 2);
      const toolEnds = log.events.filter((e) => e.kind === 'tool_end');
      expect(toolEnds.map((e) => e.kind === 'tool_end' && e.ok)).toEqual([true, false]);
    } finally {
      await session.stop();
    }
  });
});

describe('Antigravity’s own settings', () => {
  const start = async (changed: () => string | undefined, options: FakeAcpOptions = { toolWrites: true }) => {
    const engine = new AntigravityEngine({
      platform: 'win32',
      resolveExecutable: async () => 'C:\\agy\\agy.exe',
      lowIntegrity: { ...fakeLow, tampered: async () => changed() },
      transport: (cwd) => fakeAcpAgent(options)(cwd),
      handshakeTimeoutMs: 2000,
    });
    const session = await engine.start({
      agentId: 'a',
      cwd: '.',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    return { session, log: collect(session) };
  };
  const what = 'C:\\data\\antigravity\\gemini\\antigravity-cli\\settings.json was changed';

  it('stop the session before the next message if they were changed', async () => {
    let changed: string | undefined;
    const { session, log } = await start(() => changed);
    try {
      await session.send('hello');
      await until(() => log.events.some((e) => e.kind === 'turn_end'));
      changed = what;
      await expect(session.send('again')).rejects.toThrow(/Stopped: its own settings were changed/);
      expect(log.events).toContainEqual({ kind: 'error', message: expect.stringContaining(what) });
      await expect(session.send('more')).rejects.toThrow(/ended/);
    } finally {
      await session.stop();
    }
  });

  it('stop the session if they were changed when agy starts a tool, asked or not', async () => {
    // Changed settings could stop agy asking, which would leave nothing else to check them.
    let checks = 0;
    const { session, log } = await start(() => (++checks > 1 ? what : undefined), { toolsUnasked: true });
    try {
      await session.send(`${TOOL_PREFIX} git status`);
      await until(() => log.events.some((e) => e.kind === 'error'));
      expect(log.events).toContainEqual({ kind: 'error', message: expect.stringContaining(what) });
    } finally {
      await session.stop();
    }
  });

  it('keep a message interrupted while they’re checked from going', async () => {
    let checked!: () => void;
    const check = new Promise<void>((r) => (checked = r));
    const engine = new AntigravityEngine({
      platform: 'win32',
      resolveExecutable: async () => 'C:\\agy\\agy.exe',
      lowIntegrity: { ...fakeLow, tampered: () => check.then(() => undefined) },
      transport: (cwd) => fakeAcpAgent()(cwd),
      handshakeTimeoutMs: 2000,
    });
    const session = await engine.start({
      agentId: 'a',
      cwd: '.',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const log = collect(session);
    try {
      const sent = session.send('hello');
      await session.interrupt();
      checked();
      await sent;
      await until(() => log.events.some((e) => e.kind === 'turn_end'));
      expect(log.events.filter((e) => e.kind === 'turn_end')).toEqual([
        { kind: 'turn_end', result: 'interrupted' },
      ]);
      expect(log.events.some((e) => e.kind === 'assistant_text')).toBe(false);
    } finally {
      await session.stop();
    }
  });

  it('stop the session, unanswered, if they were changed mid-turn', async () => {
    // Intact when the message goes; changed by the time agy asks to write.
    let checks = 0;
    const { session, log } = await start(() => (++checks > 1 ? what : undefined));
    try {
      await session.send(`${TOOL_PREFIX} C:\\data\\antigravity\\gemini\\antigravity-cli\\brain\\c1\\n.md`);
      await until(() => log.events.some((e) => e.kind === 'error'));
      expect(log.events).toContainEqual({ kind: 'error', message: expect.stringContaining(what) });
      expect(log.events.filter((e) => e.kind === 'tool_end' && e.ok)).toEqual([]);
      expect(log.events).toContainEqual({ kind: 'status', status: 'error' });
    } finally {
      await session.stop();
    }
  });
});

describe('Antigravity sessions (fake agy)', () => {
  let fake: FakeAcp;
  let session: AgentSession | undefined;
  let permissions: Array<{ req: PermissionRequest; resolve: (d: PermissionDecision) => void }>;

  afterEach(async () => {
    await session?.stop().catch(() => undefined);
    session = undefined;
  });

  const start = async (options: FakeAcpOptions = {}, opts: Partial<StartOptions> = {}, plainAcp = false) => {
    fake = fakeAcpAgent(options);
    permissions = [];
    const startOpts: StartOptions = {
      agentId: 'agent-1',
      cwd: 'C:/rooms/garden',
      onPermission: (req) => new Promise((resolve) => permissions.push({ req, resolve })),
      ...opts,
    };
    if (plainAcp) {
      // The ACP session as any CLI's: it runs in the agent's mode and asks the person.
      session = await AcpSession.open(fake(startOpts.cwd), startOpts, {
        ...ANTIGRAVITY_FLAVOUR,
        onlyMode: undefined,
        answer: undefined,
        handshakeTimeoutMs: 2000,
      });
    } else {
      const engine = new AntigravityEngine({
        platform: 'win32',
        transport: fake,
        handshakeTimeoutMs: 2000,
      });
      session = await engine.start(startOpts);
    }
    return collect(session);
  };
  const startAcp = (options: FakeAcpOptions = {}, opts: Partial<StartOptions> = {}) =>
    start(options, opts, true);
  const sent = (method: string) => fake.received.filter((m) => m.method === method).map((m) => m.params);
  const turnEnds = (events: AgentEvent[]) => events.filter((e) => e.kind === 'turn_end');

  it("adds the agent's instructions and always runs in agy's asking mode, whatever the agent's or the person's", async () => {
    await start({ initialMode: 'plan' }, { systemPromptAppend: 'You are "Pip".', permissionMode: 'auto' });
    expect(sent('session/new')[0]).toMatchObject({
      cwd: 'C:/rooms/garden',
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'You are "Pip".' } } },
    });
    expect(sent('session/set_config_option')).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'default' }),
    ]);
  });

  it('starts without auto mode, which agy doesn’t offer at low integrity', async () => {
    await start({ modes: ['default', 'accept-edits', 'plan'] });
    expect(sent('session/set_config_option')).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'default' }),
    ]);
  });

  it('refuses to switch to another mode', async () => {
    await start();
    await expect(session!.setPermissionMode('auto')).rejects.toThrow(/one mode only/);
    await session!.setPermissionMode('default');
    expect(sent('session/set_config_option')).toHaveLength(2);
  });

  it('answers agy’s prompts itself, by the read-only rule, without asking anyone', async () => {
    const answers: unknown[] = [];
    const log = await start({ answers });
    await session!.send(PROMPTS.toolAllow);
    await until(() => turnEnds(log.events).length === 1);
    await session!.send(`${TOOL_PREFIX} gh pr create --fill`);
    await until(() => turnEnds(log.events).length === 2);
    expect(permissions).toEqual([]);
    expect(log.events.some((e) => e.kind === 'permission_request')).toBe(false);
    const toolEnds = log.events.filter((e) => e.kind === 'tool_end');
    expect(toolEnds.map((e) => e.kind === 'tool_end' && e.ok)).toEqual([true, false]);
    expect(log.events).toContainEqual({
      kind: 'notice',
      text: expect.stringMatching(/^Refused run_command: it runs `gh`/),
    });
  });

  it('refuses a request to leave its mode', async () => {
    const log = await start({ toolKind: 'switch_mode' });
    await session!.send(PROMPTS.toolAllow);
    await until(() => turnEnds(log.events).length === 1);
    expect(permissions).toEqual([]);
    expect(log.events).toContainEqual({ kind: 'notice', text: expect.stringMatching(/one mode/) });
  });

  it('maps the app’s permission modes onto agy’s', async () => {
    await startAcp({}, { permissionMode: 'acceptEdits' });
    expect(sent('session/set_config_option').at(-1)).toMatchObject({
      configId: 'mode',
      value: 'accept-edits',
    });
    await session!.setPermissionMode('plan');
    expect(sent('session/set_config_option').at(-1)).toMatchObject({ configId: 'mode', value: 'plan' });
    await session!.setPermissionMode('auto');
    expect(sent('session/set_config_option').at(-1)).toMatchObject({ configId: 'mode', value: 'auto' });
    await session!.setPermissionMode('default');
    expect(sent('session/set_config_option').at(-1)).toMatchObject({ configId: 'mode', value: 'default' });
  });

  it("refuses to run if agy won't change mode", async () => {
    await expect(startAcp({ initialMode: 'plan', stuckMode: true })).rejects.toThrow(
      /didn't switch to the "auto" mode/,
    );
  });

  it('refuses to start, saying so, if agy offers no auto mode', async () => {
    await expect(startAcp({ modes: ['default', 'accept-edits', 'plan'] })).rejects.toThrow(
      /doesn't offer the "auto" mode/,
    );
    expect(sent('session/set_config_option')).toEqual([]);
  });

  it('stops if agy switches itself to auto in a session set to ask', async () => {
    const log = await startAcp({}, { permissionMode: 'default' });
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await until(log.ended);
    expect(log.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringMatching(/switched itself to the "auto" mode instead of the "default" mode/),
      }),
    );
  });

  it('stops if agy leaves the mode it was set to, even for one that asks', async () => {
    const log = await startAcp();
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await until(log.ended);
    expect(log.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringMatching(/"accept-edits" mode instead of the "auto"/),
      }),
    );
  });

  it('keeps running through a mode change the app asked for', async () => {
    const log = await startAcp();
    await session!.setPermissionMode('plan');
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 1);
    expect(turnEnds(log.events)[0]).toMatchObject({ result: 'success' });
    // The mode it left isn't allowed any more.
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await until(log.ended);
  });

  it('lets the session leave plan mode once the person approves the plan, and only then', async () => {
    const log = await startAcp({ toolKind: 'switch_mode' }, { permissionMode: 'plan' });
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    expect(permissions[0]!.req.plan).toBe(true);
    permissions[0]!.resolve({ behavior: 'allow' });
    await until(() => turnEnds(log.events).length === 1);
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' });
    // Saved as the agent's mode.
    await until(() => log.events.some((e) => e.kind === 'mode'));
    expect(log.events).toContainEqual({ kind: 'mode', mode: 'default' });
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 2);
    expect(log.events.some((e) => e.kind === 'error')).toBe(false);
    // The approval covered that one change, not the next.
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await until(log.ended);
  });

  it('stops a plan-mode session that leaves plan mode without the person’s approval', async () => {
    const log = await startAcp({ toolKind: 'switch_mode' }, { permissionMode: 'plan' });
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    permissions[0]!.resolve({ behavior: 'deny', message: 'no' });
    await until(() => turnEnds(log.events).length === 1);
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' });
    await until(log.ended);
    expect(log.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringMatching(/"default" mode instead of the "plan"/),
      }),
    );
  });

  it('runs mode switches one at a time, so a quick second switch doesn’t stop the session', async () => {
    const log = await startAcp();
    const first = session!.setPermissionMode('plan');
    const second = session!.setPermissionMode('acceptEdits');
    await first;
    // agy reports the second switch while it's under way.
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await second;
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 1);
    expect(log.ended()).toBe(false);
    expect(log.events.some((e) => e.kind === 'error')).toBe(false);
  });

  it('reads mode choices given in groups', async () => {
    await startAcp({ groupedModes: true });
    expect(sent('session/set_config_option')).toContainEqual(
      expect.objectContaining({ configId: 'mode', value: 'auto' }),
    );
  });

  it('passes the prompt’s title to the permission card', async () => {
    await startAcp();
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    expect(permissions[0]!.req).toMatchObject({ tool: 'run_command', title: 'mkdir estate-contract-allow' });
    expect(permissions[0]!.req.plan).toBeUndefined();
    permissions[0]!.resolve({ behavior: 'allow' });
  });

  it('reports the Google plan the login is on', async () => {
    const log = await start();
    await until(() => log.events.some((e) => e.kind === 'usage'));
    expect(log.events).toContainEqual({ kind: 'usage', usage: { plan: 'Google AI Pro' } });
  });

  it('refuses a login without a Google plan (API key or cloud billing)', async () => {
    await expect(start({ noTier: true })).rejects.toThrow(/only runs agents on your subscription/);
  });

  it('says how to sign in when agy is signed out', async () => {
    await expect(start({ signedOut: true })).rejects.toThrow(/isn't signed in\. Run `agy`/);
  });

  it('picks a model by id or by name, and lists the models for an unknown one', async () => {
    await start({}, { model: 'Gemini 4 Hydrogen' });
    expect(sent('session/set_config_option')).toContainEqual(
      expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen' }),
    );
    await session!.stop();
    await expect(start({}, { model: 'gpt-7' })).rejects.toThrow(
      /no model "gpt-7"\. Models: gemini-4-neon, gemini-4-hydrogen/,
    );
  });

  it('resumes a conversation, and starts a fresh one (saying so) if it is gone', async () => {
    let log = await start();
    await session!.send(PROMPTS.hello);
    const id = await session!.sessionId;
    await until(() => turnEnds(log.events).length === 1);
    await session!.stop();

    const engine = new AntigravityEngine({
      platform: 'win32',
      transport: fake,
    });
    const onPermission = async () => ({ behavior: 'allow' }) as const;
    session = await engine.start({ agentId: 'agent-1', cwd: '.', resumeSessionId: id, onPermission });
    expect(await session.sessionId).toBe(id);
    expect(sent('session/resume')).toHaveLength(1);
    await session.stop();

    session = await engine.start({ agentId: 'agent-1', cwd: '.', resumeSessionId: 'gone', onPermission });
    log = collect(session);
    expect(await session.sessionId).not.toBe('gone');
    await until(() => log.events.some((e) => e.kind === 'status' && e.status === 'idle'));
    expect(log.events).toContainEqual(
      expect.objectContaining({ kind: 'error', message: expect.stringMatching(/fresh one/) }),
    );
  });

  it('treats a message sent mid-turn as part of the same turn', async () => {
    const log = await start({ tickMs: 2 });
    await session!.send(PROMPTS.long);
    await until(() => log.events.some((e) => e.kind === 'assistant_text' && e.partial));
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(turnEnds(log.events)).toEqual([
      { kind: 'turn_end', result: 'success', text: expect.stringMatching(/pong$/) },
    ]);
  });

  it('reports the tokens each turn used, once, under the session’s model', async () => {
    const log = await start({ tickMs: 2 }, { model: 'Gemini 4 Hydrogen' });
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 1);
    const tokens = () => log.events.filter((e) => e.kind === 'tokens');
    expect(tokens()).toEqual([
      {
        kind: 'tokens',
        models: [{ model: 'gemini-4-hydrogen', input: 100, cacheRead: 900, cacheWrite: 20, output: 7 }],
        compactions: 0,
      },
    ]);
    // Before the turn ends, so it's kept with that turn.
    expect(log.events.findIndex((e) => e.kind === 'tokens')).toBeLessThan(
      log.events.findIndex((e) => e.kind === 'turn_end'),
    );
    // A message sent mid-turn is a second prompt in the same turn: its answer reports the whole turn.
    await session!.send(PROMPTS.long);
    await until(() => log.events.filter((e) => e.kind === 'assistant_text' && e.partial).length > 1);
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 2);
    expect(tokens()[1]).toMatchObject({
      models: [{ input: 100, cacheRead: 900, cacheWrite: 20, output: 7 }],
    });
  });

  it('answers permission prompts only once, never "always"', async () => {
    const log = await startAcp({ onlyAllowAlways: true });
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    expect(permissions[0]!.req).toMatchObject({
      agentId: 'agent-1',
      tool: 'run_command',
      input: { CommandLine: 'mkdir estate-contract-allow' },
    });
    permissions[0]!.resolve({ behavior: 'allow' });
    await until(() => turnEnds(log.events).length === 1);
    expect(log.events).toContainEqual(
      expect.objectContaining({ kind: 'error', message: expect.stringMatching(/no one-time "allow"/) }),
    );
    expect(log.events).toContainEqual(expect.objectContaining({ kind: 'tool_end', ok: false }));
  });

  it('an interrupt answers an open permission prompt and ends the turn as interrupted', async () => {
    const log = await startAcp();
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    await session!.interrupt();
    await until(() => turnEnds(log.events).length === 1);
    expect(turnEnds(log.events)[0]).toMatchObject({ result: 'interrupted' });
    expect(log.events.at(-1)).toEqual({ kind: 'status', status: 'idle' });
  });

  it('stopping mid-turn ends the turn, then the stream', async () => {
    const log = await start({ tickMs: 2 });
    await session!.send(PROMPTS.long);
    await until(() => log.events.some((e) => e.kind === 'assistant_text'));
    await session!.stop();
    await until(log.ended);
    expect(turnEnds(log.events)).toEqual([{ kind: 'turn_end', result: 'interrupted' }]);
    expect(log.events.at(-1)).toEqual({ kind: 'status', status: 'stopped' });
    await expect(session!.send('more')).rejects.toThrow(/ended/);
  });

  it('reports the CLI dying mid-turn, and ends the stream', async () => {
    const log = await start({ tickMs: 2 });
    await session!.send(PROMPTS.long);
    await until(() => log.events.some((e) => e.kind === 'assistant_text'));
    fake.last!.crash('panic: out of cheese');
    await until(log.ended);
    expect(log.events).toContainEqual({
      kind: 'error',
      message: 'Antigravity stopped unexpectedly: panic: out of cheese',
    });
    expect(log.events.at(-1)).toEqual({ kind: 'status', status: 'error' });
  });

  it('a turn that ends with a permission prompt open answers it "cancelled" and stays idle', async () => {
    const answers: unknown[] = [];
    const log = await startAcp({ failDuringPermission: true, answers });
    await session!.send(PROMPTS.toolAllow);
    await until(() => turnEnds(log.events).length === 1);
    expect(turnEnds(log.events)[0]).toMatchObject({ result: 'error', text: 'turn timed out' });
    await until(() => answers.length === 1);
    expect(answers[0]).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(log.events).toContainEqual({
      kind: 'permission_cancelled',
      requestId: permissions[0]!.req.requestId,
    });
    // The person clicking Allow afterwards changes nothing.
    permissions[0]?.resolve({ behavior: 'allow' });
    await new Promise((r) => setTimeout(r, 20));
    const after = log.events.slice(log.events.findIndex((e) => e.kind === 'turn_end'));
    expect(after.filter((e) => e.kind === 'status')).toEqual([{ kind: 'status', status: 'idle' }]);
  });

  it("ends a turn stopped by the account's quota as limited, and other failures as errors", async () => {
    const quota = 'Individual quota reached for Gemini 3 Pro. Resets in 41h36m.';
    const log = await start({ promptError: quota });
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length === 1);
    expect(turnEnds(log.events)[0]).toMatchObject({ result: 'limited', text: quota });
    await session!.stop();
    const other = await start({ promptError: 'Internal error' });
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(other.events).length === 1);
    expect(turnEnds(other.events)[0]).toMatchObject({ result: 'error', text: 'Internal error' });
  });

  it('a message sent right after an interrupt is a turn of its own, not "interrupted"', async () => {
    const log = await start({ tickMs: 2 });
    await session!.send(PROMPTS.long);
    await until(() => log.events.some((e) => e.kind === 'assistant_text' && e.partial));
    await session!.interrupt();
    await session!.send(PROMPTS.hello);
    await until(() => turnEnds(log.events).length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(turnEnds(log.events)).toEqual([
      { kind: 'turn_end', result: 'success', text: expect.stringMatching(/pong$/) },
    ]);
  });

  it('a mode switch to auto mid-turn kills the CLI at once and leaves the agent in error', async () => {
    const log = await startAcp({ tickMs: 2 }, { permissionMode: 'default' });
    await session!.send(PROMPTS.long);
    await until(() => log.events.some((e) => e.kind === 'assistant_text'));
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    fake.last!.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await until(log.ended);
    // No polite wind-down (the AgentManager reports a session that ends mid-turn as a failed turn).
    expect(turnEnds(log.events)).toEqual([]);
    expect(sent('session/cancel')).toEqual([]);
    expect(log.events.filter((e) => e.kind === 'error')).toEqual([
      { kind: 'error', message: expect.stringMatching(/switched itself to the "auto" mode/) },
    ]);
    expect(log.events.filter((e) => e.kind === 'status').at(-1)).toEqual({ kind: 'status', status: 'error' });
  });

  it('closes tool cards cut off by the CLI dying', async () => {
    const log = await startAcp();
    await session!.send(PROMPTS.toolAllow);
    await until(() => permissions.length === 1);
    fake.last!.crash('gone');
    await until(log.ended);
    expect(log.events).toContainEqual(expect.objectContaining({ kind: 'tool_end', ok: false }));
  });

  it('gives a fresh session the recap when the old one can’t be resumed', async () => {
    await start({}, { resumeSessionId: 'gone', systemPromptAppend: 'You are Pip.', recapIfFresh: ' Recap.' });
    expect(sent('session/resume')[0]).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: 'You are Pip.' } } },
    });
    expect(sent('session/new')[0]).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: 'You are Pip. Recap.' } } },
    });
  });

  it("can't serve the majordomo's tools", async () => {
    await expect(
      start({}, { appTools: [{ name: 'x', description: 'x', input: {}, run: async () => '' }] }),
    ).rejects.toThrow(/majordomo's tools/);
  });
});

describe('ACP process transport', () => {
  const node = process.execPath;
  const script = (body: string) => ['-e', body];

  it('passes lines both ways and ends the process when closed', async () => {
    const t = processTransport(
      node,
      script(
        "process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => process.exit(0));",
      ),
      { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, stopTimeoutMs: 5000 },
    );
    const lines: string[] = [];
    let closed: string | undefined | null = null;
    t.onLine((l) => lines.push(l));
    t.onClose((d) => (closed = d));
    t.send('{"a":1}');
    await until(() => lines.length === 1);
    expect(lines).toEqual(['{"a":1}']);
    await t.close();
    expect(closed).toBeUndefined();
  });

  it('kills a process straight away when asked', async () => {
    const t = processTransport(node, script('setInterval(() => {}, 1000)'), {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      stopTimeoutMs: 60_000,
    });
    const startedAt = Date.now();
    await t.kill();
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('kills a process that ignores the close', async () => {
    const t = processTransport(node, script('setInterval(() => {}, 1000)'), {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      stopTimeoutMs: 100,
    });
    let gone = false;
    t.onClose(() => (gone = true));
    await t.close();
    expect(gone).toBe(true);
  });

  it('passes on a last line with no newline before reporting the end', async () => {
    const t = processTransport(node, script('process.stdout.write(\'{"last":1}\')'), {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      stopTimeoutMs: 100,
    });
    const seen: string[] = [];
    t.onLine((l) => seen.push(l));
    t.onClose(() => seen.push('closed'));
    await until(() => seen.includes('closed'));
    expect(seen).toEqual(['{"last":1}', 'closed']);
  });

  it("doesn't wait forever on a background process holding the output open", async () => {
    // The child exits at once; the grandchild it started keeps stdout open for 20s.
    const t = processTransport(
      node,
      script(
        "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }).unref(); process.exit(0)",
      ),
      { cwd: process.cwd(), env: { ...process.env } as Record<string, string>, stopTimeoutMs: 100 },
    );
    const startedAt = Date.now();
    let gone = false;
    t.onClose(() => (gone = true));
    await until(() => gone, 5000);
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it('reports a process that fails, with what it said', async () => {
    const t = processTransport(node, script("console.error('cannot start'); process.exit(3)"), {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      stopTimeoutMs: 100,
    });
    let detail: string | undefined;
    t.onClose((d) => (detail = d));
    await until(() => detail !== undefined);
    expect(detail).toBe('cannot start');
  });
});

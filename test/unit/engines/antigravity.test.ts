import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processTransport } from '../../../src/core/engines/acp/process-transport';
import { AntigravityEngine, acpArgs } from '../../../src/core/engines/antigravity/engine';
import { parseUsage, unsafeSettings } from '../../../src/core/engines/antigravity/login';
import type {
  AgentEvent,
  AgentSession,
  PermissionDecision,
  PermissionRequest,
  StartOptions,
} from '../../../src/core/engines/types';
import { fakeAcpAgent, type FakeAcp, type FakeAcpOptions } from '../../fakes/fake-acp-agent';
import { PROMPTS } from '../../fakes/scripts';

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

  describe('refuses settings that act without asking', () => {
    let dir: string;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const settings = (body: string) => {
      dir = mkdtempSync(join(tmpdir(), 'estate-agy-'));
      const file = join(dir, 'settings.json');
      writeFileSync(file, body);
      return file;
    };

    it.each(['always-proceed', 'Always-Proceed', 'some-new-mode'])('%s', (value) => {
      expect(unsafeSettings(settings(JSON.stringify({ toolPermission: value })))).toMatch(value);
    });
    it.each(['request-review', 'strict', 'proceed-in-sandbox'])('but not %s', (value) => {
      expect(unsafeSettings(settings(JSON.stringify({ toolPermission: value })))).toBeUndefined();
    });
    it('or a missing or broken file', () => {
      expect(unsafeSettings(join(tmpdir(), 'no-such-estate-file.json'))).toBeUndefined();
      expect(unsafeSettings(settings('{nope'))).toBeUndefined();
    });
  });

  it("won't start while the settings are unsafe, and says why in the login check", async () => {
    const engine = new AntigravityEngine({
      transport: fakeAcpAgent(),
      resolveExecutable: async () => 'agy.exe',
      usage: async () => 'Gemini Models\tWeekly Limit Remaining\t100%',
      unsafeSettings: () => 'Your Antigravity settings have "toolPermission": "always-proceed"',
    });
    expect(await engine.checkLogin()).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/always-proceed/),
    });
    await expect(
      engine.start({ agentId: 'a', cwd: '.', onPermission: async () => ({ behavior: 'allow' }) }),
    ).rejects.toThrow(/always-proceed/);
  });

  it('won’t open the terminal while the settings are unsafe either', () => {
    const engine = new AntigravityEngine({ unsafeSettings: () => 'always-proceed is set' });
    expect(() => engine.terminalCommand({ cwd: '.' })).toThrow(/always-proceed/);
  });

  it('opens the terminal on the same conversation, in the agent’s mode (auto by default) and model', () => {
    const engine = new AntigravityEngine({ unsafeSettings: () => undefined });
    expect(engine.terminalCommand({ cwd: '.', sessionId: 'abc', model: 'gemini-4-hydrogen' })).toEqual({
      file: 'agy',
      args: ['--settings', '{"agentMode":"auto"}', '--model', 'gemini-4-hydrogen', '--conversation', 'abc'],
    });
    expect(engine.terminalCommand({ cwd: '.', permissionMode: 'acceptEdits' }).args).toEqual([
      '--settings',
      '{"agentMode":"accept-edits"}',
    ]);
    expect(engine.terminalCommand({ cwd: '.', permissionMode: 'default' }).args).toEqual([
      '--settings',
      '{"agentMode":""}',
    ]);
  });
});

describe('Antigravity extra folders', () => {
  it('passes the attached repos’ worktrees to the session and the terminal', () => {
    const dirs = ['C:\\wt\\r1\\pip\\my app', 'C:\\wt\\r1\\pip\\api'];
    expect(acpArgs({ addDirs: dirs })).toEqual([
      'acp',
      '--disable-telemetry',
      '--add-dir',
      dirs[0],
      '--add-dir',
      dirs[1],
    ]);
    expect(acpArgs({})).toEqual(['acp', '--disable-telemetry']);
    const engine = new AntigravityEngine({ unsafeSettings: () => undefined });
    expect(engine.terminalCommand({ cwd: '.', addDirs: dirs }).args).toEqual([
      '--settings',
      '{"agentMode":"auto"}',
      '--add-dir',
      dirs[0],
      '--add-dir',
      dirs[1],
    ]);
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

  const start = async (options: FakeAcpOptions = {}, opts: Partial<StartOptions> = {}) => {
    fake = fakeAcpAgent(options);
    permissions = [];
    const engine = new AntigravityEngine({
      transport: fake,
      unsafeSettings: () => undefined,
      handshakeTimeoutMs: 2000,
    });
    session = await engine.start({
      agentId: 'agent-1',
      cwd: 'C:/rooms/garden',
      onPermission: (req) => new Promise((resolve) => permissions.push({ req, resolve })),
      ...opts,
    });
    return collect(session);
  };
  const sent = (method: string) => fake.received.filter((m) => m.method === method).map((m) => m.params);
  const turnEnds = (events: AgentEvent[]) => events.filter((e) => e.kind === 'turn_end');

  it("adds the agent's instructions and always sets the agent's mode (auto by default), whatever the person's default", async () => {
    await start({ initialMode: 'plan' }, { systemPromptAppend: 'You are "Pip".' });
    expect(sent('session/new')[0]).toMatchObject({
      cwd: 'C:/rooms/garden',
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'You are "Pip".' } } },
    });
    expect(sent('session/set_config_option')).toContainEqual(
      expect.objectContaining({ configId: 'mode', value: 'auto' }),
    );
  });

  it('maps the app’s permission modes onto agy’s', async () => {
    await start({}, { permissionMode: 'acceptEdits' });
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
    await expect(start({ initialMode: 'plan', stuckMode: true })).rejects.toThrow(
      /didn't switch to the "auto" mode/,
    );
  });

  it('refuses to start, saying so, if agy offers no auto mode', async () => {
    await expect(start({ modes: ['default', 'accept-edits', 'plan'] })).rejects.toThrow(
      /doesn't offer the "auto" mode/,
    );
    expect(sent('session/set_config_option')).toEqual([]);
  });

  it('stops if agy switches itself to auto in a session set to ask', async () => {
    const log = await start({}, { permissionMode: 'default' });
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
    const log = await start();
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
    const log = await start();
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
    const log = await start({ toolKind: 'switch_mode' }, { permissionMode: 'plan' });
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
    const log = await start({ toolKind: 'switch_mode' }, { permissionMode: 'plan' });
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
    const log = await start();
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
    await start({ groupedModes: true });
    expect(sent('session/set_config_option')).toContainEqual(
      expect.objectContaining({ configId: 'mode', value: 'auto' }),
    );
  });

  it('passes the prompt’s title to the permission card', async () => {
    await start();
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

    const engine = new AntigravityEngine({ transport: fake, unsafeSettings: () => undefined });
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
    const log = await start({ onlyAllowAlways: true });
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
    const log = await start();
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
    const log = await start({ failDuringPermission: true, answers });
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
    const log = await start({ tickMs: 2 }, { permissionMode: 'default' });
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
    const log = await start();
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

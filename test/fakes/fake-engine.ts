// FakeEngine (BUILD_SPEC 4.4): implements EngineInfo with a scripted event
// stream, so UI, office and lead tests never need a real CLI.

import { randomUUID } from 'node:crypto';
import { HeadsUpLog } from '../../src/core/engines/claude/engine';
import { AsyncQueue } from '../../src/core/util/async-queue';
import type { EffortLevel } from '../../src/shared/settings';
import type {
  AgentEvent,
  AgentSession,
  AgentStatus,
  EngineInfo,
  LoginStatus,
  PermissionMode,
  StartOptions,
} from '../../src/core/engines/types';
import type { BackgroundTask } from '../../src/shared/agent-events';
import { isToolPrompt, PROMPTS } from './scripts';
import { toolCall } from './tool-call';

export interface FakeEngineOptions {
  login?: LoginStatus;
  /** Delay between scripted events, in ms. */
  tickMs?: number;
  /** Modes a live session refuses to switch to. */
  refuseModes?: PermissionMode[];
  /** Every send fails, as a session that has ended would. */
  failSends?: boolean;
  /** It serves app tools to workers (as Claude does), so worker hooks add theirs. */
  mcpTools?: boolean;
  /** It can't read Linear (as Antigravity can't). Default: it can, as Claude does. */
  noLinear?: boolean;
}

/** Prompts only this fake understands. */
export const FAKE_PROMPTS = {
  /** Asks permission to leave plan mode (to go ahead with its plan). */
  planApproval: 'FAKE: ask to go ahead with the plan',
  /** Auto mode's classifier blocks a Bash call. */
  blocked: 'FAKE: try a blocked command',
  /** Says it runs in another mode than the one set. */
  fallback: 'FAKE: fall back to asking',
  /** Asks permission for a Linear action, which only the person may answer. */
  connector: 'FAKE: delete a Linear comment',
  /** The person approved its plan: it leaves plan mode for the ask-first one. */
  leavePlan: 'FAKE: leave plan mode',
  /** Asks permission, then stops waiting on it (as Claude does when it cancels the call). */
  cancelledPrompt: 'FAKE: ask, then give up',
  /** Starts a reviewer in the background and ends its turn waiting for it. */
  background: 'FAKE: start a background reviewer',
  /** Starts a reviewer in the background that ends just before the turn does. */
  backgroundEndsFirst: 'FAKE: start a quick background reviewer',
  /** Starts a dev server in the background (FAKE_SERVER) and ends its turn. */
  server: 'FAKE: start a dev server',
  /** Starts a dev server in the background that already listens when its turn ends. */
  serverListening: 'FAKE: start a listening dev server',
  /** Starts a dev server and the reviewer in the background, and ends its turn waiting for the reviewer. */
  serverAndReviewer: 'FAKE: start a dev server and a background reviewer',
  /** Starts a reviewer in the background, then its turn fails. */
  backgroundThenError: 'FAKE: start a background reviewer, then fail',
  /** Asks the person two questions (AskUserQuestion), then says what it was told. */
  question: 'FAKE: ask the person',
  /** Reports the tokens its turn used (with a subagent's model) and a compaction. */
  tokens: 'FAKE: use some tokens',
  /** Its turn fails with an error. */
  fail: 'FAKE: fail this turn',
  /** Its turn stops at the account's usage limit. */
  limited: 'FAKE: hit the usage limit',
  /** Calls one of its app tools: the prompt goes on with the tool's name, then its input as JSON. */
  appTool: 'FAKE: call app tool ',
  /** Plays a FakeScript: the prompt goes on with it as JSON. */
  script: 'FAKE: play ',
} as const;

/** A turn FAKE_PROMPTS.script plays: its app tool calls, in order, then its reply. */
export interface FakeScript {
  /**
   * App tools by name, run. One with `result` is a connector's, by its full
   * name (like mcp__claude_ai_Linear__save_comment): it isn't run, it just ends
   * so, told as the engine tells it (heads_up, for one of HEADS_UP that went
   * through, by the engine's HeadsUpLog: `response` is what the call returned,
   * as the engine's hook gets it). With `bySubagent` too, a subagent made it: no card.
   */
  tools?: Array<{
    name: string;
    args?: Record<string, unknown>;
    result?: { ok: boolean; summary?: string };
    response?: unknown;
    bySubagent?: boolean;
  }>;
  say?: string;
  /** What it does if the turn is sent back as it would end (StartOptions.onStop). */
  sentBack?: FakeScript;
}

/** How many times one turn is sent back before the fake ends it anyway: the app should stop well before. */
const MAX_SENT_BACK = 3;

/** The questions FAKE_PROMPTS.question asks. */
export const FAKE_QUESTIONS = [
  {
    question: 'Which database?',
    header: 'Database',
    options: [{ label: 'Postgres', description: 'The usual' }, { label: 'SQLite' }],
  },
  { question: 'Which checks?', options: [{ label: 'Lint' }, { label: 'Tests' }], multiSelect: true },
];

/** The background task FAKE_PROMPTS.background starts. */
export const FAKE_REVIEWER = { id: 'task-reviewer', description: 'Review the change' };

/** The background command FAKE_PROMPTS.server starts. */
export const FAKE_SERVER = { id: 'task-server', description: 'Dev server', command: 'npm run dev' };

export class FakeEngine implements EngineInfo {
  readonly id = 'claude' as const;
  readonly displayName = 'Fake engine';
  readonly usageNote = 'Fake usage.';
  readonly capabilities: EngineInfo['capabilities'];
  readonly started: StartOptions[] = [];
  /** Every session it started, in order. */
  readonly sessions: FakeSession[] = [];

  constructor(private readonly opts: FakeEngineOptions = {}) {
    this.capabilities = {
      structuredChat: true,
      permissionRequests: true,
      interrupt: true,
      resume: true,
      mcpTools: opts.mcpTools ?? false,
      linear: !opts.noLinear,
    };
  }

  async checkLogin(): Promise<LoginStatus> {
    return this.opts.login ?? { ok: true, detail: 'Fake subscription' };
  }

  terminalCommand(opts: { cwd: string; sessionId?: string }) {
    return { file: 'fake', args: opts.sessionId ? ['--resume', opts.sessionId] : [] };
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    this.started.push(opts);
    const session = new FakeSession(
      opts,
      this.opts.tickMs ?? 1,
      this.opts.refuseModes ?? [],
      this.opts.failSends,
    );
    this.sessions.push(session);
    return session;
  }
}

/** A turn and what can end it early. `text` is null for a turn the session starts by itself. */
interface Turn {
  text: string | null;
  interrupted: boolean;
  released: boolean;
}

export class FakeSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  readonly sessionId: Promise<string>;
  private id: string;
  private status: AgentStatus = 'starting';
  private announced = false;
  private turn: Promise<void> = Promise.resolve();
  /**
   * Turns queued or running, oldest first. Each is made when it's queued, so an
   * interrupt or finishLong that comes before it starts isn't lost, and none
   * carries over into the turn after.
   */
  private pending: Turn[] = [];
  private stopping = false;
  private ended = false;
  /** As the engine keeps it per session: what each heads-up says of a Harvest entry before an update. */
  private readonly headsUps = new HeadsUpLog();
  /** What it runs in the background now. */
  private background: BackgroundTask[] = [];
  /** Its commands listening on a port, as serving() finds them, each since when (0: can't tell). */
  readonly servers = new Map<string, number>();
  /** serving() fails, as a process scan can. */
  servingFails = false;
  /** Model and effort changes made mid-session, in order. */
  readonly configured: Array<{ model?: string; effort?: string }> = [];
  /** Why each turn that would have ended was sent back (StartOptions.onStop), in order. */
  readonly sentBack: string[] = [];
  /** What its next turn plays, whatever it's sent: for a turn on what the app sends (a report, say). */
  nextTurn: FakeScript | undefined;
  /** The turn's last reply text so far, as the Stop hook gets it. */
  private lastText: string | undefined;

  constructor(
    private readonly opts: StartOptions,
    private readonly tickMs: number,
    private readonly refuseModes: PermissionMode[] = [],
    private readonly failSends = false,
  ) {
    this.id = opts.resumeSessionId ?? `fake-${randomUUID()}`;
    this.sessionId = new Promise((resolve) => {
      this.resolveId = resolve;
    });
    this.emit({ kind: 'status', status: 'starting' });
    this.setStatus('idle');
  }

  private resolveId!: (id: string) => void;

  private emit(ev: AgentEvent): void {
    if (this.ended) return;
    if (ev.kind === 'assistant_text' && !ev.partial) this.lastText = ev.text;
    this.events.push(ev);
  }

  private setStatus(status: AgentStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.emit({ kind: 'status', status });
  }

  private tick(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.tickMs));
  }

  async configure(c: { model?: string; effort?: EffortLevel }): Promise<void> {
    this.configured.push(c);
  }

  async send(text: string): Promise<void> {
    if (this.ended || this.stopping || this.failSends) throw new Error('This session has ended');
    this.queue(text, (turn) => this.runTurn(text, turn));
  }

  /** Turns run one after another, like a real engine's input queue. */
  private queue(text: string | null, run: (turn: Turn) => Promise<void>): void {
    const turn: Turn = { text, interrupted: false, released: false };
    this.pending.push(turn);
    this.turn = this.turn.then(async () => {
      try {
        // Stopping interrupts the running turn (the long prompt's ends on its next tick); one still queued doesn't start.
        if (!this.ended && !this.stopping) await run(turn);
      } finally {
        this.pending.splice(this.pending.indexOf(turn), 1);
      }
    });
  }

  /**
   * Ends the long prompt's turn (as a finished count), now or when it starts.
   * Until then it runs until interrupted, so a test never waits out a count of
   * timer ticks (Windows rounds each up to about 15ms).
   */
  finishLong(): void {
    const turn = this.pending.find((t) => t.text?.startsWith(PROMPTS.long));
    if (!turn) throw new Error('No long prompt is queued or running');
    turn.released = true;
  }

  private async runTurn(text: string, turn: Turn): Promise<void> {
    this.lastText = undefined;
    if (!this.announced) {
      this.announced = true;
      this.emit({ kind: 'session', sessionId: this.id });
      this.resolveId(this.id);
    }
    this.setStatus('thinking');

    if (text.startsWith(FAKE_PROMPTS.fail)) {
      this.emit({ kind: 'turn_end', result: 'error', text: 'API Error: overloaded' });
      return this.setStatus('idle');
    }
    if (text.startsWith(FAKE_PROMPTS.limited)) {
      this.emit({ kind: 'turn_end', result: 'limited', text: 'Hit a usage limit on your Claude plan.' });
      return this.setStatus('idle');
    }
    if (text.startsWith(FAKE_PROMPTS.planApproval)) {
      const requestId = randomUUID();
      const request = { requestId, tool: 'ExitPlanMode', input: { plan: 'Do it' }, plan: true };
      const decision = this.opts.onPermission({ ...request, agentId: this.opts.agentId });
      this.emit({ kind: 'permission_request', ...request });
      this.setStatus('waiting_permission');
      const d = await decision;
      this.emit({
        kind: 'assistant_text',
        text: d.behavior === 'allow' ? 'Going ahead.' : 'Staying in plan mode.',
      });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.appTool)) {
      const [name = '', ...input] = text.slice(FAKE_PROMPTS.appTool.length).split(' ');
      await this.callTool(name, JSON.parse(input.join(' ') || '{}') as Record<string, unknown>);
      return this.endTurn('success');
    }
    if (this.nextTurn || text.startsWith(FAKE_PROMPTS.script)) {
      const script = this.nextTurn ?? (JSON.parse(text.slice(FAKE_PROMPTS.script.length)) as FakeScript);
      this.nextTurn = undefined;
      await this.play(script);
      return this.endTurn('success', script.sentBack);
    }
    if (text.startsWith(FAKE_PROMPTS.blocked)) {
      const toolUseId = `tool-${randomUUID()}`;
      this.emit({ kind: 'tool_start', toolUseId, tool: 'Bash', input: { command: 'git push --force' } });
      this.emit({
        kind: 'tool_end',
        toolUseId,
        ok: false,
        summary: 'Permission denied',
        blocked: 'Force-push',
      });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.question)) {
      const requestId = randomUUID();
      const input = { questions: FAKE_QUESTIONS };
      const request = {
        requestId,
        tool: 'AskUserQuestion',
        input,
        personOnly: 'it needs your own answer',
        questions: FAKE_QUESTIONS,
      };
      const decision = this.opts.onPermission({ ...request, agentId: this.opts.agentId });
      this.emit({ kind: 'permission_request', ...request });
      this.setStatus('waiting_permission');
      const d = await decision;
      this.emit({
        kind: 'assistant_text',
        text:
          d.behavior === 'allow'
            ? `Told: ${JSON.stringify((d.updatedInput as { answers?: unknown }).answers)}`
            : 'Not answered.',
      });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.connector)) {
      const requestId = randomUUID();
      const request = {
        requestId,
        tool: 'mcp__claude_ai_Linear__delete_comment',
        input: { id: 'c1' },
        personOnly: 'Linear and Harvest actions outside the short list ask you',
      };
      const decision = this.opts.onPermission({ ...request, agentId: this.opts.agentId });
      this.emit({ kind: 'permission_request', ...request });
      this.setStatus('waiting_permission');
      await decision;
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.leavePlan)) {
      this.emit({ kind: 'mode', mode: 'default' });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.cancelledPrompt)) {
      const requestId = randomUUID();
      const request = { requestId, tool: 'Bash', input: { command: 'sleep 1' } };
      void this.opts.onPermission({ ...request, agentId: this.opts.agentId });
      this.emit({ kind: 'permission_request', ...request });
      await this.tick();
      this.emit({ kind: 'permission_cancelled', requestId });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.backgroundEndsFirst)) {
      this.emit({ kind: 'background', tasks: [FAKE_REVIEWER] });
      this.emit({
        kind: 'background_done',
        taskId: FAKE_REVIEWER.id,
        status: 'completed',
        summary: 'Quick review done',
      });
      this.emit({ kind: 'background', tasks: [] });
      this.emit({ kind: 'assistant_text', text: 'The quick review is done.' });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.serverListening)) {
      this.background = [FAKE_SERVER];
      this.servers.set(FAKE_SERVER.id, 0);
      this.emit({ kind: 'background', tasks: [...this.background] });
      this.emit({ kind: 'assistant_text', text: 'The dev server is up.' });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.serverAndReviewer) || text.startsWith(FAKE_PROMPTS.server)) {
      this.background = text.startsWith(FAKE_PROMPTS.serverAndReviewer)
        ? [FAKE_SERVER, FAKE_REVIEWER]
        : [FAKE_SERVER];
      this.emit({ kind: 'background', tasks: [...this.background] });
      this.emit({ kind: 'assistant_text', text: 'The dev server is up.' });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.backgroundThenError)) {
      this.background = [FAKE_REVIEWER];
      this.emit({ kind: 'background', tasks: [...this.background] });
      this.emit({ kind: 'turn_end', result: 'error', text: 'API Error: overloaded' });
      return this.setStatus('idle');
    }
    if (text.startsWith(FAKE_PROMPTS.background)) {
      this.background = [FAKE_REVIEWER];
      this.emit({ kind: 'background', tasks: [...this.background] });
      this.emit({ kind: 'assistant_text', text: "I'll open the PR once the reviewer reports back." });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.tokens)) {
      this.emit({
        kind: 'tokens',
        models: [
          { model: 'opus', input: 10, cacheRead: 5000, cacheWrite: 300, output: 40 },
          { model: 'haiku', input: 2, cacheRead: 0, cacheWrite: 50, output: 3 },
        ],
        compactions: 1,
      });
      return this.endTurn('success');
    }
    if (text.startsWith(FAKE_PROMPTS.fallback)) {
      this.emit({
        kind: 'notice',
        text: 'Claude Code is running in the "default" mode, not the "auto" mode.',
      });
      return this.endTurn('success');
    }

    if (isToolPrompt(text)) {
      const toolUseId = `tool-${randomUUID()}`;
      const input = { command: 'echo estate-contract' };
      this.emit({ kind: 'tool_start', toolUseId, tool: 'Bash', input });
      const requestId = randomUUID();
      const reason = 'Creates a folder outside the task';
      const decision = this.opts.onPermission({
        requestId,
        agentId: this.opts.agentId,
        tool: 'Bash',
        input,
        reason,
      });
      this.emit({ kind: 'permission_request', requestId, tool: 'Bash', input, reason });
      this.setStatus('waiting_permission');
      const d = await decision;
      if (d.behavior === 'allow') {
        this.setStatus('running_command');
        await this.tick();
        this.emit({ kind: 'tool_end', toolUseId, ok: true, summary: 'estate-contract' });
        this.setStatus('thinking');
        this.emit({ kind: 'assistant_text', text: 'It printed estate-contract.' });
      } else {
        this.emit({ kind: 'tool_end', toolUseId, ok: false, summary: d.message });
        this.setStatus('thinking');
        this.emit({ kind: 'assistant_text', text: 'Permission was denied, so I did not run it.' });
      }
      return this.endTurn('success');
    }

    if (text.startsWith(PROMPTS.long)) {
      for (let i = 1; ; i++) {
        if (turn.interrupted || this.ended) return this.endTurn('interrupted');
        if (turn.released) return this.endTurn('success');
        this.emit({ kind: 'assistant_text', text: `${i}\n`, partial: true });
        await this.tick();
      }
    }

    for (const chunk of ['po', 'ng']) {
      this.emit({ kind: 'assistant_text', text: chunk, partial: true });
      await this.tick();
    }
    this.emit({ kind: 'assistant_text', text: text.startsWith(PROMPTS.hello) ? 'pong' : `echo: ${text}` });
    await this.endTurn('success');
  }

  /** Calls one of its app tools, as Claude does: its card, the call, its result. */
  private async callTool(name: string, args: Record<string, unknown>): Promise<void> {
    const toolUseId = `tool-${randomUUID()}`;
    this.emit({ kind: 'tool_start', toolUseId, tool: `mcp__estate__${name}`, input: args });
    const call = toolCall(toolUseId);
    const tool = this.opts.appTools?.find((t) => t.name === name);
    const out = tool
      ? await tool.run(args, call).then(
          (summary) => ({ ok: true, summary }),
          (err: Error) => ({ ok: false, summary: err.message }),
        )
      : { ok: false, summary: `No tool ${name}` };
    this.emit({ kind: 'tool_end', toolUseId, ...out, about: call.ids });
  }

  private async play(script: FakeScript): Promise<void> {
    for (const t of script.tools ?? []) {
      if (!t.result) {
        await this.callTool(t.name, t.args ?? {});
        continue;
      }
      const toolUseId = `tool-${randomUUID()}`;
      if (!t.bySubagent) this.emit({ kind: 'tool_start', toolUseId, tool: t.name, input: t.args ?? {} });
      const headsUp = t.result.ok ? this.headsUps.after(t.name, t.args ?? {}, t.response) : undefined;
      if (headsUp) this.emit(headsUp);
      if (!t.bySubagent) this.emit({ kind: 'tool_end', toolUseId, ...t.result });
    }
    if (script.say) this.emit({ kind: 'assistant_text', text: script.say });
  }

  /**
   * Ends the turn, unless (as Claude's Stop hook) onStop sends it back: then
   * it plays `sentBack`, if given, and would end again.
   */
  private async endTurn(result: 'success' | 'interrupted', sentBack?: FakeScript, times = 0): Promise<void> {
    const reason =
      result === 'success' && !this.stopping && !this.ended && times < MAX_SENT_BACK
        ? this.opts.onStop?.(this.lastText)
        : undefined;
    if (reason) {
      this.sentBack.push(reason);
      if (sentBack) await this.play(sentBack);
      return this.endTurn(result, undefined, times + 1);
    }
    this.emit({
      kind: 'turn_end',
      result,
      ...(result === 'success' && this.background.length ? { background: [...this.background] } : {}),
    });
    this.setStatus('idle');
  }

  /**
   * The background reviewer ends. With `wake`, the session starts a turn of its
   * own about it, as Claude does; without, it stays quiet.
   */
  finishBackground(opts: { wake: boolean; reply?: string; taskId?: string }): void {
    const task =
      this.background.find((t) => t.id === (opts.taskId ?? FAKE_REVIEWER.id)) ?? this.background[0];
    if (!task) return;
    this.background = this.background.filter((t) => t !== task);
    this.emit({
      kind: 'background_done',
      taskId: task.id,
      status: 'completed',
      summary: 'No problems found',
    });
    this.emit({ kind: 'background', tasks: [...this.background] });
    if (opts.wake) this.pickUp(opts.reply ?? 'The reviewer found nothing. PR #12 is open.');
  }

  /** A turn of its own about background work that ended, as Claude starts. */
  private pickUp(reply: string): void {
    this.queue(null, async () => {
      this.setStatus('thinking');
      await this.tick();
      this.emit({ kind: 'assistant_text', text: reply });
      await this.endTurn('success');
    });
  }

  serving(): Promise<Map<string, number>> {
    if (this.servingFails) return Promise.reject(new Error('The process scan failed'));
    return Promise.resolve(new Map(this.servers));
  }

  /** Its background work now, mid-turn. */
  runInBackground(tasks: BackgroundTask[]): void {
    this.background = [...tasks];
    this.emit({ kind: 'background', tasks });
  }

  /** The commands holding its turn, as the Claude engine says them. */
  holding(commands: BackgroundTask[]): void {
    this.emit({ kind: 'holding', commands });
  }

  /** Background tasks it was asked to stop. */
  readonly stoppedBackground: string[] = [];
  /** Starts a turn about background work it was asked to stop, as Claude can. */
  wakeOnStop = false;

  async stopBackground(): Promise<void> {
    for (const t of this.background) {
      this.stoppedBackground.push(t.id);
      this.emit({ kind: 'background_done', taskId: t.id, status: 'stopped', summary: 'Stopped' });
    }
    if (this.background.length) {
      this.background = [];
      this.emit({ kind: 'background', tasks: [] });
      if (this.wakeOnStop) this.pickUp('The reviewer was stopped.');
    }
  }

  /** Interrupts the turn that's running, or the next to run if it hasn't started yet. */
  async interrupt(): Promise<void> {
    const [turn] = this.pending;
    if (turn) turn.interrupted = true;
  }

  /** The modes it was switched to, in order. */
  readonly modes: PermissionMode[] = [];

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.refuseModes.includes(mode)) throw new Error(`The engine refused the "${mode}" mode.`);
    this.modes.push(mode);
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.stopping = true;
    for (const turn of this.pending) turn.interrupted = true;
    await this.turn;
    this.setStatus('stopped');
    this.ended = true;
    this.events.close();
  }
}

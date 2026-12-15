// An agent session over ACP. Vendor-neutral; what differs between CLIs (mode
// names, extra fields, sign-in wording) comes in as an AcpFlavour.

import { randomUUID } from 'node:crypto';
import { AsyncQueue } from '../../util/async-queue';
import {
  DEFAULT_PERMISSION_MODE,
  type AgentEvent,
  type AgentSession,
  type EngineUsage,
  type PermissionDecision,
  type PermissionMode,
  type StartOptions,
  type TokenCounts,
} from '../types';
import { AcpConnection, AcpError, methodNotFound, type AcpTransport } from './connection';
import { AcpEventMapper, statusForKind, toolName, type AcpToolCall } from './mapper';

export interface AcpFlavour {
  displayName: string;
  /** The CLI's session mode for each of the app's permission modes. A session only ever runs in the one it was set to. */
  modes: Record<PermissionMode, string>;
  /** Extra fields (`_meta`) for session/new and session/resume. */
  sessionMeta(opts: StartOptions): Record<string, unknown> | undefined;
  /** Checks a new or resumed session (say, that it's on a subscription). A string refuses it. */
  refuse?(result: Record<string, unknown>): string | undefined;
  /** The account's plan (or limits) from a new or resumed session's result, if it says. */
  usage?(result: Record<string, unknown>): EngineUsage | undefined;
  /** Whether a failed prompt's error says the account's usage limit stopped it (the turn ends 'limited'). */
  limited?(message: string): boolean;
  /** Shown when the CLI says it isn't signed in. */
  signInHint: string;
  /** The one mode its sessions run in, whatever the agent's mode: switching to another is refused. */
  onlyMode?: PermissionMode;
  /**
   * Answers the CLI's permission prompts itself: then none waits on the person.
   * A refusal's message shows in the chat.
   */
  answer?(ask: { tool: string; kind?: unknown; input: unknown }): PermissionDecision;
  /**
   * Checks the CLI's own files that decide what it does unasked, before every
   * message and every answer. A string says what was changed: the session stops.
   */
  tampered?(): Promise<string | undefined>;
  handshakeTimeoutMs: number;
}

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
/** How long stop() lets an interrupted turn wind down. */
const STOP_GRACE_MS = 3_000;

const STOP_TEXT: Record<string, string> = {
  max_tokens: 'It hit its output limit.',
  max_turn_requests: 'It hit its limit of steps for one turn.',
  refusal: 'It declined to continue.',
};

interface ConfigOption {
  id?: unknown;
  currentValue?: unknown;
  options?: Array<{ value?: unknown; name?: unknown }>;
}

/** A select option's choices: a flat list, or groups of them (ACP allows both). */
function choices(option: ConfigOption | undefined): Array<{ value?: unknown; name?: unknown }> {
  const list = Array.isArray(option?.options) ? option.options : [];
  return list.flatMap((o) =>
    Array.isArray((o as { options?: unknown }).options)
      ? ((o as { options: Array<{ value?: unknown; name?: unknown }> }).options ?? [])
      : [o],
  );
}

function configOption(result: unknown, id: string): ConfigOption | undefined {
  const list = (result as { configOptions?: unknown } | undefined)?.configOptions;
  return Array.isArray(list) ? (list as ConfigOption[]).find((o) => o?.id === id) : undefined;
}

export class AcpSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  readonly sessionId: Promise<string>;

  private readonly conn: AcpConnection;
  private readonly mapper = new AcpEventMapper();
  private id = '';
  private resolveId!: (id: string) => void;
  private rejectId!: (err: Error) => void;
  /** session/prompt calls not yet answered. A message sent mid-turn joins the turn under way. */
  private prompts = 0;
  /** Messages still being checked (send) before they go. */
  private sending = 0;
  private stopping = false;
  private turnError: string | undefined;
  /** Permission prompts waiting on the person: cancelling a turn answers them. */
  private waiting = new Set<() => void>();
  /**
   * The CLI modes it may be in: the one the app asked for, and while a switch
   * is under way the one it's leaving. Any other mode stops the session.
   */
  private expectedModes = new Set<string>();
  /** The person approved leaving plan mode: the next mode the CLI reports is theirs to choose. */
  private modeChangeApproved = false;
  /** Set once the app has chosen the mode: before that, the CLI's own default may show. */
  private ready = false;
  /** Waiting for the turn under way to end. */
  private idleWaiters: Array<() => void> = [];
  private announced = false;
  /** Numbers each session/prompt; an interrupt cancels every prompt up to the latest. */
  private promptSeq = 0;
  private cancelledThrough = 0;
  /** Why it was stopped for safety, if it was: its status stays "error". */
  private fatal: string | undefined;
  /** The model the session runs, as the CLI names it. */
  private model = '';
  /** What the turn's prompts used, as each prompt's answer reports it. */
  private turnTokens: TokenCounts | undefined;

  private constructor(
    transport: AcpTransport,
    private readonly opts: StartOptions,
    private readonly flavour: AcpFlavour,
  ) {
    this.sessionId = new Promise<string>((resolve, reject) => {
      this.resolveId = resolve;
      this.rejectId = reject;
    });
    this.sessionId.catch(() => undefined);
    this.conn = new AcpConnection(transport, {
      request: (method, params) => this.onRequest(method, params),
      notify: (method, params) => this.onNotify(method, params),
    });
    void this.conn.closed.then((detail) => this.onClosed(detail));
  }

  /** Starts the CLI's session: hands back a session ready for messages, or throws why it can't. */
  static async open(transport: AcpTransport, opts: StartOptions, flavour: AcpFlavour): Promise<AcpSession> {
    const session = new AcpSession(transport, opts, flavour);
    try {
      await session.handshake();
      return session;
    } catch (err) {
      session.stopping = true;
      await session.conn.close().catch(() => undefined);
      throw err;
    }
  }

  private emit(events: AgentEvent[]): void {
    for (const ev of events) this.events.push(ev);
  }

  private async handshake(): Promise<void> {
    const { flavour, opts } = this;
    const t = flavour.handshakeTimeoutMs;
    // The mapper already starts at 'starting', so say it outright: the handshake can take a while.
    this.events.push({ kind: 'status', status: 'starting' });
    const init = await this.conn.call<{ protocolVersion?: unknown; agentCapabilities?: unknown }>(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        // The app neither serves files nor runs terminals for the agent: the CLI does its own.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'two-maggots-estate', title: 'Two Maggots Estate' },
      },
      t,
    );
    if (init?.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        `${flavour.displayName} speaks a different version of the agent protocol. Update the app.`,
      );
    }
    const base = { cwd: opts.cwd, mcpServers: [], _meta: flavour.sessionMeta(opts) };

    let result: Record<string, unknown> | undefined;
    let fresh = base;
    if (opts.resumeSessionId) {
      try {
        result = await this.conn.call('session/resume', { ...base, sessionId: opts.resumeSessionId }, t);
        this.id = opts.resumeSessionId;
      } catch (err) {
        this.rethrowAuth(err);
        this.emit([
          {
            kind: 'error',
            message: `Couldn't pick up the earlier ${flavour.displayName} conversation (${(err as Error).message}), so this is a fresh one.`,
          },
        ]);
        // A fresh session needs the recap a resumed one didn't.
        if (opts.recapIfFresh) {
          const append = `${opts.systemPromptAppend ?? ''}${opts.recapIfFresh}`;
          fresh = { ...base, _meta: flavour.sessionMeta({ ...opts, systemPromptAppend: append }) };
        }
      }
    }
    if (!result) {
      try {
        result = await this.conn.call<Record<string, unknown>>('session/new', fresh, t);
      } catch (err) {
        this.rethrowAuth(err);
        throw err;
      }
      const id = result?.sessionId;
      if (typeof id !== 'string' || !id) throw new Error(`${flavour.displayName} didn't give a session id.`);
      this.id = id;
    }
    const refused = flavour.refuse?.(result ?? {});
    if (refused) throw new Error(refused);
    const usage = flavour.usage?.(result ?? {});
    if (usage) this.emit([{ kind: 'usage', usage }]);

    // Always set the mode: the CLI's own default could approve tools by itself.
    const want = flavour.onlyMode ?? opts.permissionMode ?? DEFAULT_PERMISSION_MODE;
    const modeOption = configOption(result, 'mode');
    if (modeOption && !choices(modeOption).some((o) => o?.value === flavour.modes[want])) {
      throw new Error(
        `${flavour.displayName} doesn't offer the "${flavour.modes[want]}" mode this agent is set to. Update ${flavour.displayName}, or pick another mode.`,
      );
    }
    await this.applyMode(want);
    const model = configOption(result, 'model')?.currentValue;
    if (typeof model === 'string') this.model = model;
    if (opts.model) await this.applyModel(opts.model, configOption(result, 'model'));

    this.ready = true;
    this.resolveId(this.id);
    this.emit(this.mapper.setStatus('idle'));
  }

  private rethrowAuth(err: unknown): void {
    if (err instanceof AcpError && err.code === AUTH_REQUIRED && /auth/i.test(err.message)) {
      throw new Error(`${this.flavour.displayName} isn't signed in. ${this.flavour.signInHint}`);
    }
  }

  private async applyMode(mode: PermissionMode): Promise<void> {
    const want = this.flavour.modes[mode];
    // The app sets the mode itself: an approved plan's pending change no longer applies.
    this.modeChangeApproved = false;
    const before = [...this.expectedModes];
    // Expected from now: the CLI may report the switch before its answer arrives.
    this.expectedModes.add(want);
    let now: unknown;
    try {
      const res = await this.conn.call(
        'session/set_config_option',
        { sessionId: this.id, configId: 'mode', value: want },
        this.flavour.handshakeTimeoutMs,
      );
      now = configOption(res, 'mode')?.currentValue;
    } catch (err) {
      this.expectedModes = new Set(before);
      throw err;
    }
    if (now !== want) {
      this.expectedModes = new Set(before);
      throw new Error(
        `${this.flavour.displayName} didn't switch to the "${want}" mode, so it can't run safely here.`,
      );
    }
    this.expectedModes = new Set([want]);
  }

  private async applyModel(model: string, option: ConfigOption | undefined): Promise<void> {
    const models = choices(option);
    const wanted = model.trim().toLowerCase();
    const match = models.find(
      (c) =>
        (typeof c.value === 'string' && c.value.toLowerCase() === wanted) ||
        (typeof c.name === 'string' && c.name.toLowerCase() === wanted),
    );
    if (!match || typeof match.value !== 'string') {
      const names = models.map((c) => c.value).filter((v): v is string => typeof v === 'string');
      throw new Error(
        `${this.flavour.displayName} has no model "${model}".${names.length ? ` Models: ${names.join(', ')}.` : ''}`,
      );
    }
    await this.conn.call(
      'session/set_config_option',
      { sessionId: this.id, configId: 'model', value: match.value },
      this.flavour.handshakeTimeoutMs,
    );
    this.model = match.value;
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') return this.askPermission(params);
    throw methodNotFound(method);
  }

  private onNotify(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const p = params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
    if (!p?.update || (this.id && p.sessionId !== this.id)) return;
    this.guardMode(p.update);
    if (this.fatal) return;
    // Changed settings could stop it asking, and so the check on each answer: each tool it starts is checked too.
    if (p.update.sessionUpdate === 'tool_call') void this.tampered();
    // Updates outside a turn (say, a resumed session replaying itself) aren't news.
    if (this.prompts === 0) return;
    this.emit(this.mapper.map(p.update));
  }

  /**
   * If the CLI ever switches itself to a mode the app didn't ask for, stop: it
   * may approve more by itself (say, from plan or asking into auto).
   */
  private guardMode(update: Record<string, unknown>): void {
    let mode: unknown;
    if (update.sessionUpdate === 'current_mode_update') mode = update.currentModeId ?? update.modeId;
    else if (update.sessionUpdate === 'config_option_update')
      mode = configOption(update, 'mode')?.currentValue;
    if (this.fatal || !this.ready || typeof mode !== 'string' || this.expectedModes.has(mode)) return;
    const appMode = (Object.keys(this.flavour.modes) as PermissionMode[]).find(
      (m) => this.flavour.modes[m] === mode,
    );
    if (this.modeChangeApproved && appMode) {
      this.modeChangeApproved = false;
      this.expectedModes = new Set([mode]);
      // Saved as the agent's mode, so the menu and the next session agree.
      this.emit([{ kind: 'mode', mode: appMode }]);
      return;
    }
    const asked = [...this.expectedModes].join('" or "');
    this.safetyStop(
      `${this.flavour.displayName} switched itself to the "${mode}" mode instead of the "${asked}" mode it was set to, so it might act without the checks you chose. The session was stopped.`,
      'it switched itself to another permission mode than the one it was set to.',
    );
  }

  /** Whether the CLI's own settings were changed (flavour.tampered): if so, the session stops. */
  private async tampered(): Promise<boolean> {
    if (!this.flavour.tampered) return false;
    let what: string | undefined;
    try {
      what = await this.flavour.tampered();
    } catch (err) {
      what = `the app couldn’t check them: ${(err as Error).message}`;
    }
    if (!what || this.fatal) return !!what;
    this.safetyStop(
      `${this.flavour.displayName}’s own settings were changed (${what}), perhaps by an agent’s command, so it might act without asking. The session was stopped; the next message starts it again, with them put back.`,
      'its own settings were changed.',
    );
    return true;
  }

  /** No winding down: it may act without asking meanwhile. */
  private safetyStop(message: string, why: string): void {
    this.fatal = why;
    this.emit([{ kind: 'error', message }, ...this.mapper.setStatus('error')]);
    this.stopping = true;
    void this.conn.kill();
  }

  private async askPermission(params: unknown): Promise<unknown> {
    const p = (params ?? {}) as {
      toolCall?: AcpToolCall;
      options?: Array<{ optionId?: unknown; kind?: unknown }>;
    };
    const call = p.toolCall ?? {};
    const options = Array.isArray(p.options) ? p.options : [];
    const optionOf = (...kinds: string[]) =>
      kinds.map((k) => options.find((o) => o.kind === k)).find((o) => typeof o?.optionId === 'string')
        ?.optionId;
    const cancelled = { outcome: { outcome: 'cancelled' } };
    // Outside a turn there's no one to answer it, and nothing to hold a slot for.
    if (this.prompts === 0 || this.stopping || this.conn.isClosed) return cancelled;

    // Make sure the chat has a card for the tool it's asking about.
    if (typeof call.toolCallId === 'string')
      this.emit(this.mapper.map({ ...call, sessionUpdate: 'tool_call' }));
    // The check takes a moment: the turn (or the session) may be over by its end.
    if ((await this.tampered()) || this.prompts === 0 || this.stopping || this.conn.isClosed)
      return cancelled;
    const answer = this.flavour.answer?.({
      tool: toolName(call),
      kind: call.kind,
      input: call.rawInput ?? {},
    });
    if (answer) {
      if (answer.behavior === 'deny') this.emit([{ kind: 'notice', text: answer.message }]);
      const optionId = answer.behavior === 'allow' ? optionOf('allow_once') : optionOf('reject_once');
      return typeof optionId === 'string' ? { outcome: { outcome: 'selected', optionId } } : cancelled;
    }
    const request = {
      requestId: randomUUID(),
      tool: toolName(call),
      input: call.rawInput ?? {},
      ...(typeof call.title === 'string' && call.title ? { title: call.title } : {}),
      // ACP's kind for a mode switch: in practice leaving plan mode, which is how an agent asks to go ahead with its plan.
      ...(call.kind === 'switch_mode' ? { plan: true } : {}),
    };
    const decision = this.opts.onPermission({ ...request, agentId: this.opts.agentId });
    this.emit([{ kind: 'permission_request', ...request }, ...this.mapper.setStatus('waiting_permission')]);

    let cancel!: () => void;
    const cancelledP = new Promise<'cancelled'>((resolve) => (cancel = () => resolve('cancelled')));
    this.waiting.add(cancel);
    let result: PermissionDecision | 'cancelled';
    try {
      result = await Promise.race([decision, cancelledP]);
    } catch (err) {
      result = { behavior: 'deny', message: `Permission check failed: ${(err as Error).message}` };
    } finally {
      this.waiting.delete(cancel);
    }
    // Answered after the turn (or the session) ended: nothing is waiting on it any more.
    if (result === 'cancelled' || this.prompts === 0 || this.conn.isClosed || this.stopping) {
      this.emit([{ kind: 'permission_cancelled', requestId: request.requestId }]);
      return cancelled;
    }
    this.emit(this.mapper.setStatus(result.behavior === 'allow' ? statusForKind(call.kind) : 'thinking'));
    // Only ever a one-time answer: "always" choices would change the person's own settings.
    const optionId = result.behavior === 'allow' ? optionOf('allow_once') : optionOf('reject_once');
    if (request.plan && result.behavior === 'allow' && typeof optionId === 'string')
      this.modeChangeApproved = true;
    if (typeof optionId !== 'string') {
      if (result.behavior === 'allow') {
        this.emit([
          {
            kind: 'error',
            message: `${this.flavour.displayName} offered no one-time "allow", so the action was skipped.`,
          },
        ]);
      }
      return cancelled;
    }
    return { outcome: { outcome: 'selected', optionId } };
  }

  async send(text: string): Promise<void> {
    if (this.conn.isClosed || this.stopping) throw new Error('This session has ended');
    // Numbered on arrival: an interrupt during the check below covers it too.
    const seq = ++this.promptSeq;
    this.sending++;
    let tampered: boolean;
    try {
      tampered = await this.tampered();
    } finally {
      this.sending--;
    }
    if (tampered) throw new Error(`Stopped: ${this.fatal}`);
    if (this.conn.isClosed || this.stopping) throw new Error('This session has ended');
    if (!this.announced) {
      // Reported with the first message, as it's then that the conversation exists to come back to.
      this.announced = true;
      this.emit([{ kind: 'session', sessionId: this.id }]);
    }
    if (this.prompts === 0) {
      this.turnError = undefined;
      this.emit(this.mapper.beginTurn());
    }
    this.prompts++;
    if (seq <= this.cancelledThrough) {
      // Interrupted before it went: its turn ends as interrupted, unsent.
      queueMicrotask(() => this.promptDone(seq, 'cancelled'));
      return;
    }
    this.conn
      .call<{ stopReason?: unknown; usage?: unknown }>('session/prompt', {
        sessionId: this.id,
        prompt: [{ type: 'text', text }],
      })
      .then(
        (res) => {
          this.addTokens(res?.usage);
          this.promptDone(seq, typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn');
        },
        (err: Error) => this.promptDone(seq, undefined, err),
      );
  }

  /**
   * A prompt's token use, from its answer (ACP's `usage`, still marked unstable,
   * so read with care). Like Claude's, input doesn't count cache reads and writes.
   * agy reports a turn taken over mid-turn in the last prompt's answer only, so
   * adding the answers up counts it once (and would still be right for a CLI
   * that reports each prompt).
   */
  private addTokens(usage: unknown): void {
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const t = this.turnTokens ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    this.turnTokens = {
      input: t.input + n(u.inputTokens),
      cacheRead: t.cacheRead + n(u.cachedReadTokens),
      cacheWrite: t.cacheWrite + n(u.cachedWriteTokens),
      output: t.output + n(u.outputTokens),
    };
  }

  /** `seq` is the prompt that came back last: it decides how the turn ended. */
  private promptDone(seq: number, stopReason: string | undefined, err?: Error): void {
    this.prompts--;
    // A prompt the person cancelled failing on the way out isn't the turn's error.
    if (err && !this.conn.isClosed && seq > this.cancelledThrough) this.turnError = err.message;
    if (this.prompts > 0) return; // A later message is carrying the turn on.
    if (this.conn.isClosed) return; // onClosed reports it.
    // The turn is over: a permission prompt still open can't be acted on.
    for (const cancel of [...this.waiting]) cancel();
    const { events, text } = this.mapper.endTurn();
    const out: AgentEvent[] = [...this.mapper.closeOpenTools(), ...events];
    if (this.turnTokens) {
      // ACP doesn't say when the CLI compacts.
      out.push({ kind: 'tokens', models: [{ model: this.model, ...this.turnTokens }], compactions: 0 });
      this.turnTokens = undefined;
    }
    // Interrupted only if this prompt was among those cancelled: a message sent
    // after the interrupt runs as a turn of its own.
    if (this.fatal) {
      // Stopped for safety: whoever waits on this turn (a delegation) should hear it failed.
      out.push({
        kind: 'turn_end',
        result: 'error',
        text: `Stopped: ${this.fatal}`,
      });
    } else if (stopReason === 'cancelled' || seq <= this.cancelledThrough) {
      out.push({ kind: 'turn_end', result: 'interrupted' });
    } else if (this.turnError) {
      const result = this.flavour.limited?.(this.turnError) ? 'limited' : 'error';
      out.push({ kind: 'turn_end', result, text: this.turnError });
    } else if (stopReason === 'end_turn') {
      out.push({ kind: 'turn_end', result: 'success', text });
    } else {
      out.push({
        kind: 'turn_end',
        result: 'error',
        text: STOP_TEXT[stopReason ?? ''] ?? `It stopped (${stopReason}).`,
      });
    }
    this.turnError = undefined;
    this.emit([...out, ...this.mapper.setStatus(this.fatal ? 'error' : 'idle')]);
    for (const wake of this.idleWaiters.splice(0)) wake();
  }

  async interrupt(): Promise<void> {
    if ((this.prompts === 0 && this.sending === 0) || this.conn.isClosed) return;
    this.cancelledThrough = this.promptSeq;
    if (this.prompts > 0) this.conn.notify('session/cancel', { sessionId: this.id });
    // ACP: after cancelling, open permission prompts are answered "cancelled".
    for (const cancel of [...this.waiting]) cancel();
  }

  /** Mode switches run one at a time, so each knows the modes it may pass through. */
  private modeSwitch: Promise<unknown> = Promise.resolve();

  setPermissionMode(mode: PermissionMode): Promise<void> {
    const only = this.flavour.onlyMode;
    if (only && mode !== only) {
      return Promise.reject(new Error(`${this.flavour.displayName} agents run in one mode only.`));
    }
    const next = this.modeSwitch.then(() => (this.conn.isClosed ? undefined : this.applyMode(mode)));
    this.modeSwitch = next.catch(() => undefined);
    return next;
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      await this.conn.closed;
      return;
    }
    this.stopping = true;
    if (this.prompts > 0) {
      // Let the turn end as interrupted, briefly, before the process goes.
      const ended = new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      await this.interrupt().catch(() => undefined);
      await Promise.race([ended, new Promise((r) => setTimeout(r, STOP_GRACE_MS).unref?.())]);
    }
    await this.conn.close();
    await this.conn.closed;
  }

  private onClosed(detail: string | undefined): void {
    for (const cancel of [...this.waiting]) cancel();
    for (const wake of this.idleWaiters.splice(0)) wake();
    this.rejectId(new Error(`${this.flavour.displayName} ended before it reported a session id`));
    // Tool calls cut off with the process.
    this.emit(this.mapper.closeOpenTools());
    if (!this.stopping) {
      this.emit([
        {
          kind: 'error',
          message: `${this.flavour.displayName} stopped unexpectedly${detail ? `: ${detail}` : '.'}`,
        },
        ...this.mapper.setStatus('error'),
      ]);
    }
    if (this.fatal) this.emit(this.mapper.setStatus('error'));
    else if (this.mapper.status !== 'error') this.emit(this.mapper.setStatus('stopped'));
    this.events.close();
  }
}

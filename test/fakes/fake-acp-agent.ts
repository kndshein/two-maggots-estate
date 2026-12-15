// A stand-in for an ACP agent such as `agy acp`, in memory: answers the
// handshake and runs the scripted prompts, shaped like what Antigravity sent
// in the phase-6 spike (tool calls with `name`, one-time allow/deny options,
// a plan "tier" in session/new's _meta, a mid-turn prompt taking the turn over).

import { randomUUID } from 'node:crypto';
import type { AcpTransport } from '../../src/core/engines/acp/connection';
import { isToolPrompt, PROMPTS } from './scripts';

export interface FakeAcpOptions {
  /** session/new and session/resume answer "Authentication required". */
  signedOut?: boolean;
  /** Leave the plan out of session/new's _meta, as an API-key login would. */
  noTier?: boolean;
  /** The mode a new session starts in (the person's own setting). */
  initialMode?: string;
  /** Ignore attempts to change the mode. */
  stuckMode?: boolean;
  /** The ACP kind of the tool call a tool prompt makes. Default: execute. 'switch_mode' asks to leave plan mode. */
  toolKind?: string;
  /** A tool prompt writes the file it names, with agy's `write_file`, instead of running it. */
  toolWrites?: boolean;
  /** Tools run without asking, as a CLI whose own settings approve everything would. */
  toolsUnasked?: boolean;
  /** Offer the modes in a group, as ACP allows. */
  groupedModes?: boolean;
  /** The modes its `mode` option offers. Default: agy's (default, accept-edits, auto, plan). */
  modes?: string[];
  /** Offer only an "always allow" option for permission prompts. */
  onlyAllowAlways?: boolean;
  /** End the prompt with an error while its permission prompt is still open (as a timeout would). */
  failDuringPermission?: boolean;
  /** Fail every prompt with this error message (as agy does at the account's quota). */
  promptError?: string;
  /** Answers to permission prompts, in order. */
  answers?: unknown[];
  tickMs?: number;
}

export interface FakeAcp {
  (cwd: string): AcpTransport;
  /** Every message the client sent, in order, across all connections. */
  received: Array<{ method?: string; params?: Record<string, unknown> }>;
  /** Session ids it knows, so resume works across connections. */
  sessions: Set<string>;
  /** The latest connection: lets a test push updates or crash it. */
  last?: FakeAcpConnection;
  options: FakeAcpOptions;
}

/**
 * What a turn used, in its last prompt's answer, as agy reports it: input
 * doesn't include cache reads, and a prompt taken over mid-turn reports nothing
 * (the later one reports the whole turn).
 */
export const FAKE_PROMPT_USAGE = {
  inputTokens: 100,
  outputTokens: 7,
  cachedReadTokens: 900,
  cachedWriteTokens: 20,
  thoughtTokens: 5,
  totalTokens: 1027,
};

const MODELS = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
];

export function fakeAcpAgent(options: FakeAcpOptions = {}): FakeAcp {
  const fn = ((cwd: string) => {
    const conn = new FakeAcpConnection(fn, cwd);
    fn.last = conn;
    return conn.transport;
  }) as FakeAcp;
  fn.received = [];
  fn.sessions = new Set();
  fn.options = options;
  return fn;
}

export class FakeAcpConnection {
  readonly transport: AcpTransport;
  private lineCb: (line: string) => void = () => undefined;
  private closeCb: (detail?: string) => void = () => undefined;
  private closed = false;
  private mode: string;
  private model = 'gemini-4-neon';
  private sessionId = '';
  /** The prompt now running, if any. */
  private running: { id: number | string; cancelled: boolean; superseded: boolean } | null = null;
  private nextRequest = 1;
  private answers = new Map<number | string, (result: unknown) => void>();

  constructor(
    private readonly agent: FakeAcp,
    readonly cwd: string,
  ) {
    this.mode = agent.options.initialMode ?? 'default';
    this.transport = {
      send: (line) => void this.receive(JSON.parse(line) as Record<string, unknown>),
      onLine: (cb) => (this.lineCb = cb),
      onClose: (cb) => (this.closeCb = cb),
      close: async () => this.end(),
      kill: async () => this.end(),
    };
  }

  /** Simulates the CLI dying. */
  crash(detail = 'boom'): void {
    this.end(detail);
  }

  /** Sends a session update as the agent. */
  update(update: Record<string, unknown>): void {
    this.out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.sessionId, update } });
  }

  private end(detail?: string): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.closeCb(detail));
  }

  private out(msg: object): void {
    if (this.closed) return;
    const line = JSON.stringify(msg);
    queueMicrotask(() => this.lineCb(line));
  }

  private tick(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.agent.options.tickMs ?? 1));
  }

  private configOptions() {
    return [
      { id: 'model', type: 'select', currentValue: this.model, options: MODELS },
      {
        id: 'mode',
        type: 'select',
        currentValue: this.mode,
        options: ((list) =>
          this.agent.options.groupedModes ? [{ group: 'modes', name: 'Modes', options: list }] : list)(
          (this.agent.options.modes ?? ['default', 'accept-edits', 'auto', 'plan']).map((value) => ({
            value,
            name: value,
          })),
        ),
      },
    ];
  }

  private async receive(msg: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const method = msg.method as string | undefined;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    if (method) this.agent.received.push({ method, params });
    // A reply to one of our requests (a permission prompt).
    if (!method && msg.id !== undefined) {
      this.answers.get(msg.id as number)?.(msg.result);
      this.answers.delete(msg.id as number);
      return;
    }
    const reply = (result: unknown) => this.out({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) =>
      this.out({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const opts = this.agent.options;
    switch (method) {
      case 'initialize':
        return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
      case 'session/new':
      case 'session/resume': {
        if (opts.signedOut) return fail(-32000, 'Authentication required');
        if (method === 'session/resume') {
          const id = params.sessionId as string;
          if (!this.agent.sessions.has(id)) return fail(-32603, `conversation ${id} not found`);
          this.sessionId = id;
        } else {
          this.sessionId = randomUUID();
          this.agent.sessions.add(this.sessionId);
        }
        return reply({
          sessionId: this.sessionId,
          configOptions: this.configOptions(),
          ...(opts.noTier ? {} : { _meta: { antigravity: { tier: { name: 'Google AI Pro' } } } }),
        });
      }
      case 'session/set_config_option': {
        if (params.configId === 'mode' && !opts.stuckMode) this.mode = params.value as string;
        if (params.configId === 'model') this.model = params.value as string;
        return reply({ configOptions: this.configOptions() });
      }
      case 'session/cancel':
        if (this.running) this.running.cancelled = true;
        return;
      case 'session/prompt':
        return this.prompt(msg.id as number, params);
      default:
        if (msg.id !== undefined) fail(-32601, `${method} not found`);
    }
  }

  private async prompt(id: number, params: Record<string, unknown>): Promise<void> {
    const text = ((params.prompt as Array<{ text?: string }>)?.[0]?.text ?? '').trim();
    // Like agy: a prompt sent mid-turn takes the turn over; the earlier one ends straight away.
    if (this.running) {
      this.running.superseded = true;
      this.out({
        jsonrpc: '2.0',
        id: this.running.id,
        result: { stopReason: 'end_turn' },
      });
    }
    const run = { id, cancelled: false, superseded: false };
    this.running = run;
    const finish = (stopReason: string) => {
      if (run.superseded) return;
      this.running = null;
      this.out({ jsonrpc: '2.0', id, result: { stopReason, usage: FAKE_PROMPT_USAGE } });
    };
    const chunk = (t: string) =>
      this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });

    await this.tick();
    if (this.agent.options.promptError) {
      this.running = null;
      this.out({ jsonrpc: '2.0', id, error: { code: -32603, message: this.agent.options.promptError } });
      return;
    }
    if (isToolPrompt(text)) {
      const toolCallId = `call_${randomUUID()}`;
      const command = text.split(':').slice(1).join(':').trim();
      const call = {
        toolCallId,
        ...(this.agent.options.toolWrites
          ? { name: 'write_file', kind: 'edit', rawInput: { Path: command, Content: 'x' } }
          : {
              name: 'run_command',
              kind: this.agent.options.toolKind ?? 'execute',
              rawInput: { CommandLine: command },
            }),
        title: command,
      };
      this.update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
      if (this.agent.options.toolsUnasked) {
        await this.tick();
        if (this.closed) return;
        this.update({ sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: '' });
        chunk('Done.');
        return finish('end_turn');
      }
      const options = this.agent.options.onlyAllowAlways
        ? [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ]
        : [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ];
      const asked = this.request('session/request_permission', {
        sessionId: this.sessionId,
        toolCall: { ...call, status: 'pending' },
        options,
      });
      if (this.agent.options.failDuringPermission) {
        this.running = null;
        this.out({ jsonrpc: '2.0', id, error: { code: -32603, message: 'turn timed out' } });
        this.agent.options.answers?.push(await asked);
        return;
      }
      const answer = (await asked) as { outcome?: { outcome?: string; optionId?: string } } | undefined;
      const allowed = answer?.outcome?.outcome === 'selected' && answer.outcome.optionId !== 'deny';
      this.update({
        sessionUpdate: 'tool_call_update',
        ...call,
        status: allowed ? 'completed' : 'failed',
        rawOutput: allowed ? '' : 'user denied permission to run command',
      });
      if (run.cancelled) return finish('cancelled');
      chunk(allowed ? 'Done.' : 'Not allowed.');
      return finish('end_turn');
    }
    if (text.startsWith(PROMPTS.long)) {
      // Until cancelled, taken over or closed, so a test never waits out a count
      // of timer ticks (Windows rounds each up to about 15ms). A cancel is seen
      // on the tick after it, so a prompt sent straight after it still takes the
      // turn over.
      for (let n = 1; ; n++) {
        if (run.cancelled) return finish('cancelled');
        if (run.superseded || this.closed) return;
        chunk(`${n}\n`);
        await this.tick();
      }
    }
    if (text.startsWith(PROMPTS.hello)) {
      chunk('po');
      chunk('ng');
    } else {
      chunk(`echo: ${text}`);
    }
    if (run.cancelled) return finish('cancelled');
    finish('end_turn');
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = `${this.nextRequest++}`;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.out({ jsonrpc: '2.0', id, method, params });
    });
  }
}

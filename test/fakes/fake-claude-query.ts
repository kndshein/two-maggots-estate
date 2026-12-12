// A stand-in for the Agent SDK's query(): consumes streaming input and emits
// SDK-shaped messages, calling canUseTool like the real CLI. Lets the contract
// suite exercise the real Claude adapter (mapper, queue, permissions,
// interrupt) in CI without a login.

import { randomUUID } from 'node:crypto';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn, QueryLike } from '../../src/core/engines/claude/engine';
import { AsyncQueue } from '../../src/core/util/async-queue';
import { isToolPrompt, PROMPTS } from './scripts';

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

export interface FakeClaudeOptions {
  apiKeySource?: string;
  tickMs?: number;
  /** The mode init reports. Default: the one asked for (say, another when auto mode isn't available). */
  initMode?: string;
  /** Modes setPermissionMode refuses. */
  refuseModes?: string[];
  /** setMcpPermissionModeOverride fails, as an older CLI would. */
  noServerOverrides?: boolean;
  /** Mode it reports in a status message after a plan is approved (ExitPlanMode allowed). */
  afterPlan?: string;
  /** The mode setPermissionMode answers it's in. Default: the one asked for. */
  switchesTo?: string;
}

/** Every call records the options it was given, for assertions. */
export function fakeClaudeQuery(
  fake: FakeClaudeOptions = {},
): QueryFn & { calls: Options[]; queries: FakeQuery[] } {
  const calls: Options[] = [];
  const queries: FakeQuery[] = [];
  const fn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): QueryLike => {
    calls.push(params.options);
    const q = new FakeQuery(params.prompt, params.options, fake);
    queries.push(q);
    return q;
  };
  return Object.assign(fn, { calls, queries });
}

export class FakeQuery implements QueryLike {
  private out = new AsyncQueue<SDKMessage>();
  private sessionId: string;
  private initSent = false;
  private interrupted = false;

  constructor(
    prompt: AsyncIterable<SDKUserMessage>,
    private readonly options: Options,
    private readonly fake: FakeClaudeOptions,
  ) {
    this.sessionId = options.resume ?? randomUUID();
    void this.drive(prompt);
  }

  private async drive(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    try {
      for await (const user of prompt) {
        if (this.options.abortController?.signal.aborted) break;
        const content = user.message.content;
        await this.turn(typeof content === 'string' ? content : '');
      }
    } finally {
      this.out.close();
    }
  }

  private tick(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.fake.tickMs ?? 1));
  }

  private base() {
    return { uuid: randomUUID(), session_id: this.sessionId, parent_tool_use_id: null };
  }

  private delta(text: string): SDKMessage {
    return msg({
      type: 'stream_event',
      ...this.base(),
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    });
  }

  private assistant(content: unknown[]): SDKMessage {
    return msg({ type: 'assistant', ...this.base(), message: { role: 'assistant', content } });
  }

  private result(ok: boolean, text = ''): SDKMessage {
    return msg({
      type: 'result',
      ...this.base(),
      subtype: ok ? 'success' : 'error_during_execution',
      is_error: !ok,
      result: text,
      num_turns: 1,
    });
  }

  private async turn(text: string): Promise<void> {
    this.interrupted = false;
    if (!this.initSent) {
      this.initSent = true;
      this.out.push(
        msg({
          type: 'system',
          subtype: 'init',
          ...this.base(),
          apiKeySource: this.fake.apiKeySource ?? 'none',
          permissionMode: this.fake.initMode ?? this.options.permissionMode,
        }),
      );
    }

    if (isToolPrompt(text)) {
      const id = `toolu_${randomUUID()}`;
      const input = { command: 'echo estate-contract' };
      this.out.push(this.assistant([{ type: 'tool_use', id, name: 'Bash', input }]));
      const canUseTool = this.options.canUseTool;
      if (!canUseTool) throw new Error('fake query needs canUseTool');
      const decision = await canUseTool('Bash', input, {
        signal: this.options.abortController?.signal ?? new AbortController().signal,
        toolUseID: id,
      } as Parameters<typeof canUseTool>[2]);
      const allowed = decision?.behavior === 'allow';
      this.out.push(
        msg({
          type: 'user',
          ...this.base(),
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: id,
                content: allowed
                  ? 'estate-contract'
                  : ((decision as { message?: string } | null)?.message ?? 'denied'),
                is_error: !allowed,
              },
            ],
          },
        }),
      );
      const reply = allowed ? 'It printed estate-contract.' : 'Permission was denied.';
      this.out.push(this.assistant([{ type: 'text', text: reply }]));
      this.out.push(this.result(true, reply));
      return;
    }

    if (text.startsWith(PROMPTS.long)) {
      // Until interrupted, closed or aborted, so a test never waits out a count
      // of timer ticks (Windows rounds each up to about 15ms).
      for (let i = 1; ; i++) {
        if (this.out.isClosed || this.options.abortController?.signal.aborted) return;
        if (this.interrupted) {
          this.out.push(this.result(false));
          return;
        }
        this.out.push(this.delta(`${i}\n`));
        await this.tick();
      }
    }

    const reply = text.startsWith(PROMPTS.hello) ? 'pong' : `echo: ${text}`;
    this.out.push(this.delta(reply.slice(0, 2)));
    await this.tick();
    this.out.push(this.delta(reply.slice(2)));
    this.out.push(this.assistant([{ type: 'text', text: reply }]));
    this.out.push(this.result(true, reply));
  }

  /** Permission modes it was switched to, in order. */
  readonly modes: string[] = [];
  /** Model and flag-settings changes, in order. */
  readonly configured: Array<{ model?: string } | { effortLevel?: string | null }> = [];

  async setModel(model?: string): Promise<void> {
    this.configured.push({ model });
  }

  async applyFlagSettings(settings: { effortLevel?: string | null }): Promise<void> {
    this.configured.push(settings);
  }
  /** Per-server mode overrides it was given, in order. */
  readonly serverOverrides: Array<[string, string | null]> = [];

  async setMcpPermissionModeOverride(name: string, mode: 'default' | 'auto' | null): Promise<unknown> {
    if (this.fake.noServerOverrides) throw new Error('Unknown control request');
    this.serverOverrides.push([name, mode]);
    return {};
  }

  async setPermissionMode(mode: string): Promise<{ mode?: string }> {
    if (this.fake.refuseModes?.includes(mode)) throw new Error(`${mode} mode is unavailable`);
    this.modes.push(mode);
    return { mode: this.fake.switchesTo ?? mode };
  }

  /** Sends a message as the CLI would between turns (say, a status with a mode change). */
  push(m: Record<string, unknown>): void {
    this.out.push(msg({ ...this.base(), ...m }));
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  /** Background tasks it was asked to stop, in order. Each stops as the CLI reports it. */
  readonly stoppedTasks: string[] = [];

  async stopTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
    this.push({
      type: 'system',
      subtype: 'task_notification',
      task_id: taskId,
      status: 'stopped',
      summary: 'Stopped',
      output_file: '',
    });
    this.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  }

  close(): void {
    this.out.close();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.out[Symbol.asyncIterator]();
  }
}

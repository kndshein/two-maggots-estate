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
}

/** Every call records the options it was given, for assertions. */
export function fakeClaudeQuery(fake: FakeClaudeOptions = {}): QueryFn & { calls: Options[] } {
  const calls: Options[] = [];
  const fn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): QueryLike => {
    calls.push(params.options);
    return new FakeQuery(params.prompt, params.options, fake);
  };
  return Object.assign(fn, { calls });
}

class FakeQuery implements QueryLike {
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
      for (let i = 1; i <= 400; i++) {
        if (this.interrupted) {
          this.out.push(this.result(false));
          return;
        }
        this.out.push(this.delta(`${i}\n`));
        await this.tick();
      }
      this.out.push(this.result(true));
      return;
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

  async setPermissionMode(mode: string): Promise<void> {
    this.modes.push(mode);
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  close(): void {
    this.out.close();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.out[Symbol.asyncIterator]();
  }
}

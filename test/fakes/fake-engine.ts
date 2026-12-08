// FakeEngine (BUILD_SPEC 4.4): implements EngineInfo with a scripted event
// stream, so UI, office and lead tests never need a real CLI.

import { randomUUID } from 'node:crypto';
import { AsyncQueue } from '../../src/core/util/async-queue';
import type {
  AgentEvent,
  AgentSession,
  AgentStatus,
  EngineInfo,
  LoginStatus,
  PermissionMode,
  StartOptions,
} from '../../src/core/engines/types';
import { isToolPrompt, PROMPTS } from './scripts';

export interface FakeEngineOptions {
  login?: LoginStatus;
  /** Delay between scripted events, in ms. */
  tickMs?: number;
}

export class FakeEngine implements EngineInfo {
  readonly id = 'claude' as const;
  readonly displayName = 'Fake engine';
  readonly usageNote = 'Fake usage.';
  readonly capabilities = {
    structuredChat: true,
    permissionRequests: true,
    interrupt: true,
    resume: true,
    mcpTools: false,
  };
  readonly started: StartOptions[] = [];
  /** Every session it started, in order. */
  readonly sessions: FakeSession[] = [];

  constructor(private readonly opts: FakeEngineOptions = {}) {}

  async checkLogin(): Promise<LoginStatus> {
    return this.opts.login ?? { ok: true, detail: 'Fake subscription' };
  }

  terminalCommand(opts: { cwd: string; sessionId?: string }) {
    return { file: 'fake', args: opts.sessionId ? ['--resume', opts.sessionId] : [] };
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    this.started.push(opts);
    const session = new FakeSession(opts, this.opts.tickMs ?? 1);
    this.sessions.push(session);
    return session;
  }
}

export class FakeSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  readonly sessionId: Promise<string>;
  private id: string;
  private status: AgentStatus = 'starting';
  private announced = false;
  private turn: Promise<void> = Promise.resolve();
  private interrupted = false;
  private ended = false;

  constructor(
    private readonly opts: StartOptions,
    private readonly tickMs: number,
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
    if (!this.ended) this.events.push(ev);
  }

  private setStatus(status: AgentStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.emit({ kind: 'status', status });
  }

  private tick(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.tickMs));
  }

  async send(text: string): Promise<void> {
    if (this.ended) throw new Error('This session has ended');
    // Turns run one after another, like a real engine's input queue.
    this.turn = this.turn.then(() => this.runTurn(text));
  }

  private async runTurn(text: string): Promise<void> {
    if (this.ended) return;
    this.interrupted = false;
    if (!this.announced) {
      this.announced = true;
      this.emit({ kind: 'session', sessionId: this.id });
      this.resolveId(this.id);
    }
    this.setStatus('thinking');

    if (isToolPrompt(text)) {
      const toolUseId = `tool-${randomUUID()}`;
      const input = { command: 'echo estate-contract' };
      this.emit({ kind: 'tool_start', toolUseId, tool: 'Bash', input });
      const requestId = randomUUID();
      const decision = this.opts.onPermission({ requestId, agentId: this.opts.agentId, tool: 'Bash', input });
      this.emit({ kind: 'permission_request', requestId, tool: 'Bash', input });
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
      for (let i = 1; i <= 400; i++) {
        if (this.interrupted || this.ended) return this.endTurn('interrupted');
        this.emit({ kind: 'assistant_text', text: `${i}\n`, partial: true });
        await this.tick();
      }
      return this.endTurn('success');
    }

    for (const chunk of ['po', 'ng']) {
      this.emit({ kind: 'assistant_text', text: chunk, partial: true });
      await this.tick();
    }
    this.emit({ kind: 'assistant_text', text: text.startsWith(PROMPTS.hello) ? 'pong' : `echo: ${text}` });
    this.endTurn('success');
  }

  private endTurn(result: 'success' | 'interrupted'): void {
    this.emit({ kind: 'turn_end', result });
    this.setStatus('idle');
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  /** The modes it was switched to, in order. */
  readonly modes: PermissionMode[] = [];

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.modes.push(mode);
  }

  async stop(): Promise<void> {
    if (this.ended) return;
    this.interrupted = true;
    await this.turn;
    this.setStatus('stopped');
    this.ended = true;
    this.events.close();
  }
}

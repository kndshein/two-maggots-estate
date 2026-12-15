// Shared adapter contract suite (BUILD_SPEC 4.3). Every engine must pass it
// before it ships. Runs against fakes in CI; set ESTATE_LIVE=1 to also run it
// against the real CLIs (Claude, Antigravity) on this machine's subscription
// logins; ESTATE_LIVE_ENGINES=claude or =antigravity picks one.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AntigravityEngine } from '../../../src/core/engines/antigravity/engine';
import { lowIntegrity } from '../../../src/core/engines/antigravity/low-integrity';
import { ClaudeEngine } from '../../../src/core/engines/claude/engine';
import type {
  AgentEvent,
  AgentSession,
  EngineInfo,
  PermissionDecision,
  PermissionRequest,
} from '../../../src/core/engines/types';
import { fakeAcpAgent } from '../../fakes/fake-acp-agent';
import { fakeClaudeQuery } from '../../fakes/fake-claude-query';
import { FakeEngine } from '../../fakes/fake-engine';
import { PROMPTS } from '../../fakes/scripts';

const LIVE = process.env.ESTATE_LIVE === '1';
const LIVE_ENGINES = (process.env.ESTATE_LIVE_ENGINES ?? 'claude,antigravity').split(',');
const WAIT_MS = LIVE ? 150_000 : 3_000;

interface Harness {
  name: string;
  make(): EngineInfo;
  /** Live runs only: the CLI must report a subscription login. */
  live?: boolean;
  /** Model for live runs: the cheapest that can do the job. */
  model?: string;
  /** It answers its own prompts, by the read-only rule: none reaches the person. */
  readOnly?: boolean;
}

const harnesses: Harness[] = [
  { name: 'FakeEngine', make: () => new FakeEngine() },
  {
    name: 'Claude (fake transport)',
    make: () => new ClaudeEngine({ query: fakeClaudeQuery(), stopTimeoutMs: 500 }),
  },
  {
    name: 'Antigravity (fake transport)',
    make: () =>
      new AntigravityEngine({
        platform: 'win32',
        transport: fakeAcpAgent(),
      }),
    readOnly: true,
  },
];
if (LIVE && LIVE_ENGINES.includes('antigravity')) {
  harnesses.push({
    name: 'Antigravity (live CLI)',
    live: true,
    make: () => new AntigravityEngine({ lowIntegrity: lowIntegrity(join(tmpdir(), 'estate-contract-low')) }),
    model: 'gemini-4-hydrogen',
    readOnly: true,
  });
}
if (LIVE && LIVE_ENGINES.includes('claude')) {
  harnesses.push({
    name: 'Claude (live CLI)',
    live: true,
    // No settings files: the person's own allow rules must not pre-approve the test's tool call.
    make: () => new ClaudeEngine({ settingSources: [] }),
  });
}

/** Collects a session's events and lets a test wait for one. */
class EventLog {
  readonly events: AgentEvent[] = [];
  ended = false;
  private waiters: Array<() => void> = [];

  constructor(session: AgentSession) {
    void (async () => {
      for await (const ev of session.events) {
        this.events.push(ev);
        this.wake();
      }
      this.ended = true;
      this.wake();
    })();
  }

  private wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  /** Resolves with the first event at or after `from` matching `pred`. */
  async waitFor<K extends AgentEvent['kind']>(
    from: number,
    kind: K,
    pred: (e: Extract<AgentEvent, { kind: K }>) => boolean = () => true,
  ): Promise<Extract<AgentEvent, { kind: K }>> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const hit = this.events
        .slice(from)
        .find((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind && pred(e as never));
      if (hit) return hit;
      if (this.ended) throw new Error(`stream ended before a ${kind} event`);
      const left = deadline - Date.now();
      if (left <= 0)
        throw new Error(`timed out waiting for ${kind}; got ${JSON.stringify(this.events.slice(from))}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  async untilEnded(): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!this.ended) {
      if (Date.now() > deadline) throw new Error('event stream did not end');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 200);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  text(from: number): string {
    return this.events
      .slice(from)
      .filter(
        (e): e is Extract<AgentEvent, { kind: 'assistant_text' }> =>
          e.kind === 'assistant_text' && !e.partial,
      )
      .map((e) => e.text)
      .join('\n');
  }
}

/** Permission requests the test answers by hand, like a click in the UI. */
class Approver {
  private queue: Array<{ req: PermissionRequest; resolve: (d: PermissionDecision) => void }> = [];
  private waiters: Array<() => void> = [];

  readonly onPermission = (req: PermissionRequest) =>
    new Promise<PermissionDecision>((resolve) => {
      this.queue.push({ req, resolve });
      for (const w of this.waiters.splice(0)) w();
    });

  async next(): Promise<{ req: PermissionRequest; resolve: (d: PermissionDecision) => void }> {
    const deadline = Date.now() + WAIT_MS;
    while (this.queue.length === 0) {
      if (Date.now() > deadline) throw new Error('no permission request arrived');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 200);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
    return this.queue.shift()!;
  }
}

for (const h of harnesses) {
  describe(`adapter contract: ${h.name}`, () => {
    let engine: EngineInfo;
    let session: AgentSession;
    let log: EventLog;
    let approver: Approver;
    let cwd: string;
    let firstSessionId: string;

    beforeAll(() => {
      engine = h.make();
      approver = new Approver();
      cwd = mkdtempSync(join(tmpdir(), 'estate-contract-'));
    });

    afterAll(async () => {
      await session?.stop().catch(() => undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    if (h.live) {
      it('reports a subscription login', async () => {
        const login = await engine.checkLogin();
        expect(login.ok, login.detail).toBe(true);
      });
    }

    it('starts a session', async () => {
      session = await engine.start({
        agentId: 'contract-agent',
        cwd,
        model: h.model,
        // Ask every time: in auto mode the classifier could approve the test's command itself.
        permissionMode: 'default',
        onPermission: approver.onPermission,
      });
      log = new EventLog(session);
      await log.waitFor(0, 'status');
    });

    it('streams a reply and reports the session id', async () => {
      const from = log.events.length;
      await session.send(PROMPTS.hello);
      firstSessionId = await session.sessionId;
      expect(firstSessionId).toMatch(/\S/);
      await log.waitFor(from, 'session', (e) => e.sessionId === firstSessionId);
      const end = await log.waitFor(from, 'turn_end');
      expect(end.result).toBe('success');
      expect(log.text(from).toLowerCase()).toContain('pong');
      expect(log.events.slice(from).some((e) => e.kind === 'assistant_text' && e.partial)).toBe(true);
      expect(log.events.slice(from).some((e) => e.kind === 'status' && e.status === 'thinking')).toBe(true);
      await log.waitFor(from, 'status', (e) => e.status === 'idle');
    });

    if (h.readOnly) {
      it('runs a command its rule allows, without asking anyone', async () => {
        const from = log.events.length;
        await session.send(PROMPTS.toolRead);
        expect((await log.waitFor(from, 'tool_end')).ok).toBe(true);
        expect((await log.waitFor(from, 'turn_end')).result).toBe('success');
        expect(log.events.slice(from).some((e) => e.kind === 'permission_request')).toBe(false);
      });

      it('refuses a command its rule refuses, saying so, without asking anyone', async () => {
        const from = log.events.length;
        await session.send(PROMPTS.toolRefused);
        expect((await log.waitFor(from, 'tool_end')).ok).toBe(false);
        await log.waitFor(from, 'notice', (e) => /^Refused /.test(e.text));
        await log.waitFor(from, 'turn_end');
        expect(log.events.slice(from).some((e) => e.kind === 'permission_request')).toBe(false);
      });
    } else {
      it('round-trips a permission request: allow', async () => {
        const from = log.events.length;
        await session.send(PROMPTS.toolAllow);
        const { req, resolve } = await approver.next();
        expect(req.agentId).toBe('contract-agent');
        const ev = await log.waitFor(from, 'permission_request', (e) => e.requestId === req.requestId);
        expect(ev.tool).toBe(req.tool);
        await log.waitFor(from, 'status', (e) => e.status === 'waiting_permission');
        resolve({ behavior: 'allow' });
        const end = await log.waitFor(from, 'tool_end');
        expect(end.ok).toBe(true);
        expect((await log.waitFor(from, 'turn_end')).result).toBe('success');
      });

      it('round-trips a permission request: deny', async () => {
        const from = log.events.length;
        await session.send(PROMPTS.toolDeny);
        const { resolve } = await approver.next();
        resolve({ behavior: 'deny', message: 'Denied by the contract test.' });
        const end = await log.waitFor(from, 'tool_end');
        expect(end.ok).toBe(false);
        await log.waitFor(from, 'turn_end');
      });
    }

    it('interrupts mid-turn', async () => {
      const from = log.events.length;
      await session.send(PROMPTS.long);
      await log.waitFor(from, 'assistant_text', (e) => e.partial === true);
      await session.interrupt();
      const end = await log.waitFor(from, 'turn_end');
      expect(end.result).toBe('interrupted');
    });

    it('accepts a new prompt after the interrupt', async () => {
      const from = log.events.length;
      await session.send(PROMPTS.hello);
      expect((await log.waitFor(from, 'turn_end')).result).toBe('success');
      expect(log.text(from).toLowerCase()).toContain('pong');
    });

    it('stops: the event stream ends', async () => {
      await session.stop();
      await log.untilEnded();
      const statuses = log.events.filter((e) => e.kind === 'status');
      expect(statuses.at(-1)).toEqual({ kind: 'status', status: 'stopped' });
      await expect(session.send('too late')).rejects.toThrow();
    });

    it('resumes by session id', async () => {
      session = await engine.start({
        agentId: 'contract-agent',
        cwd,
        resumeSessionId: firstSessionId,
        model: h.model,
        permissionMode: 'default',
        onPermission: approver.onPermission,
      });
      log = new EventLog(session);
      await session.send(PROMPTS.hello);
      expect(await session.sessionId).toBe(firstSessionId);
      expect((await log.waitFor(0, 'turn_end')).result).toBe('success');
    });
  });
}

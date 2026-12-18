// A message arriving costs the main process little however long the
// chat has grown, and a change batch rebuilds the threads once. Made-up data
// only, in memory: 5,000 messages in 200 threads, wired as app.ts wires it.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { LeadService } from '../../src/core/lead/lead-service';
import { NeedsYouService } from '../../src/core/notify/needs-you';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { ThreadService } from '../../src/core/threads/thread-service';
import type { AppEvent } from '../../src/shared/ipc';
import type { Agent, Room } from '../../src/shared/models';
import { FakeEngine } from '../fakes/fake-engine';
import { toolCall } from '../fakes/tool-call';

const MESSAGES = 5_000;
const THREADS = 200;
const OPEN_ASKS = 10;
/** Main-process work per arriving message. */
const BUDGET_MS = 20;

/** A change batch's rebuild has run: it waits for the end of the tick it was made in. */
const settled = () => new Promise((r) => setImmediate(r));

describe('threads at 5,000 messages and 200 threads', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let lead: LeadService;
  let threads: ThreadService;
  let needsYou: NeedsYouService;
  let majordomo: Agent;
  let garden: Room;
  let events: AppEvent[];
  const threadIds: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'estate-perf-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    const rooms = new RoomRegistry(repos.rooms);
    garden = rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: new FakeEngine() },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      leadDir: join(dir, 'majordomo'),
    });
    lead = new LeadService({ agents, repos, rooms, threads: () => threads });
    threads = new ThreadService({
      threads: repos.threads,
      asks: repos.asks,
      links: repos.threadLinks,
      peers: lead.threadPeers(),
      messages: (ids) => repos.messages.getMany(ids),
    });
    agents.setThreads(threads);
    agents.setLeadTools(() => lead.tools());
    majordomo = agents.ensureLead();
    const pip = await agents.create({ roomId: garden.id, name: 'Pip' });

    repos.db.transaction(() => {
      // Half about issues (each handed out once), half about no issue.
      for (let i = 0; i < THREADS; i++) {
        if (i % 2 === 0) {
          const issue = {
            id: `QQ-${i + 1}`,
            title: `Made-up issue ${i + 1}`,
            url: `https://example.com/QQ-${i + 1}`,
          };
          threadIds.push(repos.threads.forIssue(issue).id);
          repos.delegations.create({
            leadAgentId: majordomo.id,
            workerAgentId: pip.id,
            goalId: `goal-${i}`,
            task: `Made-up task ${i}`,
            issue,
          });
        } else threadIds.push(repos.threads.create({ title: `Made-up thread ${i}`, roomId: garden.id }).id);
      }
      // The majordomo's replies, the person's words and workers' reports, each in a thread;
      // every fourth report folded under the majordomo's message before it.
      let lastTold: string | undefined;
      for (let i = 0; i < MESSAGES; i++) {
        const threadId = threadIds[i % THREADS]!;
        const text = `Made-up message ${i}: ${'lorem ipsum '.repeat(20)}`;
        const kind = i % 3;
        const m =
          kind === 0
            ? repos.messages.add(majordomo.id, { type: 'assistant', text })
            : kind === 1
              ? repos.messages.add(majordomo.id, { type: 'user', text })
              : repos.messages.add(majordomo.id, { type: 'user', text, from: pip.id });
        if (kind === 2 && lastTold && i % 4 === 0)
          repos.threadLinks.add({
            messageId: m.id,
            role: 'details',
            threadId: null,
            askId: null,
            under: lastTold,
            part: null,
          });
        else
          repos.threadLinks.add({
            messageId: m.id,
            role: 'in',
            threadId,
            askId: null,
            under: null,
            part: null,
          });
        if (kind === 0) lastTold = m.id;
      }
      for (let i = 0; i < OPEN_ASKS; i++) {
        const threadId = threadIds[i * 7]!;
        const ask = repos.asks.add(majordomo.id, threadId, {
          kind: 'question',
          question: `Made-up question ${i}?`,
        });
        const m = repos.messages.add(majordomo.id, { type: 'assistant', text: `Made-up question ${i}?` });
        repos.threadLinks.add({
          messageId: m.id,
          role: 'asks',
          threadId: null,
          askId: ask.id,
          under: null,
          part: null,
        });
      }
    })();

    needsYou = new NeedsYouService({
      hub,
      agents,
      threads,
      messages: repos.messages,
      notify: () => undefined,
      dnd: () => ({ enabled: false, start: '22:00', end: '08:00' }),
    });
    needsYou.start();
    events = [];
    hub.subscribe((e) => events.push(e));
  }, 60_000);

  afterAll(async () => {
    needsYou.close();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rebuilds = () => events.filter((e) => e.type === 'threads-changed').length;

  it('has the made-up chat it claims', () => {
    expect(repos.messages.list(majordomo.id).length).toBeGreaterThanOrEqual(MESSAGES);
    expect(threads.summaries()).toHaveLength(THREADS);
    expect(threads.openAsks()).toHaveLength(OPEN_ASKS);
  });

  it(`does the main process's work for an arriving message in under ${BUDGET_MS} ms`, async () => {
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      const before = rebuilds();
      const start = performance.now();
      const m = agents.tell(majordomo.id, `Arriving ${i}`, garden.id);
      threads.place(m.id, [{ threadId: threadIds[i * 13]! }]);
      await settled();
      times.push(performance.now() - start);
      expect(rebuilds()).toBe(before + 1);
    }
    // The first few warm the statements up.
    const median = times.slice(5).sort((a, b) => a - b)[Math.floor(times.slice(5).length / 2)]!;
    console.log(
      `[threads perf] per arriving message: median ${median.toFixed(1)} ms, all ${times.map((t) => t.toFixed(1)).join(', ')}`,
    );
    expect(median).toBeLessThan(BUDGET_MS);
  });

  it('rebuilds once for a tell_papa with an ask', async () => {
    const before = rebuilds();
    const out = await lead
      .tools()
      .find((t) => t.name === 'tell_papa')!
      .run(
        {
          text: 'Made-up question: blue or green?',
          thread: threadIds[3],
          asks: [{ question: 'Blue or green?' }],
        },
        toolCall(),
      );
    expect(out).toContain('It asks');
    await settled();
    expect(rebuilds()).toBe(before + 1);
  });

  it('rebuilds once for a message placed, asking and with reports folded under it, in one tick', async () => {
    const before = rebuilds();
    const threadId = threadIds[5]!;
    const told = agents.tell(majordomo.id, 'Made-up report summary', garden.id);
    threads.place(told.id, [{ threadId }]);
    const ask = threads.raise(majordomo.id, threadId, { kind: 'question', question: 'Made-up: ship it?' });
    threads.asked(told.id, [ask.id]);
    const reports = [0, 1, 2].map((i) =>
      repos.messages.add(majordomo.id, { type: 'user', text: `Report ${i}`, from: 'x' }),
    );
    for (const r of reports) threads.fold([r.id], told.id);
    await settled();
    expect(rebuilds()).toBe(before + 1);
    const last = events.filter((e) => e.type === 'threads-changed').at(-1);
    const summary =
      last?.type === 'threads-changed' ? last.threads.find((s) => s.thread.id === threadId) : undefined;
    expect(summary?.asks.map((a) => a.id)).toContain(ask.id);
    expect(summary?.latest?.messageId).toBe(told.id);
  });
});

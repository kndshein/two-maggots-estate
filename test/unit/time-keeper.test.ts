import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { TimeKeeper } from '../../src/core/time/time-keeper';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { AgentStatus } from '../../src/shared/agent-events';
import {
  AWAY_MAX_MS,
  SAVE_EVERY_MS,
  UAT_MAX_MS,
  uatEnd,
  type Agent,
  type IssueRef,
  type MessageBody,
} from '../../src/shared/models';
import { FAKE_PROMPTS, FAKE_SERVER, FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

const MIN = 60_000;
const ISSUE: IssueRef = { id: 'GRN-42', title: 'Build header', url: 'https://linear.app/x/issue/GRN-42' };
const OTHER: IssueRef = { id: 'GRN-43', title: 'Footer', url: 'https://linear.app/x/issue/GRN-43' };

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('time kept per issue', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let engine: FakeEngine;
  let time: TimeKeeper;
  let majordomo: Agent;
  let pip: Agent;
  let now: number;

  const tick = (ms: number) => (now += ms);
  const status = (agent: Agent, s: AgentStatus) =>
    hub.publish({ type: 'agent-event', agentId: agent.id, event: { kind: 'status', status: s } });
  const minutes = (id = ISSUE.id) => {
    const t = time.list().find((x) => x.issue.id === id);
    return t ? (t.trackedMs + t.adjustMs) / MIN : undefined;
  };
  const task = (worker: Agent, issue: IssueRef | undefined) => {
    const d = repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: worker.id,
      goalId: 'g',
      task: 't',
      issue,
    });
    // On the test's clock, like the issue entries it's compared with (both use Date.now() in the app).
    repos.db.prepare('UPDATE delegations SET created_at = ? WHERE id = ?').run(now, d.id);
    return d;
  };
  const totalOpen = () => {
    const spans = repos.issueTime.open(ISSUE.id).spans;
    return spans.reduce((t, [a, b]) => t + b - a, 0) / MIN;
  };
  const toMajordomo = () =>
    repos.messages
      .list(majordomo.id)
      .map((m) => m.body)
      .filter((b): b is Extract<MessageBody, { type: 'user' }> => b.type === 'user' && Boolean(b.from));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'estate-time-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    engine = new FakeEngine();
    const rooms = new RoomRegistry(repos.rooms);
    const garden = rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: engine },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      leadDir: join(dir, 'majordomo'),
    });
    majordomo = agents.ensureLead();
    pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    now = new Date(2026, 11, 3, 10).getTime();
    time = new TimeKeeper({ repos, agents, hub, now: () => now });
  });

  afterEach(async () => {
    time.close();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts an agent's work on its issue, but not while it waits on a permission prompt", () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(20 * MIN);
    expect(time.list()[0]).toMatchObject({ issue: ISSUE, growing: true, working: true });
    expect(minutes()).toBe(20);
    status(pip, 'waiting_permission');
    tick(30 * MIN); // Nobody answered for half an hour.
    status(pip, 'editing');
    tick(5 * MIN);
    status(pip, 'idle');
    expect(minutes()).toBe(25);
    expect(time.list()[0]?.growing).toBe(false);
  });

  it('counts a gap only when someone was active again within ten minutes', () => {
    task(pip, ISSUE);
    time.about(ISSUE); // As delegating it does.
    time.setViewing(pip.id, true);
    tick(8 * MIN);
    time.personActive(); // 8 minutes later: counts.
    tick(25 * MIN);
    time.personActive(); // 25 minutes later: the gap doesn't.
    tick(MIN);
    time.personActive();
    expect(minutes()).toBe(9);
  });

  it("counts the person only with the issue's chat open and the window in front", () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    status(pip, 'idle'); // Opens the issue.
    time.setViewing(majordomo.id, true); // Another chat: GRN-42 isn't waiting on them.
    tick(11 * MIN);
    time.personActive();
    time.setViewing(pip.id, false); // Pip's chat, but another window in front.
    tick(11 * MIN);
    time.personActive();
    expect(minutes()).toBe(0);
    time.setViewing(pip.id, true);
    tick(5 * MIN);
    time.personActive();
    expect(minutes()).toBe(5);
  });

  it("counts reading in the majordomo's chat while the issue waits on the person, until they write about it", () => {
    time.waitsOnPerson(ISSUE);
    time.setViewing(majordomo.id, true);
    tick(4 * MIN);
    time.personActive();
    expect(minutes()).toBe(4);
    expect(time.list()[0]?.waiting).toBe(true);
    // Their next message about it counts, and ends the wait.
    tick(MIN);
    time.about(ISSUE);
    expect(time.list()[0]?.waiting).toBe(false);
    expect(minutes()).toBe(5);
    tick(3 * MIN);
    time.personActive(); // Now the majordomo's chat doesn't count for it.
    expect(minutes()).toBe(5);
  });

  it("counts the person's messages to an agent for its issue", async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    status(pip, 'idle');
    tick(6 * MIN);
    await agents.send(pip.id, 'One more thing.');
    expect(minutes()).toBe(6);
  });

  it('a task without an issue keeps no time; different issues each get their full time', () => {
    task(pip, undefined);
    status(pip, 'thinking');
    tick(10 * MIN);
    status(pip, 'idle');
    expect(time.list()).toEqual([]);

    task(pip, ISSUE);
    status(pip, 'thinking');
    time.waitsOnPerson(OTHER);
    time.setViewing(majordomo.id, true);
    tick(10 * MIN);
    time.personActive();
    status(pip, 'idle');
    expect(minutes(ISSUE.id)).toBe(10);
    expect(minutes(OTHER.id)).toBe(10);
  });

  it('adds and takes off time by hand, never below nothing', () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(10 * MIN);
    status(pip, 'idle');
    time.adjust(ISSUE.id, 15);
    expect(minutes()).toBe(25);
    time.adjust(ISSUE.id, -15);
    time.adjust(ISSUE.id, -15);
    expect(minutes()).toBe(0);
    expect(time.list()[0]?.adjustMs).toBe(-10 * MIN);
  });

  it('when done, hands the majordomo one entry per day; rework later is an entry of its own', async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(90 * MIN);
    status(pip, 'idle');
    const text = await time.done(ISSUE.id, 'majordomo');
    expect(text).toMatch(
      /GRN-42 "Build header" \(https:\/\/linear\.app\/x\/issue\/GRN-42\): 1\.5 h on 2026-12-03/,
    );
    expect(time.list()).toEqual([]);
    // Looking back at Pip's chat isn't rework.
    time.setViewing(pip.id, true);
    tick(MIN);
    time.personActive();
    expect(time.list()).toEqual([]);

    // Rework the next day.
    tick(24 * 60 * MIN);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    expect(minutes()).toBe(30);
    expect(await time.done(ISSUE.id, 'majordomo')).toMatch(/0\.5 h on 2026-12-04/);
  });

  it("from the person's Done button, tells the majordomo to close it in Linear and log it", async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    await time.done(ISSUE.id, 'person');
    await until(() => toMajordomo().length === 1);
    expect(toMajordomo()[0]?.text).toMatch(
      /marked GRN-42 "Build header" done[\s\S]*completed status in Linear[\s\S]*0\.5 h on 2026-12-03/,
    );
    await until(() => repos.issueTime.unsent().length === 0);
  });

  it("an agent still at work when it's done: its time so far goes in, the rest is rework", async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(20 * MIN);
    expect(await time.done(ISSUE.id, 'majordomo')).toMatch(/0\.33 h/);
    tick(10 * MIN);
    status(pip, 'idle');
    expect(minutes()).toBe(10);
  });

  it("the majordomo logging it mid-turn isn't rework", async () => {
    time.waitsOnPerson(ISSUE);
    status(majordomo, 'thinking');
    tick(2 * MIN);
    await time.done(ISSUE.id, 'majordomo');
    tick(2 * MIN);
    status(majordomo, 'idle');
    expect(time.list()).toEqual([]);
  });

  it('saves work under way every so often, so a crash loses little', () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    time.save();
    tick(30 * MIN);
    time.save();
    // What a crash leaves in the database: the hour so far, as one stretch.
    expect(totalOpen()).toBe(60);
    expect(minutes()).toBe(60);
  });

  it('done twice (the Done button, then the majordomo) logs once', async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    await time.done(ISSUE.id, 'person');
    expect(await time.done(ISSUE.id, 'majordomo')).toMatch(/nothing to log/);
    expect(repos.db.prepare('SELECT COUNT(*) AS n FROM issue_entries').get()).toEqual({ n: 1 });
  });

  it('counts the person’s answer from Needs-you toward its decision’s issue, from when they wrote it', () => {
    const answer = (decisionId: string, queuedAt: number) => {
      const message = repos.messages.add(majordomo.id, {
        type: 'user',
        text: 'Plan B',
        answering: decisionId,
        queuedAt,
      });
      hub.publish({ type: 'message', message });
    };
    const start = now;
    time.waitsOnPerson(ISSUE);
    time.setViewing(majordomo.id, true);
    time.personActive();
    const about = repos.needsYou.add(majordomo.id, {
      kind: 'decision',
      room: null,
      question: 'Which plan?',
      issue: ISSUE,
      handOut: 'h1',
    });
    const loose = repos.needsYou.add(majordomo.id, { kind: 'decision', room: null, question: 'Day off?' });
    // Written 4 minutes in, while the majordomo was busy; it got it 6 minutes in.
    tick(6 * MIN);
    answer(about.id, start + 4 * MIN);
    expect(minutes()).toBe(4);
    expect(time.list()[0]?.waiting).toBe(false);
    // One about no issue counts toward none.
    answer(loose.id, now);
    expect(time.list().map((t) => t.issue.id)).toEqual([ISSUE.id]);
    expect(minutes()).toBe(4);
  });

  it('counts the person’s message to the majordomo from when they wrote it, not when it got its turn', () => {
    time.about(ISSUE);
    const start = now;
    repos.messages.add(majordomo.id, { type: 'user', text: 'About GRN-42', queuedAt: start + 3 * MIN });
    tick(8 * MIN);
    time.about(ISSUE);
    expect(minutes()).toBe(3);
  });

  it("the person's message from before the issue was done doesn't reopen it", async () => {
    now = Date.now(); // Messages carry the real clock.
    time.about(ISSUE);
    task(pip, ISSUE);
    status(pip, 'thinking');
    status(pip, 'idle');
    await agents.send(majordomo.id, 'GRN-42 is done.').catch(() => undefined);
    tick(MIN);
    await time.done(ISSUE.id, 'majordomo');
    tick(MIN);
    time.about(ISSUE); // The majordomo, still on that message.
    expect(time.list()).toEqual([]);
  });

  it('counts a worker’s background work until it ends, however long, and stopping it ends the count', async () => {
    task(pip, ISSUE);
    await agents.send(pip.id, FAKE_PROMPTS.background);
    await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
    tick(95 * MIN); // Past every check: nothing caps it.
    expect(minutes()).toBe(95);
    expect(time.list()[0]?.growing).toBe(true);
    await agents.stopBackground(pip.id);
    await until(() => repos.agents.get(pip.id)?.status === 'idle');
    tick(30 * MIN);
    expect(minutes()).toBe(95);
    expect(time.list()[0]?.growing).toBe(false);
  });

  it('stops counting a worker’s background work once it’s found to be a server, which runs until stopped', async () => {
    task(pip, ISSUE);
    await agents.send(pip.id, FAKE_PROMPTS.server);
    await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
    tick(MIN); // Before the check finds it: counted, as nothing tells it apart yet.
    engine.sessions.at(-1)!.servers.add(FAKE_SERVER.id);
    await agents.checkServing(pip.id);
    expect(repos.agents.get(pip.id)?.status).toBe('idle');
    tick(60 * MIN);
    expect(minutes()).toBe(1);
    expect(time.list()[0]?.growing).toBe(false);
  });

  it("never counts the majordomo's background work, so its next reply is only about its own issues", async () => {
    const marks = (id: string) => repos.issueTime.open(id).spans.length;
    const replies = () => repos.messages.list(majordomo.id).filter((m) => m.body.type === 'turn_end').length;
    time.waitsOnPerson(ISSUE);
    await agents.send(majordomo.id, FAKE_PROMPTS.background);
    await until(() => repos.agents.get(majordomo.id)?.status === 'waiting_background');
    const atEnd = marks(ISSUE.id);
    tick(60 * MIN);
    expect(minutes()).toBe(0);
    expect(time.list().find((t) => t.issue.id === ISSUE.id)?.growing).toBe(false);

    await agents.stopBackground(majordomo.id);
    await until(() => repos.agents.get(majordomo.id)?.status === 'idle');
    time.waitsOnPerson(OTHER);
    const before = replies();
    await agents.send(majordomo.id, 'Plans are in.');
    await until(() => replies() > before);
    expect(marks(ISSUE.id)).toBe(atEnd);
    expect(marks(OTHER.id)).toBeGreaterThan(0);
  });

  it("counts the majordomo's replies only for the issues they're about", async () => {
    const replies = () => repos.messages.list(majordomo.id).filter((m) => m.body.type === 'turn_end').length;
    const reply = async (text: string) => {
      const before = replies();
      await agents.send(majordomo.id, text);
      await until(() => replies() > before);
    };
    const marks = (id: string) => repos.issueTime.open(id).spans.length;
    time.waitsOnPerson(ISSUE);
    time.waitsOnPerson(OTHER);
    // Its reply to the reports: about both.
    await reply('Plans are in.');
    const [x, y] = [marks(ISSUE.id), marks(OTHER.id)];
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
    // Both still wait on the person, but this reply is about neither.
    tick(30 * MIN);
    await reply('What time is it?');
    expect([marks(ISSUE.id), marks(OTHER.id)]).toEqual([x, y]);
  });

  it('a report that comes mid-reply counts toward its own reply, not the one under way', async () => {
    const marks = () => repos.issueTime.open(ISSUE.id).spans.length;
    await agents.send(majordomo.id, PROMPTS.long);
    await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
    // Pip finishes ME-42 while the majordomo is busy with something else.
    time.waitsOnPerson(ISSUE);
    const report = agents.send(majordomo.id, 'Pip finished GRN-42.', { from: 'Pip' });
    tick(20 * MIN);
    await new Promise((r) => setTimeout(r, 30));
    expect(marks()).toBe(0);
    await agents.interrupt(majordomo.id);
    await report;
    await until(() => marks() > 0);
    // Only its own reply, which started after the other one ended.
    expect(repos.issueTime.open(ISSUE.id).spans.every(([s]) => s >= now)).toBe(true);
  });

  it('reports that wait together share one reply, which counts toward each of their issues', async () => {
    await agents.send(majordomo.id, PROMPTS.long);
    await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
    const first = agents.send(majordomo.id, 'Pip finished GRN-42.', {
      from: 'Pip',
      onDeliver: () => time.waitsOnPerson(ISSUE),
    });
    const second = agents.send(majordomo.id, 'Moss finished GRN-43.', {
      from: 'Moss',
      onDeliver: () => time.waitsOnPerson(OTHER),
    });
    // The reply under way is about neither.
    tick(30 * MIN);
    const theirs = now;
    await agents.interrupt(majordomo.id);
    await Promise.all([first, second]);
    await until(() => [ISSUE, OTHER].every((i) => repos.issueTime.open(i.id).spans.length > 0));
    for (const i of [ISSUE, OTHER]) {
      expect(repos.issueTime.open(i.id).spans.every(([s]) => s >= theirs)).toBe(true);
    }
  });

  it("the Time tab's history: today so far (open and logged), and each entry handed over", async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    await time.done(ISSUE.id, 'majordomo');
    task(pip, OTHER);
    status(pip, 'thinking');
    tick(15 * MIN);
    const h = time.history();
    expect(h.today).toEqual({ date: '2026-12-03', hours: 0.75 });
    expect(h.entries).toEqual([
      expect.objectContaining({
        issue: ISSUE,
        days: [{ date: '2026-12-03', hours: 0.5 }],
        sentAt: expect.any(Number),
      }),
    ]);
  });

  it('says when an issue is done, so its agents can be tidied away', async () => {
    const done: string[] = [];
    const t2 = new TimeKeeper({ repos, agents, hub, now: () => now, onDone: (i) => done.push(i.id) });
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(5 * MIN);
    status(pip, 'idle');
    await t2.done(ISSUE.id, 'majordomo');
    // Done again with nothing open: no second offer.
    await t2.done(ISSUE.id, 'majordomo');
    t2.close();
    expect(done).toEqual(['GRN-42']);
  });

  it('keeps entries the majordomo never got, and hands them over on the next start', async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    const open = repos.issueTime.open(ISSUE.id);
    repos.issueTime.complete(ISSUE.id, now, [{ date: '2026-12-03', hours: open.spans.length ? 0.5 : 0 }]);
    expect(repos.issueTime.unsent()).toHaveLength(1);
    time.resendUnsent();
    await until(() => repos.issueTime.unsent().length === 0);
    expect(toMajordomo()[0]?.text).toMatch(/0\.5 h on 2026-12-03/);
  });

  it("an agent's work so far counts when the app closes", () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(12 * MIN);
    time.close();
    expect(repos.issueTime.open(ISSUE.id).spans).toEqual([[now - 12 * MIN, now]]);
  });

  it("tags each row with who it's from, and joins a row only onto its own source's", () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    time.setViewing(pip.id, true); // The person, in Pip's chat while it works.
    tick(5 * MIN);
    status(pip, 'idle');
    const rows = () =>
      repos.db.prepare('SELECT source, start_at, end_at FROM issue_time ORDER BY id').all() as Array<{
        source: string;
        start_at: number;
        end_at: number;
      }>;
    expect(rows().map((r) => r.source)).toEqual(['agent', 'person']);
    expect(minutes()).toBe(5); // Overlapping, they count once.
  });

  describe('the UAT timer', () => {
    /** Save ticks every minute for `ms`, as the app's timer would while awake. */
    const run = (ms: number) => {
      for (let t = 0; t < ms; t += SAVE_EVERY_MS) {
        tick(SAVE_EVERY_MS);
        time.save();
      }
    };
    const uatMinutes = (id = ISSUE.id) => (time.list().find((x) => x.issue.id === id)?.uatMs ?? 0) / MIN;

    it('counts while it runs, with nothing else going on, and stops when asked', () => {
      time.startUat(ISSUE);
      expect(time.uat()).toEqual({ issue: ISSUE, startedAt: now, lastSeenAt: now });
      // Growing from the start, and just after each save.
      expect(time.list()[0]).toMatchObject({ growing: true, working: false });
      run(25 * MIN); // No idle cutoff: nobody touched the app for 25 minutes.
      expect(minutes()).toBe(25);
      expect(time.list()[0]).toMatchObject({ growing: true });
      tick(MIN / 2); // Not saved yet: still shows.
      // Growing, but no agent is on it.
      expect(time.list()[0]).toMatchObject({ growing: true, working: false });
      expect(uatMinutes()).toBe(25.5);
      time.stopUat();
      expect(time.uat()).toBeNull();
      tick(30 * MIN);
      time.save();
      expect(minutes()).toBe(25.5);
    });

    it('counts time overlapping an agent once, and says how much of it was UAT', () => {
      task(pip, ISSUE);
      status(pip, 'thinking');
      time.startUat(ISSUE);
      run(10 * MIN);
      status(pip, 'idle');
      run(5 * MIN);
      time.stopUat();
      expect(minutes()).toBe(15);
      expect(uatMinutes()).toBe(15);
    });

    it('stops itself at its cap', () => {
      time.startUat(ISSUE);
      run(UAT_MAX_MS + 30 * MIN);
      expect(time.uat()).toBeNull();
      expect(minutes()).toBe(UAT_MAX_MS / MIN);
    });

    it('runs on one issue at a time: starting another stops the first', () => {
      time.startUat(ISSUE);
      run(10 * MIN);
      time.startUat(OTHER);
      run(5 * MIN);
      expect(time.uat()?.issue).toEqual(OTHER);
      expect(minutes(ISSUE.id)).toBe(10);
      expect(minutes(OTHER.id)).toBe(5);
    });

    it('counts only up to the last save tick after the computer slept', () => {
      time.startUat(ISSUE);
      run(10 * MIN);
      tick(8 * 60 * MIN); // Asleep overnight: no ticks, and suspend wasn't caught.
      expect(minutes()).toBe(10); // Not shown growing meanwhile, either.
      time.save();
      expect(time.uat()).toBeNull();
      expect(minutes()).toBe(10);
      // Stop pressed after waking, before a tick: still only to the last tick.
      time.startUat(ISSUE);
      run(5 * MIN);
      tick(30 * MIN);
      time.stopUat();
      expect(minutes()).toBe(15);
    });

    it('stops on suspend', () => {
      time.startUat(ISSUE);
      run(3 * MIN);
      tick(MIN / 2);
      time.suspend();
      expect(time.uat()).toBeNull();
      expect(minutes()).toBe(3.5);
    });

    it('after a crash, counts up to the last moment it was seen running', () => {
      time.startUat(ISSUE);
      run(7 * MIN);
      tick((40 * SAVE_EVERY_MS) / 60); // Part of a minute more, never saved.
      // The app dies without closing; it starts again an hour later.
      tick(60 * MIN);
      const again = new TimeKeeper({ repos, agents, hub, now: () => now });
      expect(again.uat()).toBeNull();
      expect(again.list().find((x) => x.issue.id === ISSUE.id)).toMatchObject({
        trackedMs: 7 * MIN,
        growing: false,
      });
      again.close();
    });

    it('stops with the app closing, counting up to then', () => {
      time.startUat(ISSUE);
      run(4 * MIN);
      tick(MIN / 2);
      time.close();
      expect(repos.issueTime.uatTimer()).toBeNull();
      expect(repos.issueTime.open(ISSUE.id).uatSpans).toEqual([[now - 4.5 * MIN, now]]);
      time = new TimeKeeper({ repos, agents, hub, now: () => now }); // For afterEach.
    });

    it('on a done issue, starts its rework; marking the issue done stops it and logs its time', async () => {
      time.startUat(ISSUE);
      run(20 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      expect(time.uat()).toBeNull();
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.33 }]);
      expect(time.list()).toEqual([]);
      tick(60 * MIN);
      time.startUat(ISSUE); // Back to test it again: rework.
      run(6 * MIN);
      expect(minutes()).toBe(6);
    });

    it("starts from a Needs-you card: its decision's issue, else its agent's latest task's, else none", () => {
      const decision = repos.needsYou.add(majordomo.id, {
        kind: 'decision',
        room: null,
        question: 'Ship it?',
        issue: OTHER,
      });
      expect(time.startUatFor(decision.id)).toEqual(OTHER);
      expect(time.uat()?.issue).toEqual(OTHER);
      task(pip, ISSUE);
      const done = repos.needsYou.add(pip.id, { kind: 'done', summary: 'Built it' });
      expect(time.startUatFor(done.id)).toEqual(ISSUE);
      expect(time.uat()?.issue).toEqual(ISSUE);
      const error = repos.needsYou.add(majordomo.id, { kind: 'error', message: 'Oops' });
      expect(time.startUatFor(error.id)).toBeNull();
      expect(time.uat()?.issue).toEqual(ISSUE); // Left running: the person picks one instead.
      expect(() => time.startUatFor('missing')).toThrow(/No Needs-you item/);
      expect(() => time.startUatOn('NOPE-1')).toThrow(/No issue/);
    });

    it('tells the window what it is doing, and when it last saw it run, on every save', () => {
      const seen: unknown[] = [];
      const off = hub.subscribe((e) => e.type === 'time-changed' && seen.push(e.uat));
      const start = now;
      time.startUat(ISSUE);
      run(2 * MIN);
      time.stopUat();
      off();
      expect(seen).toEqual([
        { issue: ISSUE, startedAt: start, lastSeenAt: start },
        { issue: ISSUE, startedAt: start, lastSeenAt: start + MIN },
        { issue: ISSUE, startedAt: start, lastSeenAt: start + 2 * MIN },
        null,
      ]);
    });

    it('counts as the status bar clock shows it: no further than last seen, once the saves stop', () => {
      const t = { startedAt: 0, lastSeenAt: 10 * MIN };
      expect(uatEnd(t, 11 * MIN)).toBe(11 * MIN);
      expect(uatEnd(t, 10 * MIN + 2 * SAVE_EVERY_MS)).toBe(10 * MIN + 2 * SAVE_EVERY_MS);
      expect(uatEnd(t, 10 * MIN + 2 * SAVE_EVERY_MS + 1)).toBe(10 * MIN); // The app hung.
      expect(uatEnd({ startedAt: 0, lastSeenAt: UAT_MAX_MS }, UAT_MAX_MS + MIN)).toBe(UAT_MAX_MS);
      expect(UAT_MAX_MS).toBe(5 * 60 * MIN);
    });
  });

  describe('time away', () => {
    /** The person comes back after `ms` away, to whatever they were looking at. */
    const back = (ms: number) => {
      tick(ms);
      time.personActive();
    };
    const only = () => {
      const all = time.aways();
      expect(all).toHaveLength(1);
      return all[0]!;
    };
    const offer = (id = ISSUE.id) => only().offers.find((o) => o.issue.id === id);
    /** The person opens the chat (or none) and uses the window: they're seen there now. */
    const look = (agentId: string | null) => {
      time.setViewing(agentId, true);
      time.personActive();
    };
    /** On GRN-42 in Pip's chat: it's open, and the person is seen there now. */
    const onIssue = () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      look(pip.id);
    };

    it('asks after more than ten minutes away, and not otherwise', () => {
      onIssue();
      back(10 * MIN); // Exactly the idle cutoff: not away.
      expect(time.aways()).toEqual([]);
      back(25 * MIN);
      expect(only()).toMatchObject({
        startAt: now - 25 * MIN,
        endAt: now,
        countEndAt: now,
        leftMs: 25 * MIN,
      });
      expect(only().offers).toEqual([
        { issue: ISSUE, suggested: true, maxMs: 25 * MIN, minutes: [5, 10, 15], countedMs: 0 },
      ]);
    });

    it('away longer than the cap, asks still, but counts at most the cap from when the person left', () => {
      expect(AWAY_MAX_MS).toBe(5 * 60 * MIN);
      onIssue();
      const before = minutes()!;
      back(AWAY_MAX_MS + 3 * 60 * MIN); // A night.
      const away = only();
      expect(away).toMatchObject({
        startAt: now - AWAY_MAX_MS - 3 * 60 * MIN,
        endAt: now,
        countEndAt: away.startAt + AWAY_MAX_MS,
        leftMs: AWAY_MAX_MS,
      });
      expect(offer()).toMatchObject({ maxMs: AWAY_MAX_MS, minutes: [5, 10, 15, 30, 60, 120, 180, 240] });
      time.countAway(away.id, ISSUE.id, 60);
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([[away.startAt, away.startAt + 60 * MIN]]);
      expect(only().leftMs).toBe(AWAY_MAX_MS - 60 * MIN);
      // Only steps shorter than what it can take: 4 h left, so no 4 h step.
      expect(offer()).toMatchObject({ maxMs: 4 * 60 * MIN, minutes: [5, 10, 15, 30, 60, 120, 180] });
      time.countAway(away.id, ISSUE.id, 120);
      expect(offer()).toMatchObject({ maxMs: 2 * 60 * MIN, minutes: [5, 10, 15, 30, 60] });
      time.uncountAway(away.id, ISSUE.id);
      time.countAway(away.id, ISSUE.id, 60);
      time.countAway(away.id, ISSUE.id); // Count all: the rest of the cap, not the night.
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([
        [away.startAt, away.startAt + 60 * MIN],
        [away.startAt + 60 * MIN, away.startAt + AWAY_MAX_MS],
      ]);
      expect(minutes()).toBe(before + AWAY_MAX_MS / MIN);
      expect(only()).toMatchObject({ leftMs: 0, offers: [{ maxMs: 0, countedMs: AWAY_MAX_MS }] });
      // Undo finds it all, as it's within the time away.
      time.uncountAway(away.id, ISSUE.id);
      expect(minutes()).toBe(before);
    });

    it('asks wherever the person comes back to, even with no chat open', () => {
      time.waitsOnPerson(OTHER);
      look(null);
      back(15 * MIN);
      expect(only()).toMatchObject({
        leftMs: 15 * MIN,
        offers: [{ issue: OTHER, suggested: false, maxMs: 15 * MIN }],
      });
    });

    it("doesn't ask when no issue can count any of it", () => {
      look(null); // No issue at all.
      back(15 * MIN);
      expect(time.aways()).toEqual([]);
      onIssue();
      status(pip, 'thinking'); // Pip works on GRN-42, the only issue, all the time the person is away.
      back(20 * MIN);
      status(pip, 'idle');
      expect(time.aways()).toEqual([]);
    });

    it("says what's left as the most an issue can take, not time an agent counted on it", () => {
      onIssue();
      status(pip, 'thinking'); // Pip works on GRN-42, the only issue, for the first 15 minutes away.
      tick(15 * MIN);
      status(pip, 'idle');
      back(15 * MIN);
      expect(only()).toMatchObject({ leftMs: 15 * MIN, offers: [{ issue: ISSUE, maxMs: 15 * MIN }] });
      time.waitsOnPerson(OTHER); // GRN-43 can take all of it.
      expect(only().leftMs).toBe(30 * MIN);
    });

    it('once all of it counted is logged, with none left, it closes: nothing to undo', async () => {
      onIssue();
      back(25 * MIN);
      const away = only();
      time.countAway(away.id, ISSUE.id);
      await time.done(ISSUE.id, 'majordomo');
      expect(time.aways()).toEqual([]);
      expect(repos.issueTime.away(away.id)?.answeredAt).toBe(now);
      // It stays closed: a new issue can't bring it back.
      time.waitsOnPerson(OTHER);
      expect(time.aways()).toEqual([]);
    });

    it('with part counted and logged, it stays asked about the rest', async () => {
      onIssue();
      back(25 * MIN);
      const away = only();
      time.countAway(away.id, ISSUE.id, 10);
      await time.done(ISSUE.id, 'majordomo');
      time.waitsOnPerson(OTHER);
      expect(only()).toMatchObject({ id: away.id, leftMs: 15 * MIN });
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 15 * MIN, countedMs: 0 });
    });

    it('with none of it counted, it stays open, unshown, while no issue can take it', () => {
      time.waitsOnPerson(OTHER);
      look(null);
      back(15 * MIN);
      const away = only(); // Offered on GRN-43 only because it's open (waiting on the person).
      repos.issueTime.setWaiting(OTHER.id, null); // It no longer is, before any answer.
      expect(time.aways()).toEqual([]);
      expect(repos.issueTime.away(away.id)?.answeredAt).toBeNull();
      onIssue(); // An issue that can take it opens: asked about again.
      expect(only()).toMatchObject({ id: away.id, leftMs: 15 * MIN });
    });

    it('offers only steps that leave at least a minute, so none reads like "Count all"', () => {
      onIssue();
      back(15 * MIN + 30_000); // "Count 15m" all of it: no 15m step too.
      expect(offer()).toMatchObject({ maxMs: 15 * MIN + 30_000, minutes: [5, 10] });
    });

    it('counts all of it, or part of it from when the person left, and Undo takes it off', () => {
      onIssue();
      const before = minutes()!;
      back(25 * MIN);
      const away = only();
      time.countAway(away.id, ISSUE.id, 10);
      expect(minutes()).toBe(before + 10);
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([[away.startAt, away.startAt + 10 * MIN]]);
      expect(time.list()[0]?.awayMs).toBe(10 * MIN);
      expect(offer()).toMatchObject({ maxMs: 15 * MIN, minutes: [5, 10], countedMs: 10 * MIN });
      expect(only().leftMs).toBe(15 * MIN);
      expect(() => time.countAway(away.id, ISSUE.id, 15)).toThrow(/can't be counted/);
      time.uncountAway(away.id, ISSUE.id);
      expect(minutes()).toBe(before);
      expect(offer()).toMatchObject({ maxMs: 25 * MIN, countedMs: 0 });
      time.countAway(away.id, ISSUE.id);
      expect(minutes()).toBe(before + 25);
      // All of it counted: still asked about, so it can be undone, until the person is done with it.
      expect(only()).toMatchObject({ leftMs: 0, offers: [{ maxMs: 0, minutes: [], countedMs: 25 * MIN }] });
      expect(() => time.countAway(away.id, ISSUE.id)).toThrow(/none of that time away left/);
      time.dismissAway(away.id);
      expect(time.aways()).toEqual([]);
      expect(minutes()).toBe(before + 25);
      expect(() => time.uncountAway(away.id, ISSUE.id)).toThrow(/answered already/);
    });

    it("doesn't count the same minutes on two issues", () => {
      task(pip, ISSUE);
      time.waitsOnPerson(ISSUE);
      time.waitsOnPerson(OTHER);
      look(majordomo.id); // Both wait on the person: both are suggested.
      back(25 * MIN);
      const away = only();
      expect(away.offers.map((o) => [o.issue.id, o.suggested])).toEqual([
        [ISSUE.id, true],
        [OTHER.id, true],
      ]);
      time.countAway(away.id, ISSUE.id, 10);
      expect(minutes(ISSUE.id)).toBe(10);
      expect(only().leftMs).toBe(15 * MIN);
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 15 * MIN, minutes: [5, 10] });
      // Its last 15 minutes count as just that: not joined to when the person left it, 10 minutes
      // before, which GRN-42 has.
      time.countAway(away.id, OTHER.id);
      expect(minutes(OTHER.id)).toBe(15);
      expect(minutes(ISSUE.id)).toBe(10);
      expect(only().leftMs).toBe(0);
      expect(offer(ISSUE.id)).toMatchObject({ maxMs: 0, countedMs: 10 * MIN });
    });

    it("offers only what an issue didn't count anyway, and the other open issues too", () => {
      onIssue();
      time.waitsOnPerson(OTHER);
      status(pip, 'thinking'); // Pip works on GRN-42 for the first 15 minutes away.
      tick(15 * MIN);
      status(pip, 'idle');
      back(15 * MIN);
      expect(only().offers).toEqual([
        { issue: ISSUE, suggested: true, maxMs: 15 * MIN, minutes: [5, 10], countedMs: 0 },
        { issue: OTHER, suggested: false, maxMs: 30 * MIN, minutes: [5, 10, 15], countedMs: 0 },
      ]);
    });

    it('leaves out time spent testing with the UAT timer', () => {
      onIssue();
      time.startUat(ISSUE);
      for (let t = 0; t < 20 * MIN; t += SAVE_EVERY_MS) {
        tick(SAVE_EVERY_MS);
        time.save();
      }
      tick(SAVE_EVERY_MS + 5_000); // A save that's late: what it hasn't saved yet was UAT too.
      back(0); // Back while it still runs: all of it was UAT.
      expect(time.aways()).toEqual([]);
      time.stopUat();
      back(30 * MIN);
      expect(only().leftMs).toBe(30 * MIN);
      time.startUat(OTHER); // Testing GRN-43 from where it left off doesn't change what was away.
      expect(only().leftMs).toBe(30 * MIN);
    });

    it("doesn't count more later: time away counted joins nothing across a gap", () => {
      onIssue();
      const before = minutes()!;
      time.setViewing(null, true); // Leaves for the Time page, then the desk.
      back(12 * MIN);
      time.countAway(only().id, ISSUE.id, 5);
      expect(minutes()).toBe(before + 5);
      // Into Pip's chat 8 minutes after the 5 counted: still just those 5, not the gap too.
      tick(MIN);
      look(pip.id);
      expect(minutes()).toBe(before + 5);
    });

    it("isn't fooled by the app changing the view by itself while the person is away", () => {
      onIssue();
      tick(30 * MIN);
      time.setViewing(majordomo.id, true); // Pip archived: its chat falls back to the majordomo's.
      expect(time.aways()).toEqual([]);
      back(15 * MIN);
      expect(only()).toMatchObject({ startAt: now - 45 * MIN, endAt: now });
    });

    it('stops asking after "Not work", even after a restart; unanswered, it asks again', () => {
      onIssue();
      back(20 * MIN);
      const first = only();
      back(20 * MIN);
      expect(time.aways().map((a) => a.id)[0]).toBe(first.id); // Oldest first.
      time.close();
      time = new TimeKeeper({ repos, agents, hub, now: () => now });
      expect(time.aways()).toHaveLength(2);
      time.dismissAway(first.id);
      time.close();
      time = new TimeKeeper({ repos, agents, hub, now: () => now });
      expect(time.aways()).toHaveLength(1);
      expect(time.aways()[0]?.id).not.toBe(first.id);
    });

    it('on an issue done just before leaving, counting it is rework, logged on its own', async () => {
      onIssue();
      await time.done(ISSUE.id, 'majordomo');
      expect(time.list()).toEqual([]);
      back(25 * MIN);
      // Suggested from before it was done: what the person was on when they left.
      expect(offer()).toMatchObject({ suggested: true, maxMs: 25 * MIN, minutes: [5, 10, 15] });
      time.countAway(only().id, ISSUE.id, 15);
      expect(minutes()).toBe(15);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.25 }]);
    });

    it('splits time away across midnight onto each day', async () => {
      now = new Date(2026, 11, 3, 23, 50).getTime();
      onIssue();
      back(30 * MIN);
      time.countAway(only().id, ISSUE.id);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entries()[0]?.days).toEqual([
        { date: '2026-12-03', hours: 0.17 },
        { date: '2026-12-04', hours: 0.33 },
      ]);
    });

    it('tells the window', () => {
      onIssue();
      const seen: number[] = [];
      const off = hub.subscribe((e) => e.type === 'time-changed' && seen.push(e.away.length));
      back(20 * MIN);
      time.dismissAway(time.aways()[0]!.id);
      off();
      expect(seen).toEqual([1, 0]);
    });
  });
});

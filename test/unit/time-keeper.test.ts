import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { TimeKeeper, type MessageAbout } from '../../src/core/time/time-keeper';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import type { AgentStatus } from '../../src/shared/agent-events';
import {
  AWAY_MAX_MS,
  SAVE_EVERY_MS,
  UAT_MAX_MS,
  uatEnd,
  type Agent,
  type ChatMessage,
  type IssueRef,
  type MessageBody,
  type Panel,
} from '../../src/shared/models';
import { FAKE_PROMPTS, FAKE_REVIEWER, FAKE_SERVER, FakeEngine } from '../fakes/fake-engine';
import { PROMPTS } from '../fakes/scripts';

/** Made and started, as on the app's own data folder (app.ts). */
function startTime(deps: ConstructorParameters<typeof TimeKeeper>[0]): TimeKeeper {
  const made = new TimeKeeper(deps);
  made.start();
  return made;
}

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
  /** The clock moves a millisecond each time it's read. */
  let running: boolean;
  const clock = () => (running ? now++ : now);
  let turnEnd: Array<Parameters<AgentManager['onTurnEnd']>[0]>;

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
  /** The majordomo's reply ends (its messages here are published, not sent). */
  const replied = () => turnEnd.forEach((f) => f(majordomo.id, 'success'));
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
      now: clock,
    });
    majordomo = agents.ensureLead();
    pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    now = new Date(2026, 11, 3, 10).getTime();
    running = false;
    turnEnd = [];
    const onTurnEnd = agents.onTurnEnd.bind(agents);
    agents.onTurnEnd = (listener) => {
      turnEnd.push(listener);
      onTurnEnd(listener);
    };
    time = startTime({ repos, agents, hub, now: clock });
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
    time.personActive();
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
    time.setViewing(majordomo.id, true); // Another chat.
    time.personActive();
    tick(5 * MIN);
    time.personActive();
    time.setViewing(pip.id, false); // Pip's chat, but another window in front.
    tick(11 * MIN);
    time.personActive();
    expect(minutes()).toBe(0);
    time.setViewing(pip.id, true);
    time.personActive();
    tick(5 * MIN);
    time.personActive();
    expect(minutes()).toBe(5);
  });

  it("an issue waits on the person until the majordomo has their word on it; reading meanwhile isn't its time yet", () => {
    time.waitsOnPerson(ISSUE);
    time.setViewing(majordomo.id, true);
    time.personActive();
    tick(4 * MIN);
    time.personActive();
    expect(time.list()[0]?.waiting).toBe(true);
    expect(minutes()).toBe(0);
    time.about(ISSUE);
    expect(time.list()[0]?.waiting).toBe(false);
  });

  it("counts the person's messages to an agent for its issue", async () => {
    task(pip, ISSUE);
    status(pip, 'thinking');
    status(pip, 'idle');
    time.setViewing(majordomo.id, true);
    time.personActive();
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
    const moss = repos.agents.create({ roomId: pip.roomId, name: 'Moss', engine: 'claude' });
    task(moss, OTHER);
    status(moss, 'thinking');
    tick(10 * MIN);
    status(moss, 'idle');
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

  it('done twice at once logs once, though it looks for servers in between', async () => {
    task(pip, ISSUE);
    await agents.send(pip.id, FAKE_PROMPTS.background);
    await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
    tick(30 * MIN);
    const said = await Promise.all([time.done(ISSUE.id, 'person'), time.done(ISSUE.id, 'majordomo')]);
    expect(said[0]).toMatch(/0\.5 h/);
    expect(said[1]).toMatch(/nothing to log/);
    expect(repos.issueTime.entries()).toHaveLength(1);
  });

  it('counts the person’s answer from Needs-you toward its decision’s issue, from when they wrote it', () => {
    const answer = (decisionId: string, queuedAt: number) => {
      const message = repos.messages.add(majordomo.id, {
        type: 'user',
        text: 'Plan B',
        queuedAt,
      });
      repos.links.add(message.id, 'answers', { decisionId });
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
    expect(time.list().some((t) => t.waiting)).toBe(false);
    replied();
    expect(minutes()).toBe(4);
    // One about no issue counts toward none.
    answer(loose.id, now);
    replied();
    expect(time.list().map((t) => t.issue.id)).toEqual([ISSUE.id]);
    expect(minutes()).toBe(4);
  });

  it('counts the person’s message to the majordomo from when they wrote it, not when it got its turn', () => {
    time.setViewing(majordomo.id, true);
    time.personActive();
    const start = now;
    tick(8 * MIN);
    const message = repos.messages.add(majordomo.id, {
      type: 'user',
      text: 'The header',
      queuedAt: start + 3 * MIN,
    });
    hub.publish({ type: 'message', message });
    time.saysAbout({ issues: [ISSUE], clients: [], none: false });
    replied();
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
    time.saysAbout({ issues: [ISSUE], clients: [], none: false }); // The majordomo, still on that message.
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

  describe('servers', () => {
    const waitsOn = async (prompt: string) => {
      task(pip, ISSUE);
      await agents.send(pip.id, prompt);
      await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
      return engine.sessions.at(-1)!;
    };
    const HELD = { id: 'call-1', description: 'npm run dev', command: 'npm run dev' };

    it('come off from when they started listening, so a slow build before that counts', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      const start = now;
      tick(20 * MIN);
      time.save(); // Counted so far, as nothing tells it apart yet.
      session.servers.set(FAKE_SERVER.id, start + 12 * MIN);
      tick(5 * MIN);
      expect(minutes()).toBe(25);
      await agents.checkServing(pip.id);
      expect(repos.agents.get(pip.id)?.status).toBe('idle');
      expect(minutes()).toBe(12);
      tick(60 * MIN);
      expect(minutes()).toBe(12);
      expect(time.list()[0]?.growing).toBe(false);
    });

    it('come off from the last check that found none, where the machine can’t say since when', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      tick(30 * MIN);
      await agents.checkServing(pip.id);
      tick(5 * MIN);
      session.servers.set(FAKE_SERVER.id, 0);
      await agents.checkServing(pip.id);
      expect(minutes()).toBe(30);
    });

    it('take nothing off while other work beside them was waited on', async () => {
      const session = await waitsOn(FAKE_PROMPTS.serverAndReviewer);
      const start = now;
      tick(15 * MIN);
      session.servers.set(FAKE_SERVER.id, start + MIN);
      await agents.checkServing(pip.id);
      expect(minutes()).toBe(15);
      tick(15 * MIN);
      expect(minutes()).toBe(30);
      session.finishBackground({ wake: false });
      await until(() => repos.agents.get(pip.id)?.status === 'idle');
      tick(15 * MIN);
      expect(minutes()).toBe(30);
    });

    it('take nothing off the agent’s own work, nor another agent’s', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      const start = now;
      tick(15 * MIN);
      status(pip, 'editing'); // A turn of its own, the server still running.
      tick(15 * MIN);
      status(pip, 'waiting_background');
      tick(15 * MIN);
      session.servers.set(FAKE_SERVER.id, start);
      await agents.checkServing(pip.id);
      expect(minutes()).toBe(15);
    });

    it('holding a turn open stop counting, and the turn counts again once it goes on', async () => {
      task(pip, ISSUE);
      await agents.send(pip.id, PROMPTS.long);
      await until(() => repos.agents.get(pip.id)?.status === 'thinking');
      const session = engine.sessions.at(-1)!;
      session.holding([HELD]);
      await until(() => agents.turnDoes(pip.id) === 'waits');
      const start = now;
      tick(40 * MIN);
      expect(minutes()).toBe(40); // A long command is work.
      session.servers.set(HELD.id, start + 3 * MIN);
      await agents.checkServing(pip.id);
      expect(agents.turnDoes(pip.id)).toBe(null);
      expect(minutes()).toBe(3);
      tick(40 * MIN);
      expect(minutes()).toBe(3);
      session.holding([]);
      await until(() => agents.turnDoes(pip.id) === 'works');
      tick(5 * MIN);
      expect(minutes()).toBe(8);
    });

    it('that held a turn stay servers when moved to the background', async () => {
      task(pip, ISSUE);
      await agents.send(pip.id, PROMPTS.long);
      await until(() => repos.agents.get(pip.id)?.status === 'thinking');
      const session = engine.sessions.at(-1)!;
      session.holding([HELD]);
      await until(() => agents.turnDoes(pip.id) === 'waits');
      session.servers.set(HELD.id, 0);
      await agents.checkServing(pip.id);
      session.runInBackground([{ ...HELD, id: 'task-1', heldAs: HELD.id }]);
      session.holding([]);
      await until(() => agents.backgroundTasks(pip.id).length === 1 && agents.turnDoes(pip.id) === 'works');
      expect(agents.isServer(pip.id, 'task-1')).toBe(true);
      expect(agents.awaitedBackground(pip.id)).toEqual([]);
    });

    it('a background subagent sits on stop counting, though the task stays open for it', async () => {
      task(pip, ISSUE);
      await agents.send(pip.id, FAKE_PROMPTS.background);
      await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
      const session = engine.sessions.at(-1)!;
      const start = now;
      tick(10 * MIN);
      session.runInBackground([{ ...FAKE_REVIEWER, waitsOn: [HELD] }]);
      await until(() => Boolean(agents.backgroundTasks(pip.id)[0]?.waitsOn));
      tick(10 * MIN);
      expect(minutes()).toBe(20); // A long command is work.
      session.servers.set(HELD.id, start + 12 * MIN);
      await agents.checkServing(pip.id);
      expect(minutes()).toBe(12);
      expect(time.list()[0]?.growing).toBe(false);
      expect(agents.isWaiting(pip.id)).toBe(true);
      tick(10 * MIN);
      expect(minutes()).toBe(12);
      // Its command was cut off: it goes on.
      session.runInBackground([FAKE_REVIEWER]);
      await until(() => agents.backgroundWorks(pip.id));
      expect(time.list()[0]?.growing).toBe(true);
      tick(20 * MIN);
      expect(minutes()).toBe(32);
    });

    it('leave nothing behind, however the clock moves while they’re taken off', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      tick(20 * MIN);
      time.save();
      const rows = () =>
        repos.db.prepare('SELECT COUNT(*) FROM issue_time WHERE waiting_agent IS NOT NULL').pluck().get();
      expect(rows()).toBe(1);
      session.servers.set(FAKE_SERVER.id, 0);
      running = true;
      await agents.checkServing(pip.id);
      running = false;
      expect(rows()).toBe(0);
    });

    it('are looked for as the issue is done, before its time is logged', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      const start = now;
      tick(60 * MIN);
      session.servers.set(FAKE_SERVER.id, start + 30 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entries()[0]?.days).toMatchObject([{ hours: 0.5 }]);
      tick(60 * MIN);
      expect(time.list()).toEqual([]); // Nor does the server open it again.
    });

    it('found after the issue was done leave its logged time, and don’t keep it open', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      tick(60 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      tick(20 * MIN);
      expect(minutes()).toBe(20); // Rework, as far as anyone can tell.
      session.servers.set(FAKE_SERVER.id, 0);
      await agents.checkServing(pip.id);
      expect(repos.issueTime.entries()[0]?.days).toMatchObject([{ hours: 1 }]);
      expect(time.list()).toEqual([]);
    });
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
    const t2 = startTime({ repos, agents, hub, now: () => now, onDone: (i) => done.push(i.id) });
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
    time.personActive();
    tick(5 * MIN);
    time.personActive();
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

  describe("where the person's time goes", () => {
    /** They keep using the app for `min` minutes, with this in front of them. */
    const use = (
      min: number,
      agent: Agent | null = majordomo,
      panel: Panel | null = null,
      room = pip.roomId,
    ) => {
      time.setViewing(panel ? null : (agent?.id ?? null), true, panel, panel === 'room' ? room : null);
      time.personActive();
      for (let i = 0; i < min; i++) {
        tick(MIN);
        time.save(); // As the app does every minute.
        time.personActive();
      }
    };
    /** Their message reaches the majordomo now; `at`: when they wrote it, if it waited. */
    const say = (text: string, at = now, { answering }: { answering?: string } = {}) => {
      const message = repos.messages.add(majordomo.id, { type: 'user', text, queuedAt: at });
      if (answering) repos.links.add(message.id, 'answers', { decisionId: answering });
      hub.publish({ type: 'message', message });
      return message.id;
    };
    const about = (what: Partial<MessageAbout>) =>
      time.saysAbout({ issues: [], clients: [], none: false, ...what });
    const business = (client: string | null = null) =>
      (time.own().business.find((b) => b.client === client)?.ms ?? 0) / MIN;
    const held = () => time.own().heldMs / MIN;
    const unplaced = () => time.own().unplaced.map((u) => [u.text, u.ms / MIN]);
    const person = (id = ISSUE.id) =>
      (
        repos.db
          .prepare(
            "SELECT COALESCE(SUM(end_at - start_at), 0) AS ms FROM issue_time WHERE issue_id = ? AND source = 'person'",
          )
          .get(id) as { ms: number }
      ).ms / MIN;
    /** Every minute of theirs, wherever it is, as it's billed (no agent works here): open, logged and on no issue. */
    const everywhere = () => {
      const { business, unplaced, heldMs } = time.own();
      const off = [...business, ...unplaced].reduce((t, x) => t + x.ms, heldMs) / MIN;
      const open = time.list().reduce((t, i) => t + (minutes(i.issue.id) ?? 0), 0);
      const logged = time.history().entries.flatMap((e) => e.days);
      return Math.round(off + open + logged.reduce((t, d) => t + d.hours * 60, 0));
    };

    it("reading, then a message: all of it goes to the issue it's about, and to no other that waits", () => {
      time.waitsOnPerson(ISSUE);
      time.waitsOnPerson(OTHER);
      use(7);
      use(3, null, 'room'); // A room's page, read before the same message.
      use(2);
      expect(held()).toBe(12);
      say('The header looks right.');
      about({ issues: [ISSUE] });
      replied();
      expect([person(ISSUE.id), person(OTHER.id), held()]).toEqual([12, 0, 0]);
      expect(time.list().find((t) => t.issue.id === OTHER.id)?.waiting).toBe(true);
    });

    it("reading a thread counts as the majordomo's chat: held for the message that follows", () => {
      use(5, null, 'thread');
      use(2);
      expect(held()).toBe(7);
      say('Ship the header.');
      about({ issues: [ISSUE] });
      replied();
      expect([person(ISSUE.id), held()]).toEqual([7, 0]);
    });

    it('one about several issues and a client shares the time evenly', () => {
      use(12);
      say('Both, and the client call.');
      about({ issues: [ISSUE, OTHER] });
      about({ clients: ['Moonbeam Pickles'] }); // Named in a second call: it adds up.
      replied();
      expect([person(ISSUE.id), person(OTHER.id), business('Moonbeam Pickles')]).toEqual([4, 4, 4]);
    });

    it("one about a client and no issue is that client's Business Operations; about neither, their own", () => {
      use(6);
      say('When does Moonbeam Pickles renew?');
      about({ clients: ['Moonbeam Pickles'] });
      replied();
      use(4);
      say('And theirs again');
      about({ clients: ['moonbeam pickles '] }); // Written differently: still the one client.
      replied();
      use(3);
      say('What time is it?');
      about({ none: true });
      replied();
      expect(time.own().business).toEqual([
        { client: 'Moonbeam Pickles', ms: 10 * MIN },
        { client: null, ms: 3 * MIN },
      ]);
      expect(time.list()).toEqual([]);
    });

    it("what the majordomo says replaces what its reply did; unsaid, that's what counts", () => {
      use(5);
      say('Go ahead.');
      time.about(OTHER); // It handed out work on GRN-43.
      about({ issues: [ISSUE] });
      replied();
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([5, 0]);
      use(5);
      say('Go ahead.');
      time.about(OTHER);
      replied();
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([5, 5]);
    });

    it('unsaid, the issues it names (that the app knows) count; else it stays unplaced until one of them places it', () => {
      repos.issueTime.upsertIssue(ISSUE);
      use(5);
      say('GRN-42 and UTF-8 both look off');
      replied();
      expect(person()).toBe(5);
      use(4);
      const id = say('Hm, the other thing?');
      replied();
      use(2);
      const second = say('And this?');
      replied();
      expect(unplaced()).toEqual([
        ['Hm, the other thing?', 4],
        ['And this?', 2],
      ]);
      about({ clients: ['Moonbeam Pickles'], messageId: id }); // The majordomo, later.
      time.place(second, { issueId: ISSUE.id }); // The person, on the Time page.
      expect(unplaced()).toEqual([]);
      expect([business('Moonbeam Pickles'), person()]).toEqual([4, 7]);
      expect(() => time.place(second, { client: null })).toThrow(/placed already/);
      expect(() => time.place(id, { issueId: 'NOPE-1' })).toThrow(/No issue/);
      expect(() => about({ none: true, messageId: id })).toThrow(/no time left/);
      expect(() => about({})).toThrow(/say none/);
    });

    it('messages in a row each get the time up to when they were written', () => {
      use(3);
      const first = now;
      say('One');
      about({ issues: [ISSUE] });
      use(4); // Writing the next while the first is replied to.
      replied();
      expect([person(ISSUE.id), held()]).toEqual([3, 4]);
      const second = now;
      use(5); // It waited 5 minutes for its turn.
      say('Two', second);
      about({ issues: [OTHER] });
      replied();
      expect([person(ISSUE.id), person(OTHER.id), held()]).toEqual([3, 4, 5]);
      expect(second - first).toBe(4 * MIN);
    });

    it("time up to a message still in the majordomo's queue is left for it", async () => {
      // The queue is on the machine's clock, not the test's: kept level with it here.
      vi.useFakeTimers({ toFake: ['Date'], now });
      onTestFinished(() => void vi.useRealTimers());
      task(pip, OTHER);
      await agents.send(majordomo.id, PROMPTS.long);
      await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
      use(5);
      vi.setSystemTime(now);
      const queued = agents.send(majordomo.id, 'About GRN-42').catch(() => undefined);
      await until(() => agents.queued(majordomo.id).length === 1);
      const before = person(OTHER.id);
      await agents.send(pip.id, 'Keep going.');
      expect(person(OTHER.id) - before).toBe(0);
      expect(held()).toBe(5);
      agents.unqueue(majordomo.id, agents.queued(majordomo.id)[0]!.id);
      await queued;
      await agents.interrupt(majordomo.id);
    });

    it('a message that never went leaves its time for what they do next', () => {
      use(5);
      const id = say('Hello?');
      hub.publish({
        type: 'message',
        message: {
          ...repos.messages.get(id)!,
          body: { type: 'note', text: 'Not sent', unsent: { reason: 'Not signed in' } },
        },
      });
      expect(held()).toBe(5);
      time.respondTo([ISSUE.id]); // No issue the app knows: left waiting.
      expect(held()).toBe(5);
      time.about(ISSUE);
      time.respondTo([ISSUE.id]);
      expect([held(), person()]).toEqual([0, 5]);
    });

    it("an agent's chat with an issue open is that issue's, with no response needed; a done one's isn't", async () => {
      task(pip, ISSUE);
      status(pip, 'thinking');
      status(pip, 'idle');
      use(5, pip);
      expect([person(), held()]).toEqual([5, 0]);
      await time.done(ISSUE.id, 'majordomo');
      use(4, pip);
      expect([person(), held()]).toEqual([5, 4]);
      expect(time.list()).toEqual([]);
      await agents.send(pip.id, 'One more change.'); // That's rework, with the reading before it.
      expect(person()).toBe(9);
      expect(minutes()).toBeGreaterThanOrEqual(4);
    });

    it('the Time page and Settings are their own Business Operations; the rest waits', () => {
      use(4, null, 'time');
      use(3, null, 'settings');
      use(2, null, 'needs-you');
      expect([business(), held()]).toEqual([7, 2]);
    });

    it('answers and clicks are responses: a permission, a card, a question that names its issues', () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(3);
      time.respondToAgent(pip.id);
      expect(person()).toBe(3);
      use(2);
      const card = repos.needsYou.add(pip.id, { kind: 'done', summary: 'Built it' });
      time.respondToCard(card.id);
      expect(person()).toBe(5);
      use(4);
      const asked = repos.needsYou.add(majordomo.id, {
        kind: 'question',
        question: 'Which?',
        issues: [ISSUE, OTHER],
      });
      time.respondToQuestion(asked.id);
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([7, 2]);
      // About a room's spare agents, not their last issue: it waits for what's next.
      use(1);
      const crew = repos.needsYou.add(pip.id, {
        kind: 'crew',
        room: { id: 'r', name: 'Garden' },
        agentIds: [pip.id],
      });
      time.respondToCard(crew.id);
      time.respondToCard('gone');
      expect(held()).toBe(1);
    });

    it('answering a question about a done issue that waits on it counts there, and it waits no more', async () => {
      time.about(ISSUE);
      use(2);
      await time.done(ISSUE.id, 'person');
      const before = person();
      time.waitsOnPerson(ISSUE); // Say, it asked whether to deploy it too.
      use(4);
      const asked = repos.needsYou.add(majordomo.id, {
        kind: 'question',
        question: 'Deploy?',
        issues: [ISSUE],
      });
      time.respondToQuestion(asked.id);
      expect([person() - before, held()]).toEqual([4, 0]);
      expect(time.list()).toMatchObject([{ issue: { id: ISSUE.id }, waiting: false }]);
    });

    it('a question that names no issue: the majordomo says, or closes its decision with the answer', () => {
      const card = repos.messages.add(majordomo.id, {
        type: 'tool',
        toolUseId: 't',
        tool: 'ask_papa',
        input: { question: 'Plan A or B?' },
        startedAt: now,
      });
      const ask = (messageId?: string) =>
        repos.needsYou.add(majordomo.id, {
          kind: 'question',
          question: 'Plan A or B?',
          ...(messageId ? { messageId } : {}),
        });
      say('Plan it');
      use(6);
      const asked = ask(card.id);
      time.respondToQuestion(asked.id);
      const answer: ChatMessage = { ...card, id: asked.id, body: { type: 'user', text: 'B' } };
      time.decided(answer, [ISSUE]);
      replied();
      expect(person()).toBe(6);
      // Unsaid, it's listed by its question.
      say('Next');
      use(2);
      time.respondToQuestion(ask(card.id).id);
      replied();
      expect(unplaced()).toEqual([['Plan A or B?', 2]]);
      // With no card, it goes with the message being replied to.
      say('More');
      use(3);
      time.respondToQuestion(ask().id);
      about({ clients: ['Moonbeam Pickles'] });
      replied();
      expect(business('Moonbeam Pickles')).toBe(3);
    });

    it("closing decisions places the earlier message they were settled with, if it's still unplaced", () => {
      use(6);
      const id = say('Yes to both');
      replied();
      expect(unplaced()).toEqual([['Yes to both', 6]]);
      time.decided(repos.messages.get(id)!, [ISSUE, OTHER]);
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([3, 3]);
      time.decided(repos.messages.get(id)!, [ISSUE]); // Nothing left: nothing counted twice.
      expect(person(ISSUE.id)).toBe(3);
    });

    it('the Done button claims what they read before it; the majordomo closing it, the message it is replying to', async () => {
      time.about(ISSUE);
      use(6);
      await time.done(ISSUE.id, 'person');
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.1 }]);
      time.about(OTHER);
      use(12);
      say('Ship it');
      expect(await time.done(OTHER.id, 'majordomo')).toMatch(/0\.2 h/);
      replied();
      expect(time.list()).toEqual([]);
      // It said the message was about something else: that isn't logged with this one.
      use(6);
      say('Moonbeam Pickles renewed. Also ship GRN-42');
      about({ clients: ['Moonbeam Pickles'] });
      expect(await time.done(ISSUE.id, 'majordomo')).toMatch(/nothing to log/);
      replied();
      expect(business('Moonbeam Pickles')).toBe(6);
    });

    it("a click on a done issue isn't rework, but starting its queued work or UAT is", async () => {
      time.about(ISSUE);
      await time.done(ISSUE.id, 'majordomo');
      use(3);
      time.respondTo([ISSUE.id]);
      expect([time.list().length, held()]).toEqual([0, 3]);
      time.respondTo([ISSUE.id], { rework: true });
      expect([minutes(), held()]).toEqual([3, 0]);
    });

    it('time with the UAT timer running is the timer’s, wherever they look', () => {
      use(2);
      time.startUat(ISSUE); // A response itself.
      use(10, null, 'settings');
      use(5);
      time.stopUat();
      use(1);
      expect([person(), time.list()[0]?.uatMs, business(), held()]).toEqual([2, 15 * MIN, 0, 1]);
    });

    it('time between two UAT runs counts only where they spent it', () => {
      task(pip, OTHER);
      time.about(OTHER);
      time.startUat(ISSUE);
      use(5, null, 'settings');
      time.stopUat();
      use(7, pip);
      time.startUat(ISSUE);
      use(5, null, 'settings');
      expect([minutes(), minutes(OTHER.id)]).toEqual([10, 7]); // The timer still running.
      time.stopUat();
      expect([minutes(), minutes(OTHER.id)]).toEqual([10, 7]);
      expect(time.list().find((t) => t.issue.id === ISSUE.id)?.uatMs).toBe(10 * MIN);
      expect(time.history().today.hours).toBe(0.29); // 17 minutes, each issue's rounded.
    });

    it('left unanswered, it goes to what they last responded to if still open, else their own', async () => {
      time.about(ISSUE);
      use(2);
      time.respondTo([ISSUE.id]);
      use(5);
      tick(30 * MIN);
      time.personActive();
      expect([person(), held()]).toEqual([7, 0]);
      await time.done(ISSUE.id, 'majordomo');
      use(4);
      tick(30 * MIN);
      time.personActive();
      expect([person(), business()]).toEqual([7, 4]);
    });

    describe('left unanswered, it goes by where they read it', () => {
      const leave = () => {
        tick(30 * MIN);
        time.personActive();
      };
      /** They read here for a minute, and respond about the issue. */
      const respond = (issue: IssueRef, ...where: [(Agent | null)?, (Panel | null)?, string?]) => {
        time.about(issue);
        use(1, ...where);
        time.respondTo([issue.id]);
      };

      it('each room’s page, Needs-you and the majordomo’s chat to what they last responded to there', () => {
        respond(ISSUE, null, 'room', 'a');
        respond(OTHER, null, 'needs-you');
        use(5, null, 'room', 'a');
        use(3, null, 'needs-you');
        use(2, null, 'room', 'b'); // Never responded to anything there,
        use(4); // nor here.
        leave();
        expect([person(ISSUE.id), person(OTHER.id), business(), held()]).toEqual([6, 4, 6, 0]);
        say('GRN-42 looks right'); // In the majordomo's chat.
        about({ issues: [ISSUE] });
        replied();
        use(7);
        leave();
        expect(person(ISSUE.id)).toBe(13);
      });

      it('but a response still claims all they read before it, wherever that was', () => {
        respond(ISSUE, null, 'room', 'a');
        use(5, null, 'room', 'a');
        respond(OTHER, null, 'needs-you');
        leave();
        expect([person(ISSUE.id), person(OTHER.id)]).toEqual([1, 6]);
      });

      it('a message counts as a response where they wrote it, and in the majordomo’s chat', () => {
        use(1, null, 'needs-you');
        say('Yes');
        about({ issues: [ISSUE] });
        replied();
        use(2, null, 'needs-you');
        use(3);
        leave();
        expect([person(), business()]).toEqual([6, 0]);
      });

      it('one that waited in the queue, where they were when they wrote it', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now });
        onTestFinished(() => void vi.useRealTimers());
        await agents.send(majordomo.id, PROMPTS.long);
        await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
        use(1, null, 'room', 'a');
        vi.setSystemTime(now);
        const wrote = now;
        const queued = agents.send(majordomo.id, 'About GRN-42').catch(() => undefined);
        await until(() => agents.queued(majordomo.id).length === 1);
        tick(MIN); // Still on that page a while.
        use(2, null, 'room', 'b');
        agents.unqueue(majordomo.id, agents.queued(majordomo.id)[0]!.id);
        await queued;
        replied(); // To the first.
        say('About GRN-42', wrote);
        about({ issues: [ISSUE] });
        replied();
        use(3, null, 'room', 'a');
        use(4, null, 'room', 'b');
        leave();
        expect([person(), business()]).toEqual([5, 6]);
        await agents.interrupt(majordomo.id);
      });

      it('after a message still in the queue as they leave, to what that turns out to be about', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now });
        onTestFinished(() => void vi.useRealTimers());
        respond(OTHER, null, 'room', 'a');
        respond(OTHER, null, 'needs-you');
        await agents.send(majordomo.id, PROMPTS.long);
        await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
        replied(); // To the first, for the time kept.
        use(1, null, 'room', 'a');
        vi.setSystemTime(now);
        const wrote = now;
        const queued = agents.send(majordomo.id, 'About the header').catch(() => undefined);
        await until(() => agents.queued(majordomo.id).length === 1);
        use(5, null, 'room', 'a');
        use(2); // The majordomo's chat.
        use(3, null, 'needs-you');
        leave();
        expect([person(OTHER.id), held()]).toEqual([2, 11]); // Nothing's placed on a guess.
        use(4, null, 'room', 'a');
        time.respondTo([OTHER.id]); // Doesn't take what they left, either.
        expect([person(OTHER.id), held()]).toEqual([6, 11]);
        agents.unqueue(majordomo.id, agents.queued(majordomo.id)[0]!.id);
        await queued;
        say('About the header', wrote);
        about({ issues: [ISSUE] });
        replied();
        expect([person(ISSUE.id), person(OTHER.id), held(), business()]).toEqual([8, 9, 0, 0]);
        await agents.interrupt(majordomo.id);
      });

      it('even if they quit first: what they left there is still no later response’s', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now });
        onTestFinished(() => void vi.useRealTimers());
        await agents.send(majordomo.id, PROMPTS.long);
        await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
        replied();
        respond(ISSUE, null, 'room', 'a');
        vi.setSystemTime(now);
        const queued = agents.send(majordomo.id, 'Hm').catch(() => undefined);
        await until(() => agents.queued(majordomo.id).length === 1);
        use(5, null, 'room', 'a');
        leave();
        time.close(); // As the app does, before the queue is dropped.
        agents.unqueue(majordomo.id, agents.queued(majordomo.id)[0]!.id);
        await queued;
        time = startTime({ repos, agents, hub, now: clock });
        respond(OTHER, null, 'needs-you');
        expect([person(ISSUE.id), person(OTHER.id), held()]).toEqual([6, 1, 0]);
        await agents.interrupt(majordomo.id);
      });

      it.each([
        ['while it’s replied to', false],
        ['once its reply was over', true],
      ])('nor if it joined a message that never went, found out %s', (_, over) => {
        respond(ISSUE, null, 'room', 'a');
        const id = say('Hm');
        use(5, null, 'room', 'a');
        leave(); // With the message, as far as is known.
        if (over) replied();
        const body = { type: 'note', text: 'Hm', unsent: { reason: 'Not signed in' } } as const;
        hub.publish({ type: 'message', message: { ...repos.messages.get(id)!, body } });
        respond(OTHER, null, 'needs-you');
        expect([person(ISSUE.id), person(OTHER.id), held(), unplaced()]).toEqual([6, 1, 0, []]);
      });

      it('if they take that message back instead, to what they responded to before it', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now });
        onTestFinished(() => void vi.useRealTimers());
        await agents.send(majordomo.id, PROMPTS.long);
        await until(() => repos.agents.get(majordomo.id)?.status === 'thinking');
        replied();
        respond(ISSUE, null, 'room', 'a');
        use(1, null, 'room', 'a');
        vi.setSystemTime(now);
        const queued = agents.send(majordomo.id, 'Hm').catch(() => undefined);
        await until(() => agents.queued(majordomo.id).length === 1);
        use(5, null, 'room', 'a');
        leave();
        expect([person(), held()]).toEqual([1, 6]);
        agents.unqueue(majordomo.id, agents.queued(majordomo.id)[0]!.id);
        await queued;
        use(1, null, 'room', 'a');
        expect([person(), held()]).toEqual([6, 2]); // What led to the message waits for its next version.
        await agents.interrupt(majordomo.id);
      });

      it('after a message nothing is known about yet, with that message', () => {
        use(2);
        const id = say('Hm?');
        use(1);
        leave(); // While it's replied to,
        replied();
        use(3);
        leave(); // and after.
        expect(unplaced()).toEqual([['Hm?', 6]]);
        time.place(id, { issueId: (time.about(ISSUE), ISSUE.id) });
        use(4);
        leave();
        expect([person(), business()]).toEqual([10, 0]);
      });

      it('said once its time was placed or had none, the majordomo’s word still tells what they responded to', () => {
        say('Hm?'); // Straight away: no time of its own.
        replied();
        about({ issues: [ISSUE] }); // Late.
        use(4);
        leave();
        expect([person(), unplaced()]).toEqual([4, []]);
      });

      it('a message with no time of its own, its reply cut off by a crash, still tells what they responded to', () => {
        time.about(ISSUE);
        say('GRN-42: go ahead'); // Straight away.
        const crashed = time;
        time = startTime({ repos, agents, hub, now: clock });
        crashed.close();
        use(5);
        leave();
        expect([person(), unplaced(), business()]).toEqual([5, [], 0]);
      });

      it('a message that never went, found out only once its reply was over, gives its time back too', () => {
        respond(ISSUE, null, 'room', 'a');
        use(2, null, 'room', 'a');
        const id = say('Hello?');
        replied();
        expect(unplaced()).toEqual([['Hello?', 2]]);
        const body = { type: 'note', text: 'Not sent', unsent: { reason: 'Not signed in' } } as const;
        hub.publish({ type: 'message', message: { ...repos.messages.get(id)!, body } });
        expect([unplaced(), held()]).toEqual([[], 2]);
        leave(); // Where they read it is still known.
        expect([person(), held()]).toEqual([3, 0]);
      });

      it('one that never went takes the issue it answered with it, off the others being replied to', () => {
        time.about(ISSUE);
        const d = repos.needsYou.add(majordomo.id, {
          kind: 'decision',
          room: null,
          question: 'Which plan?',
          issue: ISSUE,
        });
        use(2);
        say('Hm?');
        const id = say('Yes', now, { answering: d.id });
        const body = { type: 'note', text: 'Yes', unsent: { reason: 'Not signed in' } } as const;
        hub.publish({ type: 'message', message: { ...repos.messages.get(id)!, body } });
        replied();
        expect([person(), unplaced()]).toEqual([0, [['Hm?', 2]]]);
      });

      it('a message that never went was no response', () => {
        respond(ISSUE);
        const id = say('Hello?');
        const body = { type: 'note', text: 'Not sent', unsent: { reason: 'Not signed in' } } as const;
        hub.publish({ type: 'message', message: { ...repos.messages.get(id)!, body } });
        use(5);
        leave();
        expect(person()).toBe(6);
      });

      it('on no open issue, in a client’s room (or its agent’s chat), that client’s Business Operations', async () => {
        let client: string | null = 'Moonbeam Pickles';
        time.close();
        const start = () =>
          startTime({
            repos,
            agents,
            hub,
            now: clock,
            clientOf: (id) => (id === pip.roomId ? client : null),
          });
        time = start();
        respond(ISSUE, null, 'room');
        await time.done(ISSUE.id, 'majordomo');
        use(5, null, 'room');
        use(2, pip);
        use(3, null, 'room', 'b');
        // They quit, and Linear hasn't told the clients yet on the next start.
        time.close();
        client = null;
        time = start();
        time.setViewing(majordomo.id, true);
        leave();
        expect([business('Moonbeam Pickles'), business(), person()]).toEqual([7, 3, 1]);
      });

      it('the last response there is still known after a restart', () => {
        respond(ISSUE, null, 'needs-you');
        use(5, null, 'needs-you');
        time.close();
        time = startTime({ repos, agents, hub, now: clock });
        time.setViewing(majordomo.id, true);
        leave();
        expect([person(), business()]).toEqual([6, 0]);
      });
    });

    it('every active minute is in exactly one place', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      let active = 0;
      const spend = (min: number, ...where: [(Agent | null)?, (Panel | null)?]) => {
        use(min, ...where);
        active += min;
      };
      spend(7);
      spend(4, pip);
      say('Which first?');
      spend(3, null, 'time');
      about({ issues: [OTHER, ISSUE], clients: ['Moonbeam Pickles'] });
      replied();
      spend(6, null, 'room');
      time.startUat(OTHER);
      for (let i = 0; i < 4; i++) {
        spend(3, null, 'settings');
      }
      time.stopUat();
      spend(5);
      say('Hm');
      replied();
      spend(2);
      await time.done(ISSUE.id, 'person');
      spend(8);
      expect(everywhere()).toBe(active);
      tick(45 * MIN); // Away: not active.
      time.personActive();
      expect(everywhere()).toBe(active);
      const spans = [...repos.issueTime.personTimeIn(0, now + 1).filter(([s, e]) => e > s)].sort(
        ([a], [b]) => a - b,
      );
      for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThanOrEqual(spans[i - 1]![1]);
    });

    it('a reply a restart cut off: its message goes by what it names, and held time waits on', () => {
      repos.issueTime.upsertIssue(ISSUE);
      use(5);
      say('GRN-42 again');
      use(2);
      // The app dies without closing.
      const again = startTime({ repos, agents, hub, now: () => now });
      expect(person()).toBe(5);
      expect(again.own()).toMatchObject({ unplaced: [], heldMs: 2 * MIN });
      again.close();
    });

    describe('handed over once a day', () => {
      it('each client’s Business Operations time from before today, as they start the day', async () => {
        use(30, null, 'settings');
        use(60);
        say('About the renewal');
        about({ clients: ['Moonbeam Pickles'] });
        replied();
        use(6);
        const id = say('Hm?');
        replied();
        expect(toMajordomo()).toEqual([]); // Not yesterday's: today's isn't over.
        tick(24 * 60 * MIN);
        use(5, null, 'time');
        await until(() => toMajordomo().length === 1);
        const text = toMajordomo()[0]!.text;
        expect(text).toMatch(/- No client \(their own\): 0\.5 h on 2026-12-03/);
        expect(text).toMatch(/- Moonbeam Pickles: 1 h on 2026-12-03/);
        expect(text).toContain(`message ${id} (2026-12-03): "Hm?"`);
        expect(time.own().business).toEqual([{ client: null, ms: 5 * MIN }]); // Today's stays.
        expect(time.history()).toMatchObject({
          today: { date: '2026-12-04', hours: 0.08 },
          clients: ['Moonbeam Pickles'],
          business: [{ days: [{ client: null }, { client: 'Moonbeam Pickles' }] }],
        });
        await until(() => repos.personTime.entries()[0]?.sentAt !== null);
        // Once a day, however often they come back, or the app restarts.
        use(20, null, 'settings');
        const again = startTime({ repos, agents, hub, now: () => now });
        again.setViewing(null, true, 'time');
        again.personActive();
        again.close();
        expect(toMajordomo()).toHaveLength(1);
      });

      it('one the majordomo never got is handed over on the next start', async () => {
        repos.personTime.handOver(now, now, [{ client: null, date: '2026-12-02', hours: 0.5 }]);
        time.resendUnsent();
        await until(() => repos.personTime.entries()[0]?.sentAt !== null);
        expect(toMajordomo()[0]?.text).toMatch(/0\.5 h on 2026-12-02/);
      });

      it('asks about each unplaced message once, one whose reply ended after midnight the next day', async () => {
        const asks = () => toMajordomo().map((b) => b.text.match(/message \S+ \(/g)?.length ?? 0);
        now = new Date(2026, 11, 3, 23, 50).getTime();
        use(5);
        say('Hm?');
        replied();
        use(4);
        const late = say('And this?'); // At 23:59, and its reply takes past midnight.
        tick(6 * MIN);
        time.personActive(); // The new day: only the first is unplaced yet.
        replied();
        await until(() => toMajordomo().length === 1);
        expect(asks()).toEqual([1]);
        await until(() => repos.personTime.entries()[0]?.sentAt !== null);
        tick(24 * 60 * MIN);
        time.personActive();
        await until(() => toMajordomo().length === 2);
        expect(asks()).toEqual([1, 1]);
        expect(toMajordomo()[1]?.text).toContain(late);
        await until(() => repos.personTime.entries()[0]?.sentAt !== null);
        use(3); // Left there, it joins the last of them, which doesn't ask again.
        tick(24 * 60 * MIN);
        time.personActive();
        repos.db.exec("DELETE FROM person_time WHERE place = 'business' OR place = 'held'");
        time.personActive(); // Both still unplaced, and nothing else to hand over.
        expect(repos.personTime.entries()).toHaveLength(2);
      });

      it('a stretch across midnight is split by day', async () => {
        now = new Date(2026, 11, 3, 23, 48).getTime();
        use(24, null, 'settings');
        await until(() => toMajordomo().length === 1);
        expect(toMajordomo()[0]?.text).toMatch(/0\.2 h on 2026-12-03/);
        expect(business()).toBe(12);
      });

      it('with nothing to log or ask about, nothing is sent', () => {
        use(5, pip);
        tick(24 * 60 * MIN);
        repos.db.exec('DELETE FROM person_time');
        time.personActive();
        expect(toMajordomo()).toEqual([]);
        expect(repos.personTime.entries()).toEqual([]);
      });
    });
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
      const again = startTime({ repos, agents, hub, now: () => now });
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
      time = startTime({ repos, agents, hub, now: () => now }); // For afterEach.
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
        {
          issue: ISSUE,
          project: null,
          roomId: pip.roomId,
          loggedAt: null,
          suggested: true,
          maxMs: 25 * MIN,
          minutes: [5, 10, 15],
          countedMs: 0,
          covered: false,
        },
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

    it('asks with no issue known: one from Linear can take it', () => {
      look(null);
      back(15 * MIN);
      expect(only()).toMatchObject({ leftMs: 15 * MIN, offers: [] });
    });

    it("asks when agents' time covers every issue it knows, listing them as covered", () => {
      onIssue();
      status(pip, 'thinking'); // Pip works on GRN-42, the only issue, all the time the person is away.
      back(20 * MIN);
      status(pip, 'idle');
      expect(only()).toMatchObject({
        leftMs: 20 * MIN,
        offers: [{ issue: ISSUE, suggested: true, maxMs: 0, minutes: [], countedMs: 0, covered: true }],
      });
      expect(() => time.countAway(only().id, ISSUE.id)).toThrow(/none of that time away left/);
    });

    it("doesn't call an issue covered when the person counted all of it on another", () => {
      onIssue();
      time.waitsOnPerson(OTHER);
      back(20 * MIN);
      time.countAway(only().id, OTHER.id);
      // GRN-42 can take none now, but because the person used it, not because an agent did.
      expect(offer()).toMatchObject({ maxMs: 0, countedMs: 0, covered: false });
      expect(offer(OTHER.id)).toMatchObject({ countedMs: 20 * MIN, covered: false });
    });

    it("says what's left as what an issue no agent worked on could take", () => {
      onIssue();
      status(pip, 'thinking'); // Pip works on GRN-42, the only issue, for the first 15 minutes away.
      tick(15 * MIN);
      status(pip, 'idle');
      back(15 * MIN);
      expect(only()).toMatchObject({ leftMs: 30 * MIN, offers: [{ issue: ISSUE, maxMs: 15 * MIN }] });
      time.waitsOnPerson(OTHER); // GRN-43 can take all of it.
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 30 * MIN });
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

    it('still offers an issue that stopped being open before the answer: one of the latest', () => {
      time.waitsOnPerson(OTHER);
      look(null);
      back(15 * MIN);
      const away = only(); // Offered on GRN-43 as it's open (waiting on the person).
      repos.issueTime.setWaiting(OTHER.id, null); // It no longer is, before any answer.
      expect(only()).toMatchObject({ id: away.id, leftMs: 15 * MIN });
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 15 * MIN, loggedAt: null });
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
      look(pip.id);
      back(25 * MIN);
      const away = only();
      expect(away.offers.map((o) => [o.issue.id, o.suggested])).toEqual([
        [ISSUE.id, true],
        [OTHER.id, false],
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
      const known = { project: null, loggedAt: null, countedMs: 0, covered: false };
      expect(only().offers).toEqual([
        { ...known, issue: ISSUE, roomId: pip.roomId, suggested: true, maxMs: 15 * MIN, minutes: [5, 10] },
        { ...known, issue: OTHER, roomId: null, suggested: false, maxMs: 30 * MIN, minutes: [5, 10, 15] },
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
      time = startTime({ repos, agents, hub, now: () => now });
      expect(time.aways()).toHaveLength(2);
      time.dismissAway(first.id);
      time.close();
      time = startTime({ repos, agents, hub, now: () => now });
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

    it('asks the database as often whatever the number of issues a time away offers', () => {
      /** Statements run (not just prepared) while `fn` runs. */
      const queries = (fn: () => void) => {
        const proto = Object.getPrototypeOf(repos.db.prepare('SELECT 1')) as Record<string, unknown>;
        const kinds = ['run', 'get', 'all', 'iterate'] as const;
        const was = kinds.map((k) => proto[k] as (...a: unknown[]) => unknown);
        let n = 0;
        kinds.forEach((k, i) => {
          proto[k] = function (this: unknown, ...a: unknown[]) {
            n++;
            return was[i]!.apply(this, a);
          };
        });
        try {
          fn();
        } finally {
          kinds.forEach((k, i) => (proto[k] = was[i]));
        }
        return n;
      };
      /** `count` more issues with agents' time not logged, every tenth in flight. */
      const more = (count: number, from: number) => {
        for (let i = from; i < from + count; i++) {
          const issue = { id: `ZZ-${i}`, title: `Shed ${i}`, url: `https://linear.app/x/issue/ZZ-${i}` };
          repos.issueTime.upsertIssue(issue);
          repos.issueTime.addAgentTime(issue.id, now - 3 * 60 * MIN, now - 2 * 60 * MIN);
          if (i % 10 === 0) task(pip, issue);
        }
      };
      onIssue();
      time.startUat(ISSUE); // So the timer's time is live on one issue, as `lives` hands it out.
      more(20, 0);
      back(25 * MIN);
      expect(only().offers).toHaveLength(21);
      const few = queries(() => time.personActive());
      expect(few).toBeGreaterThan(0);
      more(29, 20);
      expect(only().offers).toHaveLength(50);
      expect(time.list()).toHaveLength(50);
      expect(queries(() => time.personActive())).toBe(few);
    });
  });

  describe('issues the person can pick (ME-205)', () => {
    const FOUND: IssueRef = {
      id: 'ZZ-7',
      title: 'Fix the jar labels',
      url: 'https://linear.app/x/issue/ZZ-7',
    };
    const pick = (id: string) => time.pickable().find((p) => p.issue.id === id);

    it('lists issues in flight with their room and project, and ones just logged as such', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      repos.issueTime.setProjects([{ id: ISSUE.id, project: 'MB: 2026-Q4' }], now);
      expect(pick(ISSUE.id)).toEqual({
        issue: ISSUE,
        project: 'MB: 2026-Q4',
        roomId: pip.roomId,
        loggedAt: null,
      });
      tick(MIN);
      await time.done(ISSUE.id, 'majordomo');
      repos.delegations.finishAllRunning('done', 'Built it');
      // Time on it now is rework, but it's still one to pick: Linear may not be there to find it.
      expect(pick(ISSUE.id)).toMatchObject({ roomId: null, loggedAt: now });
    });

    it('counts a time away on an issue only Linear found, keeping it with its project', () => {
      time.close();
      time = startTime({
        repos,
        agents,
        hub,
        now: clock,
        lookedUp: (id) => (id === FOUND.id ? { issue: FOUND, project: 'MB: 2026-Q4' } : null),
      });
      time.setViewing(null, true);
      time.personActive();
      tick(20 * MIN);
      time.personActive();
      const away = time.aways()[0]!;
      expect(away.offers).toEqual([]);
      expect(time.awayOffer(away.id, FOUND.id)).toMatchObject({
        issue: FOUND,
        maxMs: 20 * MIN,
        countedMs: 0,
      });
      expect(repos.issueTime.issue(FOUND.id)).toBeUndefined(); // Asking isn't counting.
      // Nor is placing time that can't be placed.
      expect(() => time.place('no-such-message', { issueId: FOUND.id })).toThrow(/placed already/);
      expect(repos.issueTime.issue(FOUND.id)).toBeUndefined();
      time.countAway(away.id, FOUND.id, 5);
      expect(repos.issueTime.issue(FOUND.id)).toMatchObject({ id: FOUND.id, project: 'MB: 2026-Q4' });
      expect(time.aways()[0]?.offers).toEqual([
        expect.objectContaining({ issue: FOUND, project: 'MB: 2026-Q4', countedMs: 5 * MIN }),
      ]);
      expect(() => time.awayOffer(away.id, 'ZZ-8')).toThrow(/look it up in Linear again/);
      expect(() => time.countAway(away.id, 'ZZ-8')).toThrow(/look it up in Linear again/);
    });
  });
});

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, rebillWith, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { TimeKeeper, takeOffs, type MessageAbout } from '../../src/core/time/time-keeper';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { IDLE_MS } from '../../src/core/time/spans';
import type { AgentStatus } from '../../src/shared/agent-events';
import {
  AWAY_MAX_MS,
  SAVE_EVERY_MS,
  UAT_MAX_MS,
  uatEnd,
  type Agent,
  type IssueRef,
  type MessageBody,
  type Panel,
} from '../../src/shared/models';
import type { AskPayload } from '../../src/shared/threads';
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
  /** The person at the desk for the next `min` minutes, hands on nothing: agents' minutes then bill (desk time). */
  const atDesk = (min: number) => repos.personTime.add([[now, now + min * MIN]], { place: 'desk' });
  const status = (agent: Agent, s: AgentStatus) =>
    hub.publish({ type: 'agent-event', agentId: agent.id, event: { kind: 'status', status: s } });
  const minutes = (id = ISSUE.id) => {
    const t = time.list().find((x) => x.issue.id === id);
    return t ? (t.handsOnMs + t.deskMs + t.adjustMs) / MIN : undefined;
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
  /** An ask of `who`'s in the issue's thread, else in a thread about none. */
  const askOf = (
    who: Agent,
    issue: IssueRef | null,
    payload: AskPayload = { kind: 'question', question: 'Which?' },
  ) => {
    const thread = issue
      ? repos.threads.forIssue(issue)
      : repos.threads.create({ title: 'Loose', roomId: null });
    return repos.asks.add(who.id, thread.id, payload);
  };
  const answers = (messageId: string, askId: string) =>
    repos.threadLinks.add({ messageId, role: 'answers', threadId: null, askId, under: null, part: null });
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

  /**
   * The majordomo's Done, then the person's next input, in the majordomo's
   * chat, which logs it (logHeld): what the majordomo is sent to log.
   */
  const logs = async (issueId: string) => {
    const had = toMajordomo().length;
    await time.done(issueId, 'majordomo');
    time.setViewing(majordomo.id, true);
    time.personActive();
    const text = () =>
      toMajordomo()
        .slice(had)
        .find((m) => m.text.includes(`${issueId} `))?.text;
    await until(() => text() !== undefined);
    return text()!;
  };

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
    atDesk(60);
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

  it('a task without an issue keeps no time; agents on different issues at once share each minute evenly', () => {
    atDesk(20);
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
    expect(minutes(ISSUE.id)).toBe(5);
    expect(minutes(OTHER.id)).toBe(5);
  });

  it('adds and takes off time by hand, never below nothing', () => {
    atDesk(10);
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

  it('when done, hands the majordomo a new entry for its month; rework later is an entry of its own', async () => {
    atDesk(90);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(90 * MIN);
    status(pip, 'idle');
    const text = await logs(ISSUE.id);
    expect(text).toMatch(
      /GRN-42 "Build header" \(https:\/\/linear\.app\/x\/issue\/GRN-42\): a new entry of 1\.5 h on 2026-12-03/,
    );
    expect(time.list()).toEqual([]);
    // Looking back at Pip's chat isn't rework.
    time.setViewing(pip.id, true);
    tick(MIN);
    time.personActive();
    expect(time.list()).toEqual([]);

    // Rework the next day. Its Harvest entry isn't known, so it's a new one.
    tick(24 * 60 * MIN);
    atDesk(30);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    expect(minutes()).toBe(30);
    expect(await logs(ISSUE.id)).toMatch(/a new entry of 0\.5 h on 2026-12-04/);
  });

  it('rework in a month whose Harvest entry is known goes onto that entry', async () => {
    atDesk(90);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(90 * MIN);
    status(pip, 'idle');
    await logs(ISSUE.id);
    repos.issueTime.setHarvestIds(repos.issueTime.entries()[0]!.id, [{ line: 1, harvestId: 'H-1' }]);
    tick(24 * 60 * MIN);
    atDesk(30);
    status(pip, 'thinking');
    tick(30 * MIN);
    status(pip, 'idle');
    const text = await logs(ISSUE.id);
    expect(text).toMatch(/1\. GRN-42 .*: update Harvest entry H-1 by \+0\.5 h, if it isn't invoiced/);
    expect(text.match(/H-1/g)).toHaveLength(1);
  });

  it('done after a month’s end: a line for each month, the earlier on its last day worked', async () => {
    now = new Date(2026, 10, 30, 23).getTime();
    atDesk(120);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(120 * MIN);
    status(pip, 'idle');
    tick(60 * MIN);
    const text = await logs(ISSUE.id);
    expect(text).toMatch(
      /1\. GRN-42 .*: a new entry of 1 h on 2026-11-30\.\n2\. GRN-42 .*: a new entry of 1 h on 2026-12-01\./,
    );
    expect(repos.issueTime.entries()[0]?.days).toEqual([
      { date: '2026-11-30', hours: 1 },
      { date: '2026-12-01', hours: 1 },
    ]);
  });

  it('a worked morning: agents bill at the desk, split evenly, then fade once the person leaves', () => {
    const moss = repos.agents.create({ roomId: pip.roomId, name: 'Moss', engine: 'claude' });
    atDesk(60);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(30 * MIN);
    task(moss, OTHER);
    status(moss, 'thinking');
    tick(60 * MIN);
    status(moss, 'idle');
    tick(60 * MIN);
    status(pip, 'idle');
    // GRN-42: 30 alone + 15 of 30 shared + 7.5 of the 15-minute tail. GRN-43: 15 + 7.5. Nothing after the tail.
    expect([minutes(ISSUE.id), minutes(OTHER.id)]).toEqual([52.5, 22.5]);
  });

  it('bills nothing at the desk with no agent running, nor for an issue only waiting on the person', () => {
    task(pip, ISSUE);
    time.waitsOnPerson(OTHER);
    atDesk(30);
    tick(30 * MIN);
    expect(minutes(ISSUE.id) ?? 0).toBe(0);
    expect(time.list().find((t) => t.issue.id === OTHER.id)).toMatchObject({
      waiting: true,
      handsOnMs: 0,
      deskMs: 0,
    });
    // The total isn't sent beside its parts: the window adds them (issue-clock issueMs).
    expect(Object.keys(time.list()[0]!)).not.toContain('trackedMs');
  });

  it("a running agent's share is how fast desk time bills now, split across the issues agents run on", () => {
    const moss = repos.agents.create({ roomId: pip.roomId, name: 'Moss', engine: 'claude' });
    const share = (id: string) => time.list().find((t) => t.issue.id === id)?.share;
    atDesk(60);
    task(pip, ISSUE);
    status(pip, 'thinking');
    expect(share(ISSUE.id)).toBe(1);
    task(moss, OTHER);
    status(moss, 'thinking');
    tick(20 * MIN);
    expect([share(ISSUE.id), share(OTHER.id)]).toEqual([0.5, 0.5]);
    tick(55 * MIN); // 15 minutes into the tail after the desk time ends: half the rate.
    expect([share(ISSUE.id), share(OTHER.id)]).toEqual([0.25, 0.25]);
    tick(15 * MIN); // Away past the tail: nothing bills.
    expect([share(ISSUE.id), share(OTHER.id)]).toEqual([0, 0]);
    status(moss, 'idle');
    status(pip, 'idle');
  });

  it("an agent's desk time doesn't grow while the UAT timer runs: the person is hands-on", () => {
    const row = (id: string) => time.list().find((t) => t.issue.id === id);
    atDesk(60);
    task(pip, ISSUE);
    status(pip, 'thinking');
    time.waitsOnPerson(OTHER);
    time.startUat(OTHER);
    for (let t = 0; t < 5 * MIN; t += SAVE_EVERY_MS) {
      tick(SAVE_EVERY_MS);
      time.save(); // As the app saves the timer while it runs.
    }
    expect(row(ISSUE.id)).toMatchObject({ share: 0, working: true });
    time.stopUat();
    expect(row(ISSUE.id)).toMatchObject({ share: 1, working: true });
    status(pip, 'idle');
  });

  it('an agent at work is shown at work, though the person is away past the tail and nothing bills', () => {
    atDesk(60);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(95 * MIN); // The hour at the desk, then past the half-hour tail.
    expect(time.list().find((t) => t.issue.id === ISSUE.id)).toMatchObject({ share: 0, working: true });
    status(pip, 'idle');
  });

  it("from the person's Done button, tells the majordomo to close it in Linear and log it", async () => {
    atDesk(30);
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
    atDesk(30);
    task(pip, ISSUE);
    status(pip, 'thinking');
    tick(20 * MIN);
    expect(await logs(ISSUE.id)).toMatch(/0\.33 h/);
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
    atDesk(60);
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

  it('done in flight with no time kept: an entry, and it says none was kept', async () => {
    task(pip, ISSUE);
    time.about(ISSUE);
    expect(await time.done(ISSUE.id, 'person')).toMatch(
      /No time was kept for it, so there's nothing to log\.$/,
    );
    expect(repos.issueTime.entries()).toHaveLength(1);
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
      answers(message.id, decisionId);
      hub.publish({ type: 'message', message });
    };
    const start = now;
    time.waitsOnPerson(ISSUE);
    time.setViewing(majordomo.id, true);
    time.personActive();
    const about = askOf(majordomo, ISSUE);
    const loose = askOf(majordomo, null, { kind: 'question', question: 'Day off?' });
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
    time.saysAbout({ issues: [ISSUE], clients: [] });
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
    time.saysAbout({ issues: [ISSUE], clients: [] }); // The majordomo, still on that message.
    expect(time.list()).toEqual([]);
  });

  it('counts a worker’s background work until it ends, however long, and stopping it ends the count', async () => {
    task(pip, ISSUE);
    await agents.send(pip.id, FAKE_PROMPTS.background);
    await until(() => repos.agents.get(pip.id)?.status === 'waiting_background');
    atDesk(125);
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
      atDesk(120);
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

    it('come off a logged issue’s share too: its run then bills those minutes alone', async () => {
      const session = await waitsOn(FAKE_PROMPTS.server);
      const start = now;
      tick(20 * MIN);
      time.save();
      // Another issue's agent ran then too, and it's logged with half of those minutes.
      repos.issueTime.upsertIssue(OTHER);
      repos.issueTime.addAgentTime(OTHER.id, start, now);
      repos.issueTime.complete(OTHER.id, now, []);
      const deskOn = (id: string) => (time.list().find((i) => i.issue.id === id)?.deskMs ?? 0) / MIN;
      expect(deskOn(OTHER.id)).toBe(0);
      session.servers.set(FAKE_SERVER.id, start);
      await agents.checkServing(pip.id);
      expect([minutes(), deskOn(OTHER.id)]).toEqual([0, 10]);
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
      atDesk(120);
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
      atDesk(120);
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
    // Pip finishes GRN-42 while the majordomo is busy with something else.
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
    atDesk(45);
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
    // Done, and held for their next input: it shows, as not handed over yet.
    const entry = { issue: ISSUE, days: [{ date: '2026-12-03', hours: 0.5 }] };
    expect(h.entries).toEqual([expect.objectContaining({ ...entry, held: true, sentAt: null })]);
    time.setViewing(majordomo.id, true);
    time.personActive();
    await until(() => time.history().entries[0]?.sentAt != null);
    expect(time.history().entries).toEqual([expect.objectContaining({ ...entry, held: false })]);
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
    // Whose Done it was isn't kept: it might have been the majordomo's.
    expect(toMajordomo()[0]?.text).toMatch(/^GRN-42 "Build header" was marked done in the app, /);
  });

  it("rework whose month's first entry isn't reported yet goes onto it, found by its notes: not a second entry", async () => {
    repos.issueTime.upsertIssue(ISSUE);
    repos.issueTime.complete(ISSUE.id, now, [{ date: '2026-12-03', hours: 0.5 }]);
    tick(MIN);
    repos.issueTime.complete(ISSUE.id, now, [{ date: '2026-12-04', hours: 0.2 }]);
    time.resendUnsent();
    await until(() => repos.issueTime.unsent().length === 0);
    const [first, rework] = toMajordomo().map((m) => m.text);
    expect(first).toMatch(/\n1\. GRN-42 .*: a new entry of 0\.5 h on 2026-12-03\.\n/);
    expect(rework).toMatch(
      /\n1\. GRN-42 .*: update its Harvest entry for 2026-12 \(find it by its notes\) by \+0\.2 h, if it isn't invoiced \(is_invoiced in Harvest\); if it is, or there's none, a new entry of 0\.2 h on 2026-12-04\.\n/,
    );
  });

  it("hands over only the lines not on Harvest already: a line the December correction put there isn't logged twice", async () => {
    repos.issueTime.upsertIssue(ISSUE);
    repos.issueTime.complete(ISSUE.id, now, [
      { date: '2026-11-30', hours: 0.5 },
      { date: '2026-12-03', hours: 0.4, harvestId: 'H-7' },
    ]);
    time.resendUnsent();
    await until(() => repos.issueTime.unsent().length === 0);
    const text = toMajordomo()[0]?.text ?? '';
    expect(text).toMatch(/\n1\. GRN-42 .*: a new entry of 0\.5 h on 2026-11-30\.\n/);
    expect(text).not.toMatch(/0\.4 h|\n2\. /);
    // With every line on Harvest, nothing.
    repos.issueTime.complete(ISSUE.id, now, [{ date: '2026-12-05', hours: 0.2, harvestId: 'H-8' }]);
    time.resendUnsent();
    await until(() => repos.issueTime.unsent().length === 0);
    expect(toMajordomo()[1]?.text).toMatch(/Its time is on Harvest already, so there's nothing to log\.$/);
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
      if (answering) answers(message.id, answering);
      hub.publish({ type: 'message', message });
      return message.id;
    };
    const about = (what: Partial<MessageAbout>) => time.saysAbout({ issues: [], clients: [], ...what });
    const business = (client: string | null = null) =>
      (time.own().business.find((b) => b.client === client)?.ms ?? 0) / MIN;
    const held = () => time.own().heldMs / MIN;
    /** Present on no issue: desk time, which the Time tab doesn't list. */
    const loose = () =>
      (repos.db
        .prepare("SELECT COALESCE(SUM(end_at - start_at), 0) FROM person_time WHERE place = 'loose'")
        .pluck()
        .get() as number) / MIN;
    const unplaced = () => time.own().unplaced.map((u) => [u.text, u.ms / MIN]);
    const person = (id = ISSUE.id) =>
      (
        repos.db
          .prepare(
            "SELECT COALESCE(SUM(end_at - start_at), 0) AS ms FROM issue_time WHERE issue_id = ? AND source = 'person'",
          )
          .get(id) as { ms: number }
      ).ms / MIN;
    /** Every minute of theirs, wherever it is (no agent works here): open, logged and on no issue. */
    const everywhere = () => {
      const { business, unplaced, heldMs } = time.own();
      const off = [...business, ...unplaced].reduce((t, x) => t + x.ms, heldMs) / MIN + loose();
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
      expect(time.own().business).toEqual([{ client: 'Moonbeam Pickles', ms: 10 * MIN }]);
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
      expect(() => about({ clients: ['Moonbeam Pickles'], messageId: id })).toThrow(/no time left/);
      expect(() => about({})).toThrow(/Name the issues/);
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

    it('the Time page and Settings are desk time, on no issue; the rest waits', () => {
      use(4, null, 'time');
      use(3, null, 'settings');
      use(2, null, 'needs-you');
      expect([loose(), business(), held()]).toEqual([7, 0, 2]);
    });

    /** They read the thread for `min` minutes. */
    const inThread = (min: number, threadId: string) => {
      time.setViewing(null, true, 'thread', null, threadId);
      time.personActive();
      for (let i = 0; i < min; i++) {
        tick(MIN);
        time.save();
        time.personActive();
      }
    };
    const onThread = (threadId: string) =>
      (repos.personTime.onThreads().find((t) => t.threadId === threadId)?.spans ?? []).reduce(
        (t, [a, b]) => t + b - a,
        0,
      ) / MIN;

    it('a thread on no issue holds its time, which moves onto the issue it gets', () => {
      const thread = repos.threads.create({ title: 'New labels', roomId: pip.roomId });
      inThread(6, thread.id);
      use(1); // Out of it, so its time is counted.
      expect([onThread(thread.id), person(OTHER.id), business()]).toEqual([6, 0, 0]);
      repos.threads.setIssue(thread.id, OTHER);
      expect([onThread(thread.id), person(OTHER.id)]).toEqual([0, 6]);
    });

    it("an answer to the majordomo's ask in a thread on no issue is held there, as one written in it", () => {
      const ask = askOf(majordomo, null);
      use(5);
      say('The blue one.', now, { answering: ask.id });
      replied();
      expect([onThread(ask.threadId), held(), loose()]).toEqual([5, 0, 0]);
      repos.threads.setIssue(ask.threadId, OTHER);
      expect([onThread(ask.threadId), person(OTHER.id)]).toEqual([0, 5]);
    });

    it("time in a thread merged into its issue's, still open by its old id, goes on the issue", () => {
      repos.threads.forIssue(OTHER);
      const thread = repos.threads.create({ title: 'New labels', roomId: pip.roomId });
      inThread(2, thread.id);
      repos.threads.setIssue(thread.id, OTHER);
      inThread(5, thread.id);
      use(1);
      expect([onThread(thread.id), person(OTHER.id), loose()]).toEqual([0, 7, 0]);
    });

    describe('with an agent running meanwhile, its time bills no agent while held', () => {
      const deskOn = (id: string) => (time.list().find((i) => i.issue.id === id)?.deskMs ?? 0) / MIN;
      const heldInThread = () => {
        task(pip, ISSUE);
        status(pip, 'thinking');
        const thread = repos.threads.create({ title: 'New labels', roomId: pip.roomId });
        inThread(6, thread.id);
        status(pip, 'idle');
        use(1, null, 'time');
        expect([onThread(thread.id), deskOn(ISSUE.id)]).toEqual([6, 0]);
        return thread;
      };

      it('it goes on the issue the thread gets, all of it', () => {
        const thread = heldInThread();
        repos.threads.setIssue(thread.id, OTHER);
        expect([onThread(thread.id), person(OTHER.id), deskOn(ISSUE.id)]).toEqual([0, 6, 0]);
      });

      it('with none by the next day, it never gets one: desk time, split among the runs then', () => {
        const thread = heldInThread();
        tick(24 * 60 * MIN);
        time.personActive();
        expect([onThread(thread.id), loose(), deskOn(ISSUE.id)]).toEqual([0, 7, 6]);
        repos.threads.setIssue(thread.id, OTHER);
        expect(person(OTHER.id)).toBe(0);
      });

      it('given a done issue, its time is desk time on nothing: what logged runs bill of it then is rework', async () => {
        const thread = heldInThread();
        await time.done(ISSUE.id, 'majordomo');
        repos.issueTime.upsertIssue(OTHER);
        repos.issueTime.complete(OTHER.id, now, []); // Done before.
        repos.threads.setIssue(thread.id, OTHER);
        expect([onThread(thread.id), person(OTHER.id), deskOn(ISSUE.id)]).toEqual([0, 0, 6]);
      });

      it('logged by the majordomo while they were here, what counting their minutes then changes bills once (QQ-1 at 10:08, an input at 10:09)', async () => {
        const billed = () =>
          repos.issueTime
            .entriesOf(ISSUE.id)
            .reduce((t, e) => t + e.days.reduce((u, d) => u + d.hours * 60, 0), 0) + deskOn(ISSUE.id);
        use(1, null, 'time'); // Up to 10:00.
        task(pip, ISSUE);
        status(pip, 'thinking');
        time.setViewing(majordomo.id, true);
        for (let i = 0; i < 8; i++) {
          tick(MIN);
          time.save();
        }
        status(pip, 'idle');
        // 10:08: their minutes since 10:00 are counted first (held for their next message), so no run bills them.
        await time.done(ISSUE.id, 'majordomo');
        expect(Math.round(billed())).toBe(0);
        tick(MIN);
        time.personActive(); // 10:09: they were here; the rest bills nothing more.
        expect(Math.round(billed())).toBe(0);
        tick(IDLE_MS + MIN);
        time.personActive(); // Gone: it was present on no issue after all, so Pip's 8 minutes bill.
        expect(Math.round(billed())).toBe(8);
      });

      it('logged before entries kept their desk time, what they billed is taken as what their runs bill now, less rework since (migration 037)', async () => {
        use(1, null, 'time');
        task(pip, ISSUE);
        status(pip, 'thinking');
        use(8, null, 'time'); // Here throughout, on no issue: Pip's run is desk time.
        status(pip, 'idle');
        await time.done(ISSUE.id, 'majordomo');
        tick(MIN);
        time.personActive(); // Rework: held, so the run bills nothing then.
        const desk = () =>
          JSON.parse(
            repos.db.prepare('SELECT desk_json FROM issue_entries').pluck().get() as string,
          ) as Record<string, number>;
        const logged = desk();
        expect(Object.values(logged)[0]).toBeGreaterThan(6 * MIN);
        repos.db.exec("UPDATE issue_entries SET desk_json = '{}'");
        repos.issueTime.backfillLoggedDesk();
        expect(desk()).toEqual(logged);
      });

      it('with the issue logged meanwhile, what its run bills of it then is rework', async () => {
        const thread = heldInThread();
        await time.done(ISSUE.id, 'majordomo');
        expect(deskOn(ISSUE.id)).toBe(0);
        tick(24 * 60 * MIN);
        time.personActive();
        expect([onThread(thread.id), deskOn(ISSUE.id)]).toEqual([0, 6]);
      });
    });

    it("a thread tagged bill_client is its room's client's Business Operations from then on", () => {
      time.close();
      time = startTime({
        repos,
        agents,
        hub,
        now: clock,
        clientOf: (id) => (id === pip.roomId ? 'Moonbeam Pickles' : null),
      });
      const thread = repos.threads.create({ title: 'Invoice call', roomId: pip.roomId });
      inThread(3, thread.id);
      repos.threads.setBillClient(thread.id, true);
      inThread(5, thread.id);
      use(1);
      // Its 3 from before the tag wait for an issue still.
      expect([onThread(thread.id), business('Moonbeam Pickles')]).toEqual([3, 5]);
    });

    it("a room's crew thread gets no issue: its time is desk time, and the room can still be removed", () => {
      const yard = repos.rooms.create({ name: 'Yard', kind: 'repo', path: join(dir, 'yard') });
      const crew = repos.threads.forCrew(yard.id);
      inThread(4, crew.id);
      use(1);
      expect([onThread(crew.id), loose()]).toEqual([0, 4]);
      // No time is held on it, so its row can go with the room.
      expect(() => repos.rooms.remove(yard.id)).not.toThrow();
      expect(repos.threads.get(crew.id)).toBeUndefined();
      expect(loose()).toBe(4);
    });

    it("a thread's time that moves onto a done issue is desk time, and doesn't open it again", async () => {
      repos.issueTime.upsertIssue(ISSUE);
      repos.issueTime.addPersonTime(ISSUE.id, [[now - 10 * MIN, now - 5 * MIN]]);
      await time.done(ISSUE.id, 'majordomo');
      expect(time.list()).toEqual([]);
      const thread = repos.threads.create({ title: 'Header follow-up', roomId: pip.roomId });
      inThread(6, thread.id);
      use(1);
      expect([onThread(thread.id), loose()]).toEqual([6, 0]);
      repos.threads.setIssue(thread.id, ISSUE);
      expect([onThread(thread.id), loose(), person(ISSUE.id)]).toEqual([0, 6, 5]);
      expect(time.list()).toEqual([]);
      // An open issue still takes a thread's time.
      time.waitsOnPerson(OTHER);
      const next = repos.threads.create({ title: 'Footer', roomId: pip.roomId });
      inThread(3, next.id);
      use(1);
      repos.threads.setIssue(next.id, OTHER);
      expect([onThread(next.id), loose(), person(OTHER.id)]).toEqual([0, 6, 3]);
    });

    it("an answer to a worker's ask counts once, and doesn't open a done issue again as rework", async () => {
      /** Their answer, sent to Pip from the ask's card. */
      const answer = (askId: string) => {
        const message = repos.messages.add(pip.id, { type: 'user', text: 'Yes', queuedAt: now });
        answers(message.id, askId);
        hub.publish({ type: 'message', message });
      };
      task(pip, ISSUE);
      time.about(ISSUE);
      use(4);
      const ask = askOf(pip, ISSUE);
      answer(ask.id);
      time.respondToAsk(ask, 'answer');
      expect([person(), held()]).toEqual([4, 0]);

      await time.done(ISSUE.id, 'majordomo');
      use(3);
      const later = askOf(pip, ISSUE, { kind: 'question', question: 'Tidy the branch?' });
      answer(later.id);
      time.respondToAsk(later, 'answer');
      expect(time.list()).toEqual([]);
      expect(held()).toBe(3);
      // A message of its own to Pip is new work on it: rework.
      await agents.send(pip.id, 'And the footer too.');
      expect(minutes()).toBe(3);
    });

    it("answers and clicks are responses: a permission, an agent's ask, one about an issue", () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(3);
      time.respondToAgent(pip.id);
      expect(person()).toBe(3);
      // In a thread about none: its agent's issue.
      use(2);
      time.respondToAsk(askOf(pip, null), 'answer');
      expect(person()).toBe(5);
      // Its thread's issue, the majordomo's dismissed (no message goes).
      use(4);
      time.respondToAsk(askOf(majordomo, OTHER), 'dismiss');
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([5, 4]);
      // About a room's spare agents, not their last issue: it waits for what's next.
      use(1);
      time.respondToAsk(askOf(pip, null, { kind: 'crew', agentIds: [pip.id] }), 'dismiss');
      expect(held()).toBe(1);
      // An answer to the majordomo's goes as the person's message, counted as it's written.
      use(2);
      time.respondToAsk(askOf(majordomo, OTHER), 'answer');
      expect([person(OTHER.id), held()]).toEqual([4, 3]);
    });

    it('answering a question about a done issue that waits on it counts there, and it waits no more', async () => {
      time.about(ISSUE);
      use(2);
      await time.done(ISSUE.id, 'person');
      const before = person();
      time.waitsOnPerson(ISSUE); // Say, it asked whether to deploy it too.
      use(4);
      time.respondToAsk(askOf(pip, ISSUE, { kind: 'question', question: 'Deploy?' }), 'answer');
      expect([person() - before, held()]).toEqual([4, 0]);
      expect(time.list()).toMatchObject([{ issue: { id: ISSUE.id }, waiting: false }]);
    });

    it("an answer to the majordomo's ask about no issue: the majordomo says, placing or settling with it", () => {
      const ask = () => askOf(majordomo, null, { kind: 'question', question: 'Plan A or B?' });
      use(6);
      const asked = ask();
      const id = say('B', now, { answering: asked.id });
      time.respondToAsk(asked, 'answer');
      about({ issues: [ISSUE], messageId: id });
      replied();
      expect(person()).toBe(6);
      // Unsaid, it waits in the ask's thread, as one written there does.
      use(2);
      const loose = ask();
      say('A', now, { answering: loose.id });
      replied();
      expect([onThread(loose.threadId), unplaced()]).toEqual([2, []]);
      // Or the majordomo says what it was about.
      use(3);
      say('Either', now, { answering: ask().id });
      about({ clients: ['Moonbeam Pickles'] });
      replied();
      expect(business('Moonbeam Pickles')).toBe(3);
    });

    it("settling asks with an earlier message places it, if it's still unplaced", () => {
      use(6);
      const id = say('Yes to both');
      replied();
      expect(unplaced()).toEqual([['Yes to both', 6]]);
      about({ issues: [ISSUE, OTHER], messageId: id });
      expect([person(ISSUE.id), person(OTHER.id)]).toEqual([3, 3]);
      // Nothing left: refused, and nothing counted twice.
      expect(() => about({ issues: [ISSUE], messageId: id })).toThrow(/no time left/);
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
      await time.done(OTHER.id, 'majordomo');
      replied();
      expect(time.list()).toEqual([]);
      // Held for their next input, which logs it with the 12 minutes.
      use(6);
      await until(() => toMajordomo().some((m) => /GRN-43 .*0\.2 h/s.test(m.text)));
      // It said the message was about something else: that isn't logged with this one.
      say('Moonbeam Pickles renewed. Also ship GRN-42');
      about({ clients: ['Moonbeam Pickles'] });
      expect(await time.done(ISSUE.id, 'majordomo')).toMatch(/nothing to log/);
      replied();
      expect(business('Moonbeam Pickles')).toBe(6);
    });

    it('the majordomo closing it while they read its chat waits for their next input, which says the rest was theirs: logged once, with it all', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      tick(5 * MIN); // Reading Pip's chat, no input.
      const had = toMajordomo().length;
      await time.done(ISSUE.id, 'majordomo');
      // Done, but not handed over to log: what the 5 were isn't known yet.
      expect(time.list()).toEqual([]);
      expect(repos.issueTime.entriesOf(ISSUE.id)).toEqual([
        expect.objectContaining({ held: true, sentAt: null }),
      ]);
      expect(
        toMajordomo()
          .slice(had)
          .filter((m) => m.text.includes('GRN-42 ')),
      ).toEqual([]);
      // Their next input, under IDLE_MS on: the 5 were theirs, on it up to its Done, so they go in.
      tick(MIN);
      time.personActive();
      await until(() =>
        toMajordomo()
          .slice(had)
          .some((m) => m.text.includes('GRN-42 ')),
      );
      expect(repos.issueTime.entriesOf(ISSUE.id)).toEqual([
        expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.1 }] }),
      ]);
      expect(
        toMajordomo()
          .slice(had)
          .filter((m) => m.text.includes('GRN-42 ')),
      ).toHaveLength(1);
      // Nothing open again, so no rework: the minute after the Done is looking back at it.
      expect([person(), held(), time.list()]).toEqual([6, 1, []]);
    });

    it("a message about it before their next input is that input: it logs the Done once, and the message's time after it is rework", async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      tick(3 * MIN); // Reading Pip's chat, no input.
      const had = toMajordomo().length;
      await time.done(ISSUE.id, 'majordomo');
      tick(2 * MIN);
      time.setViewing(majordomo.id, true);
      say('One more thing on the header');
      about({ issues: [ISSUE] });
      replied();
      await until(() =>
        toMajordomo()
          .slice(had)
          .some((m) => m.text.includes('GRN-42 ')),
      );
      // Their 1 and the 3 up to the Done; the 2 after, writing about it, open it again.
      expect(repos.issueTime.entriesOf(ISSUE.id)).toEqual([
        expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.07 }] }),
      ]);
      expect(
        toMajordomo()
          .slice(had)
          .filter((m) => m.text.includes('GRN-42 ')),
      ).toHaveLength(1);
      expect([person(), minutes()]).toEqual([6, 2]);
    });

    it("a message about it written after the Done in the majordomo's chat: it logs once the majordomo says, with the time before the Done in it", async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1); // The majordomo's chat: held for the message that follows.
      tick(3 * MIN);
      const had = toMajordomo().length;
      await time.done(ISSUE.id, 'majordomo');
      tick(2 * MIN);
      say('The header, once more');
      await new Promise((r) => setTimeout(r, 20));
      // Not yet: what the message's time was isn't known.
      expect(repos.issueTime.entriesOf(ISSUE.id)[0]?.held).toBe(true);
      about({ issues: [ISSUE] });
      replied();
      await until(() =>
        toMajordomo()
          .slice(had)
          .some((m) => m.text.includes('GRN-42 ')),
      );
      // Its 6 minutes: the 4 up to the Done go in; the 2 after, writing about it, open it again.
      expect(repos.issueTime.entriesOf(ISSUE.id)).toEqual([
        expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.07 }] }),
      ]);
      expect(
        toMajordomo()
          .slice(had)
          .filter((m) => m.text.includes('GRN-42 ')),
      ).toHaveLength(1);
      expect([person(), minutes()]).toEqual([6, 2]);
    });

    it('the Done button logs up to when it logs, past any wait for servers: their next input in its chat finds nothing to rework', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(2, pip);
      running = true; // The clock moves while it checks the servers.
      await time.done(ISSUE.id, 'person');
      running = false;
      tick(MIN);
      time.personActive();
      expect(time.list()).toEqual([]);
      expect(held()).toBeCloseTo(1, 2); // The minute since, looking back at it.
    });

    it('its runs are logged only up to their last input: their minutes after, counted at the next, take none off with no claim (rule 8)', async () => {
      task(pip, ISSUE);
      status(pip, 'thinking');
      use(1); // In the majordomo's chat, not Pip's.
      tick(5 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      tick(MIN);
      time.personActive();
      // A take-off with no claim, kept by an invoiced entry, would bill those minutes twice.
      expect(
        repos.db
          .prepare(
            "SELECT claim, adjust_ms FROM issue_time WHERE kind = 'manual' AND source = 'agent' AND issue_id = ?",
          )
          .all(ISSUE.id),
      ).toEqual([]);
      expect(held()).toBe(7);
    });

    it("the majordomo closing it isn't their input: a time away after starts at their last one", async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      const lastInput = now;
      tick(5 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      task(pip, OTHER);
      status(pip, 'thinking'); // Something to ask about when they're back.
      tick(40 * MIN);
      time.personActive();
      expect(repos.issueTime.openAways().map((a) => a.startAt)).toEqual([lastInput]);
      // None of the gap was counted on it: they're asked about it all.
      expect(person()).toBe(1);
    });

    it('the majordomo closing it moves no time away: one is judged from their last input still', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      const lastInput = now;
      tick(8 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      task(pip, OTHER);
      status(pip, 'thinking');
      tick(29 * MIN); // 37 since their last input: away, though under IDLE_MS since the Done.
      time.personActive();
      expect(repos.issueTime.openAways().map((a) => a.startAt)).toEqual([lastInput]);
    });

    it('a message written before the majordomo closed it, arriving after, counts none of it again', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      const wrote = now + MIN / 2; // Between the renderer's reports of activity.
      tick(5 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      say('Thanks', wrote);
      tick(MIN);
      time.personActive();
      // The 6 on the issue, and the minute since.
      expect(person() + held() + unplaced().reduce((t, [, ms]) => t + (ms as number), 0)).toBe(7);
    });

    it('a crash after the majordomo closed it: their next input still counts the minutes up to it, once', async () => {
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip);
      tick(5 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      const before = time;
      time = startTime({ repos, agents, hub, now: clock });
      use(1);
      // The 6 on the issue, and the minute since: the 5 once.
      expect(person() + held()).toBe(7);
      before.close(); // Only to stop its timer: the crash was before.
    });

    it('the majordomo closing another issue confirms nothing: the gap is decided by their next input, as desk time past HANDS_ON_JOIN_MS', async () => {
      repos.issueTime.upsertIssue(OTHER);
      repos.issueTime.addPersonTime(OTHER.id, [[now - 10 * MIN, now - 5 * MIN]]);
      task(pip, ISSUE);
      time.about(ISSUE);
      use(1, pip); // Pip's chat, on ISSUE, in view from here on.
      tick(6 * MIN);
      const lastInput = now - 6 * MIN;
      await time.done(OTHER.id, 'majordomo');
      const desk = () => repos.personTime.deskIn(lastInput, now);
      expect([person(ISSUE.id), desk()]).toEqual([1, []]);
      tick(6 * MIN);
      time.personActive();
      expect([person(ISSUE.id), desk()]).toEqual([1, [[lastInput, now]]]);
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
      expect(time.history().today.hours).toBe(0.28); // 17 minutes, rounded once.
    });

    it('left unanswered, it goes to what they last responded to if still open, else it is desk time', async () => {
      time.about(ISSUE);
      use(2);
      time.respondTo([ISSUE.id]);
      use(5);
      tick(IDLE_MS + MIN);
      time.personActive();
      expect([person(), held()]).toEqual([7, 0]);
      await time.done(ISSUE.id, 'majordomo');
      use(4);
      tick(IDLE_MS + MIN);
      time.personActive();
      expect([person(), business(), loose()]).toEqual([7, 0, 4]);
    });

    describe('left unanswered, it goes by where they read it', () => {
      const leave = () => {
        tick(IDLE_MS + MIN);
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
        expect([person(ISSUE.id), person(OTHER.id), loose(), held()]).toEqual([6, 4, 6, 0]);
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
        expect([person(), loose()]).toEqual([5, 6]);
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
        const d = askOf(majordomo, ISSUE, { kind: 'question', question: 'Which plan?' });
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

      it('on no open issue, even in a client’s room (or its agent’s chat), desk time: only the majordomo’s word makes Business Operations', async () => {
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
        expect([loose(), business('Moonbeam Pickles'), business(), person()]).toEqual([10, 0, 0, 1]);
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

      it.for(['restart', 'crash'] as const)(
        'a %s loses none of the time since they last used the app',
        (how) => {
          use(3);
          const before = time;
          if (how === 'restart') before.close();
          time = startTime({ repos, agents, hub, now: clock });
          tick(2 * MIN); // Starting again, before they do anything: what they had in front of them isn't known.
          use(1);
          expect(held()).toBe(6);
          if (how === 'crash') before.close(); // Only to stop its timer: the crash was before.
        },
      );

      it.for(['restart', 'crash'] as const)(
        "after a %s, the time the app was closed isn't theirs, however short",
        (how) => {
          use(3);
          const before = time;
          if (how === 'restart') before.close();
          tick(5 * MIN); // Closed (a crash: since its last save, as use's last minute was).
          time = startTime({ repos, agents, hub, now: clock });
          use(1);
          expect(held()).toBe(4);
          if (how === 'crash') before.close(); // Only to stop its timer: the crash was before.
        },
      );

      it('their input is seen and counted together: a failure in between leaves neither', () => {
        use(2);
        const seen = repos.issueTime.lastSeen();
        const stop = rebillWith(repos.db, () => {
          throw new Error('crashed');
        });
        tick(MIN);
        expect(() => time.personActive()).toThrow('crashed');
        stop();
        expect(repos.issueTime.lastSeen()).toBe(seen);
        // The next input counts that minute as it would have.
        time.personActive();
        expect(held()).toBe(3);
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
        use(30);
        const own = say('Renew my domain');
        replied();
        time.place(own, { client: null });
        use(60);
        say('About the renewal');
        about({ clients: ['Moonbeam Pickles'] });
        replied();
        use(6);
        const id = say('Hm?');
        replied();
        expect(toMajordomo()).toEqual([]); // Not yesterday's: today's isn't over.
        tick(24 * 60 * MIN);
        use(5);
        time.place(say('And the domain'), { client: null });
        replied();
        await until(() => toMajordomo().length === 1);
        const text = toMajordomo()[0]!.text;
        expect(text).toMatch(/\d\. No client \(their own\): a new entry of 0\.5 h on 2026-12-03\./);
        expect(text).toMatch(/\d\. Moonbeam Pickles: a new entry of 1 h on 2026-12-03\./);
        expect(text).toContain(`harvest_logged with entry ${repos.personTime.entries()[0]!.id}`);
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
        repos.personTime.handOver(
          now,
          [{ client: null, before: now }],
          [{ client: null, date: '2026-12-02', hours: 0.5 }],
        );
        time.resendUnsent();
        await until(() => repos.personTime.entries()[0]?.sentAt !== null);
        expect(toMajordomo()[0]?.text).toMatch(/0\.5 h on 2026-12-02/);
      });

      it('later time in a month a client’s line was logged in goes onto its Harvest entry', async () => {
        const client = 'Moonbeam Pickles';
        const first = repos.personTime.handOver(
          now,
          [],
          [
            { client, date: '2026-12-02', hours: 0.5 },
            { client: null, date: '2026-12-02', hours: 0.25 },
          ],
        );
        repos.personTime.markSent(first.id, now);
        repos.personTime.setHarvestIds(first.id, [{ line: 1, harvestId: 'H-7' }]);
        tick(MIN);
        const next = repos.personTime.handOver(
          now,
          [],
          [
            { client, date: '2026-12-03', hours: 1 },
            { client: null, date: '2026-12-03', hours: 0.5 },
            { client, date: '2027-01-02', hours: 0.25 },
          ],
        );
        time.resendUnsent();
        await until(() => toMajordomo().length === 1);
        expect(toMajordomo()[0]?.text).toContain(
          [
            "1. Moonbeam Pickles: update Harvest entry H-7 by +1 h, if it isn't invoiced (is_invoiced in Harvest); if it is, a new entry of 1 h on 2026-12-03.",
            // Its line of the 2nd was sent but its entry never reported: it may be on Harvest.
            "2. No client (their own): update its Harvest entry for 2026-12 (find it by its notes) by +0.5 h, if it isn't invoiced (is_invoiced in Harvest); if it is, or there's none, a new entry of 0.5 h on 2026-12-03.",
            '3. Moonbeam Pickles: a new entry of 0.25 h on 2027-01-02.',
            `Then call harvest_logged with entry ${next.id} and, for each line by its number, the ID of the Harvest entry it went on (for a line taking time off, the one it came off, or with invoiced: true the one you left as it was).`,
          ].join('\n'),
        );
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

      it('a stretch across a month’s end is a line for each month, on its last day worked', async () => {
        now = new Date(2026, 10, 30, 23, 48).getTime();
        use(24);
        say('The Moonbeam Pickles invoice');
        about({ clients: ['Moonbeam Pickles'] });
        replied();
        expect(toMajordomo()).toEqual([]); // At midnight it was still held for the message.
        tick(24 * 60 * MIN);
        time.personActive();
        await until(() => toMajordomo().length === 1);
        expect(toMajordomo()[0]?.text).toMatch(
          /1\. Moonbeam Pickles: a new entry of 0\.2 h on 2026-11-30\.\n2\. Moonbeam Pickles: a new entry of 0\.2 h on 2026-12-01\./,
        );
        expect(business('Moonbeam Pickles')).toBe(0);
      });

      it('a client’s time under 0.1 h waits for more, until its month is over', async () => {
        use(4);
        say('Moss & Daughters called');
        about({ clients: ['Moss & Daughters'] });
        replied();
        tick(24 * 60 * MIN);
        time.personActive();
        expect([toMajordomo(), business('Moss & Daughters')]).toEqual([[], 4]);
        now = new Date(2027, 0, 1, 9).getTime();
        time.personActive();
        await until(() => toMajordomo().length === 1);
        expect(toMajordomo()[0]?.text).toMatch(
          /1\. Moss & Daughters: a new entry of 0\.07 h on 2026-12-03\./,
        );
        expect(business('Moss & Daughters')).toBe(0);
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

    it("done while they're away, it logs none of the UAT since their last input, not even up to another Done: they're asked", async () => {
      time.setViewing(majordomo.id, true);
      time.startUat(ISSUE);
      const lastInput = now;
      time.about(OTHER);
      run(5 * MIN);
      await time.done(OTHER.id, 'majordomo'); // Not their input: it confirms none of the 5.
      run(40 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entriesOf(ISSUE.id)[0]?.days).toEqual([]);
      tick(MIN);
      time.personActive();
      expect(time.aways()).toMatchObject([{ startAt: lastInput, testing: { issue: ISSUE, ms: 45 * MIN } }]);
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
        handsOnMs: 7 * MIN,
        deskMs: 0,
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
      time.setViewing(majordomo.id, true);
      time.startUat(ISSUE);
      run(20 * MIN);
      time.personActive(); // Here at the end: none of it waits for a time away's answer.
      await time.done(ISSUE.id, 'majordomo');
      expect(time.uat()).toBeNull();
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.33 }]);
      expect(time.list()).toEqual([]);
      tick(60 * MIN);
      time.startUat(ISSUE); // Back to test it again: rework.
      run(6 * MIN);
      expect(minutes()).toBe(6);
    });

    it("starts from an ask: its thread's issue, else the one it settles, else its agent's latest task's, else none", () => {
      expect(time.startUatFor(askOf(majordomo, OTHER).id)).toEqual(OTHER);
      expect(time.uat()?.issue).toEqual(OTHER);
      const settles = askOf(majordomo, null, {
        kind: 'question',
        question: 'Start it?',
        settle: { room: { id: 'r', name: 'Garden' }, issue: ISSUE },
      });
      time.stopUat();
      expect(time.startUatFor(settles.id)).toEqual(ISSUE);
      task(pip, OTHER);
      expect(time.startUatFor(askOf(pip, null).id)).toEqual(OTHER);
      expect(time.uat()?.issue).toEqual(OTHER);
      expect(time.startUatFor(askOf(majordomo, null).id)).toBeNull();
      expect(time.startUatFor(askOf(pip, null, { kind: 'crew', agentIds: [pip.id] }).id)).toBeNull();
      expect(time.uat()?.issue).toEqual(OTHER); // Left running: the person picks one instead.
      expect(() => time.startUatFor('missing')).toThrow(/No ask/);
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
    /** Back after `ms` away, with Pip at work on its issue all along: time an agent ran up to ask about. */
    const backFromWork = (ms: number) => {
      status(pip, 'thinking');
      back(ms);
      status(pip, 'idle');
    };
    /** The person's own minutes on the issue: Pip's desk time aside, as it bills by when they were there. */
    const own = (id = ISSUE.id) => {
      const t = time.list().find((x) => x.issue.id === id);
      return t ? (t.handsOnMs + t.adjustMs) / MIN : undefined;
    };

    it('asks after more than half an hour away, and not otherwise', () => {
      onIssue();
      back(IDLE_MS); // Exactly the idle cutoff: not away.
      expect(time.aways()).toEqual([]);
      backFromWork(40 * MIN);
      expect(only()).toMatchObject({
        startAt: now - 40 * MIN,
        endAt: now,
        awayMs: 40 * MIN,
        countMs: 40 * MIN,
        leftMs: 40 * MIN,
        testing: null,
        desk: { maxMs: 40 * MIN, countedMs: 0 },
      });
      expect(only().offers).toEqual([
        {
          issue: ISSUE,
          project: null,
          roomId: pip.roomId,
          loggedAt: null,
          suggested: true,
          maxMs: 40 * MIN,
          minutes: [5, 10, 15, 30],
          countedMs: 0,
        },
      ]);
    });

    /** Pip at work on the issue, the person gone from `minutes` after their last input, as the app saves each minute; then it crashes, and starts again `closed` later. */
    const crashAfter = (minutes: number, closed: number) => {
      onIssue();
      const left = now;
      status(pip, 'thinking');
      for (let i = 0; i < minutes; i++) {
        tick(MIN);
        time.save();
      }
      const crashed = time;
      tick(closed);
      time = startTime({ repos, agents, hub, now: clock });
      crashed.close(); // Only to stop its timer: the crash was before.
      time.setViewing(pip.id, true);
      return left;
    };

    it('leaves out the time the app was closed: crashed 40 minutes in, started again 80 later, it asks about the 41 the app was open', () => {
      const left = crashAfter(40, 80 * MIN);
      back(MIN);
      expect(only()).toMatchObject({ startAt: left, endAt: now, leftMs: 41 * MIN });
      expect(offer()).toMatchObject({ maxMs: 41 * MIN });
      time.countAway(only().id, ISSUE.id); // All it can: none of the time closed.
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([
        [left, left + 40 * MIN],
        [now - MIN, now],
      ]);
    });

    it('caps what counts by the time the app was open: closed overnight, the morning after can count', () => {
      const left = crashAfter(5, 16 * 60 * MIN);
      status(pip, 'thinking'); // At work again after the restart.
      backFromWork(40 * MIN);
      expect(only()).toMatchObject({ startAt: left, awayMs: 45 * MIN, countMs: 45 * MIN, leftMs: 45 * MIN });
      time.countAway(only().id, ISSUE.id);
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([
        [left, left + 5 * MIN],
        [now - 40 * MIN, now],
      ]);
    });

    it("with the app closed between, under half an hour open since their last input isn't a time away", () => {
      const left = crashAfter(20, 80 * MIN);
      back(MIN);
      expect(time.aways()).toEqual([]);
      // 21 minutes open with no input: desk time, up to when the app closed.
      expect(repos.personTime.deskIn(left, now)).toEqual([[left, left + 20 * MIN]]);
    });

    it('with the app closed between, inputs ten minutes or less apart in open time are hands-on, however long it was closed', () => {
      const left = crashAfter(2, 38 * MIN); // Input at 10:00, closed 10:02 to 10:40,
      back(5 * MIN); // and input at 10:45.
      expect(repos.personTime.deskIn(left, now)).toEqual([]);
      // Held, as what they had open before isn't known after the restart.
      expect(repos.personTime.held()).toEqual([[left, left + 2 * MIN]]);
    });

    it("isn't present from when the app starts until their first input: nothing showed they were there", () => {
      const left = crashAfter(2, 38 * MIN);
      const before = own() ?? 0;
      back(5 * MIN);
      expect(own() ?? 0).toBe(before);
      expect(repos.personTime.deskIn(left, now)).toEqual([]);
    });

    it('with the clock set back, when the app last ran and the person was last seen follow it: the time closed after is still left out', () => {
      onIssue();
      tick(2 * 60 * MIN); // The clock jumps ahead, they're seen and a save runs, then it's set right again.
      time.personActive();
      time.save();
      tick(-2 * 60 * MIN + MIN);
      time.save();
      expect([repos.issueTime.lastRan(), repos.issueTime.lastSeen()]).toEqual([now, now]);
      // Their next input counts from there, not once the clock is two hours on.
      const before = own()!;
      back(5 * MIN);
      expect(own()).toBe(before + 5);
      time.save();
      const ran = now;
      const left = crashAfter(0, 50 * MIN);
      expect(repos.issueTime.closedIn(left - 60 * MIN, now)).toEqual([[ran, now]]);
    });

    it("with the clock ahead while the app was closed, once it's set right that time closed doesn't take off open time as the clock reaches it", () => {
      tick(2 * 60 * MIN);
      const left = crashAfter(1, 30 * MIN);
      expect(repos.issueTime.closedIn(left, now)).toEqual([[left + MIN, now]]);
      tick(-2 * 60 * MIN);
      time.save();
      expect(repos.issueTime.closedIn(now - 60 * MIN, now + 3 * 60 * MIN)).toEqual([]);
      // Their input through the hours the clock had then counts in full, on what they had in front of them.
      const before = own()!;
      for (let i = 0; i < 30; i++) back(5 * MIN);
      expect(own()).toBe(before + 150);
    });

    it('started again with the clock ahead, once set right the time closed ends there: open time after it counts', () => {
      // Closed half an hour, but the clock starts again an hour and a half ahead.
      const left = crashAfter(1, 2 * 60 * MIN);
      tick(-90 * MIN);
      time.save();
      expect(repos.issueTime.closedIn(left, now + 2 * 60 * MIN)).toEqual([[left + MIN, now]]);
      back(5 * MIN);
      const before = own()!;
      for (let i = 0; i < 17; i++) back(5 * MIN);
      expect(own()).toBe(before + 85);
    });

    it("with no agent at work while the person was away, doesn't ask: nothing ran up time to bill", () => {
      onIssue();
      status(pip, 'thinking'); // Pip's work ends before the person leaves.
      tick(5 * MIN);
      status(pip, 'idle');
      look(pip.id);
      back(40 * MIN);
      expect(time.aways()).toEqual([]);
      look(null);
      back(AWAY_MAX_MS + 3 * 60 * MIN); // Nor after a night.
      expect(time.aways()).toEqual([]);
    });

    it('away longer than the cap, asks still, but counts at most the cap from when the person left', () => {
      expect(AWAY_MAX_MS).toBe(5 * 60 * MIN);
      onIssue();
      const before = own()!;
      backFromWork(AWAY_MAX_MS + 3 * 60 * MIN); // A night.
      const away = only();
      expect(away).toMatchObject({
        startAt: now - AWAY_MAX_MS - 3 * 60 * MIN,
        endAt: now,
        awayMs: AWAY_MAX_MS + 3 * 60 * MIN,
        countMs: AWAY_MAX_MS,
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
      expect(own()).toBe(before + AWAY_MAX_MS / MIN);
      expect(only()).toMatchObject({ leftMs: 0, offers: [{ maxMs: 0, countedMs: AWAY_MAX_MS }] });
      // Undo finds it all, as it's within the time away.
      time.uncountAway(away.id, ISSUE.id);
      expect(own()).toBe(before);
    });

    it('asks wherever the person comes back to, even with no chat open', () => {
      time.waitsOnPerson(OTHER);
      task(pip, OTHER);
      look(null);
      backFromWork(40 * MIN);
      expect(only()).toMatchObject({
        leftMs: 40 * MIN,
        offers: [{ issue: OTHER, suggested: false, maxMs: 40 * MIN }],
      });
    });

    it('with an agent at work while the person was away, "At my desk" bills its minutes then, and Undo takes it off', () => {
      onIssue();
      status(pip, 'thinking');
      back(40 * MIN);
      status(pip, 'idle');
      const away = only();
      expect(away).toMatchObject({
        leftMs: 40 * MIN,
        offers: [{ issue: ISSUE, suggested: true, maxMs: 40 * MIN }],
        desk: { maxMs: 40 * MIN, minutes: [5, 10, 15, 30], countedMs: 0 },
      });
      // Unanswered, Pip's minutes fade after the person left: half of 30 minutes.
      expect(time.list()[0]?.deskMs).toBe(15 * MIN);
      time.deskAway(away.id);
      expect(time.list()[0]?.deskMs).toBe(40 * MIN);
      expect(only()).toMatchObject({ leftMs: 0, desk: { maxMs: 0, countedMs: 40 * MIN } });
      expect(() => time.countAway(away.id, ISSUE.id)).toThrow(/none of that time away left/);
      time.undeskAway(away.id);
      expect(time.list()[0]?.deskMs).toBe(15 * MIN);
      // At the desk for the first 5, then the fade: the 35 after is more than IDLE_MS, so away.
      time.deskAway(away.id, 5);
      expect(time.list()[0]?.deskMs).toBe(20 * MIN);
      expect(only()).toMatchObject({ leftMs: 35 * MIN, desk: { countedMs: 5 * MIN } });
    });

    it('"At my desk" answered once the issue is logged bills its agent minutes then as rework, onto its Harvest entry', async () => {
      onIssue();
      backFromWork(60 * MIN);
      tick(5 * MIN);
      await logs(ISSUE.id);
      const [first] = repos.issueTime.entriesOf(ISSUE.id);
      repos.issueTime.setHarvestIds(first!.id, [{ line: 1, harvestId: 'H-1' }]);
      const deskMs = () => time.list().find((x) => x.issue.id === ISSUE.id)?.deskMs;
      expect(deskMs()).toBeUndefined();
      // The entry has the fade's 15 of Pip's 60 minutes; the person was there for all of them.
      time.deskAway(only().id);
      expect(deskMs()).toBe(45 * MIN);
      // Undone before it's logged, it's all taken back.
      time.undeskAway(only().id);
      expect(deskMs()).toBeUndefined();
      expect(only()).toMatchObject({ leftMs: 60 * MIN, desk: { countedMs: 0 } });
      time.deskAway(only().id);
      const text = await logs(ISSUE.id);
      expect(text).toMatch(/1\. GRN-42 .*: update Harvest entry H-1 by \+0\.75 h, if it isn't invoiced/);
    });

    it('"At my desk" once the issue is logged has nothing for Undo to take off: its entry billed it, so the time away is settled', async () => {
      onIssue();
      time.waitsOnPerson(OTHER);
      backFromWork(60 * MIN);
      const away = only();
      time.deskAway(away.id);
      expect(only().desk?.countedMs).toBe(60 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      const entries = repos.issueTime.entriesOf(ISSUE.id);
      expect(entries[0]!.days).toEqual([expect.objectContaining({ hours: 1 })]);
      // No Undo that would look like it does nothing, and no other issue can count it too.
      expect(time.aways()).toEqual([]);
      expect(() => time.undeskAway(away.id)).toThrow(/answered already/);
      expect(() => time.countAway(away.id, OTHER.id, 60)).toThrow(/answered already/);
      expect(repos.issueTime.entriesOf(ISSUE.id)).toEqual(entries);
    });

    it('Undo of "At my desk" with one issue logged and another still open takes it all off: the logged one shows its rework now, and neither bills more than without it', async () => {
      onIssue();
      status(pip, 'thinking');
      tick(30 * MIN);
      status(pip, 'idle');
      task(pip, OTHER);
      status(pip, 'thinking');
      back(30 * MIN);
      status(pip, 'idle');
      const away = only();
      const of = (id: string) => time.list().find((x) => x.issue.id === id);
      const [faded, otherFaded] = [of(ISSUE.id)!.deskMs, of(OTHER.id)!.deskMs];
      time.deskAway(away.id);
      await time.done(ISSUE.id, 'majordomo');
      const [entry] = repos.issueTime.entriesOf(ISSUE.id);
      expect(entry!.days).toEqual([expect.objectContaining({ hours: 0.5 })]);
      // OTHER's is open still: Undo is offered for all of it.
      expect(only().desk?.countedMs).toBe(60 * MIN);
      time.undeskAway(away.id);
      expect(repos.personTime.deskIn(away.startAt, away.endAt)).toEqual([]);
      // What ISSUE's entry billed beyond the fade shows as a line to take off, straight away.
      expect(of(ISSUE.id)?.totalMs).toBe(faded - 30 * MIN);
      expect(of(OTHER.id)?.deskMs).toBe(otherFaded);
      expect(only()).toMatchObject({ leftMs: 60 * MIN, desk: { countedMs: 0 } });
    });

    const LATER: IssueRef = { id: 'GRN-45', title: 'Footer', url: 'https://linear.app/x/issue/GRN-45' };
    it.each([
      // H-1 keeps the 15 minutes taken off it, and ISSUE's runs bill none of the time once it's LATER's:
      // ISSUE takes off the fade's 15 still on it, and LATER gives up the 15 kept.
      ['counted on another issue', (id: string) => time.countAway(id, LATER.id), -15, -15],
      // Put back by "At my desk" again, the 15 minutes kept stay on H-1 (kept_onto): ISSUE takes off all 30.
      [
        '"At my desk" again, then counted on another',
        (id: string) => {
          time.deskAway(id);
          time.undeskAway(id);
          time.countAway(id, LATER.id);
        },
        -30,
        0,
      ],
    ])(
      'Undo of "At my desk" whose take-off is kept as invoiced, then %s: the minutes the entry kept bill once',
      async (_, answer, issueDesk, laterDesk) => {
        onIssue();
        time.waitsOnPerson(LATER);
        status(pip, 'thinking');
        tick(30 * MIN);
        status(pip, 'idle');
        task(pip, OTHER);
        status(pip, 'thinking');
        back(30 * MIN);
        status(pip, 'idle');
        const away = only();
        const of = (id: string) => time.list().find((x) => x.issue.id === id);
        time.deskAway(away.id);
        await logs(ISSUE.id);
        const [entry] = repos.issueTime.entriesOf(ISSUE.id);
        expect(entry!.days).toEqual([expect.objectContaining({ hours: 0.5 })]);
        repos.issueTime.setHarvestIds(entry!.id, [{ line: 1, harvestId: 'H-1' }]);
        time.undeskAway(away.id);
        await logs(ISSUE.id);
        const taking = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        expect(taking.days).toEqual([expect.objectContaining({ hours: -0.25 })]);
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        answer(away.id);
        expect([of(ISSUE.id)?.deskMs, of(LATER.id)?.deskMs ?? 0]).toEqual([issueDesk * MIN, laterDesk * MIN]);
      },
    );

    it('Undo of "At my desk" takes back only its own rework: another time away\'s that day stays', async () => {
      onIssue();
      backFromWork(60 * MIN);
      const first = time.aways()[0]!;
      backFromWork(60 * MIN);
      const second = time.aways().find((a) => a.id !== first.id)!;
      await time.done(ISSUE.id, 'majordomo');
      const deskMs = () => time.list().find((x) => x.issue.id === ISSUE.id)?.deskMs;
      time.deskAway(first.id);
      await time.done(ISSUE.id, 'majordomo'); // The first's rework is logged.
      time.deskAway(second.id);
      expect(deskMs()).toBe(45 * MIN);
      // Its entry billed the first's: nothing left for Undo there.
      expect(time.aways().map((a) => a.id)).toEqual([second.id]);
      time.undeskAway(second.id);
      expect(deskMs()).toBeUndefined();
    });

    it('"At my desk" whose rework comes to less than a line (rounds or nets to nothing) has nothing left to log: the time away settles', async () => {
      onIssue();
      backFromWork(60 * MIN);
      await time.done(ISSUE.id, 'majordomo');
      const away = only();
      time.deskAway(away.id);
      expect(time.aways()).toHaveLength(1);
      const [date, ms] = [...repos.issueTime.deskReworkOf(away.startAt).get(ISSUE.id)!][0]!;
      // What's open of it comes to 10 s: 0.00 h, which done never logs.
      repos.issueTime.reworkDesk(ISSUE.id, date, 10_000 - ms, away.startAt, null);
      expect(time.aways()).toEqual([]);
    });

    it('"At my desk" joined to desk time either side counts, and Undo takes off, only the time away', () => {
      onIssue();
      const left = now;
      repos.personTime.add([[left - 10 * MIN, left]], { place: 'desk' }); // At the desk up to when they left.
      status(pip, 'thinking');
      back(40 * MIN);
      status(pip, 'idle');
      const away = only();
      const deskMs = () => time.list()[0]?.deskMs;
      const before = deskMs();
      time.deskAway(away.id);
      atDesk(10); // And again from when they came back: one desk row, 10 + 40 + 10.
      expect(repos.personTime.deskIn(left - 60 * MIN, now + 60 * MIN)).toEqual([
        [left - 10 * MIN, now + 10 * MIN],
      ]);
      expect(only()).toMatchObject({ leftMs: 0, desk: { countedMs: 40 * MIN } });
      time.undeskAway(away.id);
      expect(repos.personTime.deskIn(left - 60 * MIN, now + 60 * MIN).sort((a, b) => a[0] - b[0])).toEqual([
        [left - 10 * MIN, left],
        [now, now + 10 * MIN],
      ]);
      expect(only()).toMatchObject({ leftMs: 40 * MIN, desk: { countedMs: 0 } });
      expect(deskMs()).toBe(before);
    });

    it('counting all of it on one issue leaves none for another', () => {
      onIssue();
      time.waitsOnPerson(OTHER);
      backFromWork(40 * MIN);
      time.countAway(only().id, OTHER.id);
      expect(offer()).toMatchObject({ maxMs: 0, countedMs: 0 });
      expect(offer(OTHER.id)).toMatchObject({ countedMs: 40 * MIN });
    });

    describe("counted on another issue once the first's agent minutes then are logged: the claim wins", () => {
      const of = (id: string) => time.list().find((x) => x.issue.id === id);
      /** Pip's hour on ISSUE, logged with the fade's 15 minutes on Harvest entry H-1, then all of it counted on OTHER. */
      const claimed = async () => {
        onIssue();
        time.waitsOnPerson(OTHER);
        backFromWork(60 * MIN);
        const away = only();
        await logs(ISSUE.id);
        const [first] = repos.issueTime.entriesOf(ISSUE.id);
        expect(first!.days).toEqual([expect.objectContaining({ hours: 0.25 })]);
        repos.issueTime.setHarvestIds(first!.id, [{ line: 1, harvestId: 'H-1' }]);
        time.countAway(away.id, OTHER.id);
        return away;
      };
      /** ISSUE's take-off logged, and reported invoiced: H-1 was left as it was. */
      const invoiced = async () => {
        await logs(ISSUE.id);
        const taking = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        expect(taking.days).toEqual([expect.objectContaining({ hours: -0.25 })]);
        const logged = repos.issueTime.setHarvestIds(taking.id, [
          { line: 1, harvestId: 'H-1', invoiced: true },
        ]);
        expect(logged?.twiceMs.size).toBe(0);
        return taking;
      };

      it("the 15 minutes come off the first's entry, and Undo puts them back, before or after that's logged", async () => {
        const away = await claimed();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
        time.uncountAway(away.id, OTHER.id);
        expect(of(ISSUE.id)).toBeUndefined();
        time.countAway(away.id, OTHER.id);
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
        expect(await logs(ISSUE.id)).toMatch(
          /\n1\. GRN-42 .*: take 0\.25 h off Harvest entry H-1, if it isn't invoiced \(is_invoiced in Harvest\); if it is, leave it as it is and report this line as invoiced\.\n/,
        );
        time.uncountAway(away.id, OTHER.id);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        expect(await logs(ISSUE.id)).toMatch(/update Harvest entry H-1 by \+0\.25 h/);
      });

      it("Undo bills what was still to bill from before with no claim: it isn't the claim's", async () => {
        const away = await claimed();
        const [first] = repos.issueTime.entriesOf(ISSUE.id);
        // As a change to their time that didn't bill leaves it: the runs logged with it bill 5 minutes more than it says.
        const desk = JSON.parse(
          repos.db
            .prepare('SELECT desk_json FROM issue_entries WHERE id = ?')
            .pluck()
            .get(first!.id) as string,
        ) as Record<string, number>;
        const [date, ms] = Object.entries(desk)[0]!;
        repos.db
          .prepare('UPDATE issue_entries SET desk_json = ? WHERE id = ?')
          .run(JSON.stringify({ ...desk, [date]: ms - 5 * MIN }), first!.id);
        time.uncountAway(away.id, OTHER.id);
        expect(
          repos.db
            .prepare(
              "SELECT claim, adjust_ms FROM issue_time WHERE kind = 'manual' AND source = 'agent' AND issue_id = ?",
            )
            .all(ISSUE.id),
        ).toEqual([{ claim: null, adjust_ms: 5 * MIN }]);
      });

      it('"−5m" on it below 0 takes nothing off, and adds nothing', async () => {
        await claimed();
        time.adjust(ISSUE.id, -5);
        expect(of(ISSUE.id)).toMatchObject({ deskMs: -15 * MIN, adjustMs: 0, totalMs: -15 * MIN });
      });

      it("with none of it left on Harvest, the take-off isn't asked for: it stays on, and comes off the claim", async () => {
        await claimed();
        const [first] = repos.issueTime.entriesOf(ISSUE.id);
        // As takeOffs has it once H-1's 0.25 h was taken off already.
        repos.issueTime.complete(ISSUE.id, now, [
          { date: first!.days[0]!.date, hours: -0.25, invoiced: true },
        ]);
        expect(of(ISSUE.id)).toBeUndefined();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: -15 * MIN });
      });

      it('with that entry invoiced, the 15 minutes stay on it and come off the claim instead', async () => {
        await claimed();
        const taking = await invoiced();
        expect(of(ISSUE.id)).toBeUndefined();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: -15 * MIN });
        // Reported again, nothing more comes off.
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        expect(of(OTHER.id)?.deskMs).toBe(-15 * MIN);
        expect(await logs(OTHER.id)).toMatch(/a new entry of 0\.75 h/);
      });

      it('Undo once the entry was found invoiced takes the claim off whole, and the first gets none of it again', async () => {
        const away = await claimed();
        await invoiced();
        time.uncountAway(away.id, OTHER.id);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        expect(of(ISSUE.id)).toBeUndefined();
        // Counted again, the claim wins again.
        time.countAway(away.id, OTHER.id);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
      });

      it('reported invoiced by mistake, then corrected: the take-off came off, and the claim keeps all its time', async () => {
        await claimed();
        const taking = await invoiced();
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: false }]);
        expect(repos.issueTime.entriesOf(ISSUE.id).at(-1)!.days[0]).not.toHaveProperty('invoiced');
        expect(of(ISSUE.id)).toBeUndefined();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: 0 });
        expect(await logs(OTHER.id)).toMatch(/a new entry of 1 h/);
      });

      it('corrected after Undo: the 15 minutes put back, kept on the entry while it was thought invoiced, are logged again', async () => {
        const away = await claimed();
        const taking = await invoiced();
        time.uncountAway(away.id, OTHER.id);
        expect(of(ISSUE.id)).toBeUndefined();
        // Reported again without saying: as it was.
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1' }]);
        expect(of(ISSUE.id)).toBeUndefined();
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: false }]);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(15 * MIN);
        // Corrected back again, as it was.
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        expect(of(ISSUE.id)).toBeUndefined();
      });

      it('found invoiced after Undo put the 15 minutes back on a newer entry: they come off that one, and none off the claim', async () => {
        const away = await claimed();
        await logs(ISSUE.id);
        const taking = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        time.uncountAway(away.id, OTHER.id);
        await logs(ISSUE.id);
        const putBack = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        expect(putBack.days).toEqual([expect.objectContaining({ hours: 0.25 })]);
        // H-1 was invoiced, so the 15 minutes went on a new entry, and stayed on H-1 too.
        repos.issueTime.setHarvestIds(putBack.id, [{ line: 1, harvestId: 'H-2' }]);
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
        expect(await logs(ISSUE.id)).toMatch(/: take 0\.25 h off Harvest entry H-2, /);
      });

      const THIRD: IssueRef = { id: 'GRN-44', title: 'Sidebar', url: 'https://linear.app/x/issue/GRN-44' };
      /** As claimed, but the first half counted on OTHER and the rest on THIRD, then the take-off reported invoiced. */
      const claimedTwice = async () => {
        onIssue();
        time.waitsOnPerson(OTHER);
        time.waitsOnPerson(THIRD);
        backFromWork(60 * MIN);
        const away = only();
        await logs(ISSUE.id);
        const [first] = repos.issueTime.entriesOf(ISSUE.id);
        repos.issueTime.setHarvestIds(first!.id, [{ line: 1, harvestId: 'H-1' }]);
        // Its first half: the person left only then, so Pip's minutes after it bill GRN-42 more, not less.
        time.countAway(away.id, OTHER.id, 30);
        expect(of(ISSUE.id)?.deskMs).toBe(15 * MIN);
        time.countAway(away.id, THIRD.id);
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
        await invoiced();
        return away;
      };

      it('counted on two issues, only the one whose time took the 15 minutes gives them up, and its Undo takes that back', async () => {
        const away = await claimedTwice();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 30 * MIN, deskMs: 0 });
        expect(of(THIRD.id)).toMatchObject({ handsOnMs: 30 * MIN, deskMs: -15 * MIN });
        time.uncountAway(away.id, THIRD.id);
        expect(of(THIRD.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 30 * MIN, deskMs: 0 });
        // What OTHER's half bills GRN-42 more, still to log: H-1 kept the 15 minutes THIRD took.
        expect(of(ISSUE.id)?.deskMs).toBe(15 * MIN);
      });

      it('counted on two issues, Undo of the other leaves the one that took the 15 minutes taking none: it gives none up', async () => {
        const away = await claimedTwice();
        time.uncountAway(away.id, OTHER.id);
        // Counted on THIRD alone, Pip's minutes bill GRN-42 15 more than were logged, and H-1 kept the 15 minutes taken off.
        expect(of(THIRD.id)).toMatchObject({ handsOnMs: 30 * MIN, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(15 * MIN);
      });

      it('found invoiced after Undo, with the 15 minutes put back not logged yet: they stay on that entry, and nothing is left to log', async () => {
        const away = await claimed();
        await logs(ISSUE.id);
        const taking = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        time.uncountAway(away.id, OTHER.id);
        expect(of(ISSUE.id)?.deskMs).toBe(15 * MIN);
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        expect(of(ISSUE.id)).toBeUndefined();
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 0, deskMs: 0 });
        // Counted again, the claim wins again.
        time.countAway(away.id, OTHER.id);
        expect(of(OTHER.id)).toMatchObject({ handsOnMs: 60 * MIN, deskMs: 0 });
        expect(of(ISSUE.id)?.deskMs).toBe(-15 * MIN);
      });

      it("with the claim's own entry invoiced too, it's billed twice: that's reported, and not asked for again", async () => {
        await claimed();
        await logs(OTHER.id);
        const [claim] = repos.issueTime.entriesOf(OTHER.id);
        repos.issueTime.setHarvestIds(claim!.id, [{ line: 1, harvestId: 'H-9' }]);
        await invoiced();
        expect(await logs(OTHER.id)).toMatch(/: take 0\.25 h off Harvest entry H-9, /);
        const giving = repos.issueTime.entriesOf(OTHER.id).at(-1)!;
        const logged = repos.issueTime.setHarvestIds(giving.id, [
          { line: 1, harvestId: 'H-9', invoiced: true },
        ]);
        expect(logged?.twiceMs).toEqual(new Map([[1, 15 * MIN]]));
        expect(of(OTHER.id)).toBeUndefined();
        expect(of(ISSUE.id)).toBeUndefined();
      });
    });

    it('once all of it counted is logged, with none left, it closes: nothing to undo', async () => {
      onIssue();
      backFromWork(40 * MIN);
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
      backFromWork(40 * MIN);
      const away = only();
      time.countAway(away.id, ISSUE.id, 10);
      await time.done(ISSUE.id, 'majordomo');
      time.waitsOnPerson(OTHER);
      expect(only()).toMatchObject({ id: away.id, leftMs: 30 * MIN });
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 30 * MIN, countedMs: 0 });
    });

    it('still offers an issue that stopped being open before the answer: one of the latest', () => {
      time.waitsOnPerson(OTHER);
      task(pip, ISSUE);
      look(null);
      backFromWork(40 * MIN);
      const away = only(); // Offered on GRN-43 as it's open (waiting on the person).
      repos.issueTime.setWaiting(OTHER.id, null); // It no longer is, before any answer.
      expect(only()).toMatchObject({ id: away.id, leftMs: 40 * MIN });
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 40 * MIN, loggedAt: null });
    });

    it('offers only steps that leave at least a minute, so none reads like "Count all"', () => {
      onIssue();
      backFromWork(30 * MIN + 30_000); // "Count 30m" all of it: no 30m step too.
      expect(offer()).toMatchObject({ maxMs: 30 * MIN + 30_000, minutes: [5, 10, 15] });
    });

    it('counts all of it, or part of it from when the person left, and Undo takes it off', () => {
      onIssue();
      const before = own()!;
      backFromWork(40 * MIN);
      const away = only();
      time.countAway(away.id, ISSUE.id, 10);
      expect(own()).toBe(before + 10);
      expect(repos.issueTime.open(ISSUE.id).awaySpans).toEqual([[away.startAt, away.startAt + 10 * MIN]]);
      expect(time.list()[0]?.awayMs).toBe(10 * MIN);
      expect(offer()).toMatchObject({ maxMs: 30 * MIN, minutes: [5, 10, 15], countedMs: 10 * MIN });
      expect(only().leftMs).toBe(30 * MIN);
      expect(() => time.countAway(away.id, ISSUE.id, 30)).toThrow(/can't be counted/);
      time.uncountAway(away.id, ISSUE.id);
      expect(own()).toBe(before);
      expect(offer()).toMatchObject({ maxMs: 40 * MIN, countedMs: 0 });
      time.countAway(away.id, ISSUE.id);
      expect(own()).toBe(before + 40);
      // All of it counted: still asked about, so it can be undone, until the person is done with it.
      expect(only()).toMatchObject({ leftMs: 0, offers: [{ maxMs: 0, minutes: [], countedMs: 40 * MIN }] });
      expect(() => time.countAway(away.id, ISSUE.id)).toThrow(/none of that time away left/);
      time.dismissAway(away.id);
      expect(time.aways()).toEqual([]);
      expect(own()).toBe(before + 40);
      expect(() => time.uncountAway(away.id, ISSUE.id)).toThrow(/answered already/);
    });

    it("doesn't count the same minutes on two issues", () => {
      task(pip, ISSUE);
      time.waitsOnPerson(ISSUE);
      time.waitsOnPerson(OTHER);
      look(pip.id);
      backFromWork(40 * MIN);
      const away = only();
      expect(away.offers.map((o) => [o.issue.id, o.suggested])).toEqual([
        [ISSUE.id, true],
        [OTHER.id, false],
      ]);
      time.countAway(away.id, ISSUE.id, 10);
      expect(own(ISSUE.id)).toBe(10);
      expect(only().leftMs).toBe(30 * MIN);
      expect(offer(OTHER.id)).toMatchObject({ maxMs: 30 * MIN, minutes: [5, 10, 15] });
      // Its last 30 minutes count as just that: not joined to when the person left it, 10 minutes
      // before, which GRN-42 has.
      time.countAway(away.id, OTHER.id);
      expect(own(OTHER.id)).toBe(30);
      expect(own(ISSUE.id)).toBe(10);
      expect(only().leftMs).toBe(0);
      expect(offer(ISSUE.id)).toMatchObject({ maxMs: 0, countedMs: 10 * MIN });
    });

    it('offers all of it on every open issue, whatever agents ran then: their minutes bill only at the desk', () => {
      onIssue();
      time.waitsOnPerson(OTHER);
      status(pip, 'thinking'); // Pip works on GRN-42 for the first 15 minutes away.
      tick(15 * MIN);
      status(pip, 'idle');
      back(25 * MIN);
      const known = {
        project: null,
        loggedAt: null,
        countedMs: 0,
        minutes: [5, 10, 15, 30],
        maxMs: 40 * MIN,
      };
      expect(only().offers).toEqual([
        { ...known, issue: ISSUE, roomId: pip.roomId, suggested: true },
        { ...known, issue: OTHER, roomId: null, suggested: false },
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
      backFromWork(40 * MIN);
      expect(only().leftMs).toBe(40 * MIN);
      time.startUat(OTHER); // Testing GRN-43 from where it left off doesn't change what was away.
      expect(only().leftMs).toBe(40 * MIN);
    });

    describe('with the UAT timer running while they were away', () => {
      /** Testing GRN-42 for 5 minutes, then away 40 with the timer on (Pip at work all along, if `pipWorks`). */
      const testedThenAway = (pipWorks = false, comesBack = true) => {
        /** The app saves the timer as it runs, so it's known to have run all along. */
        const runs = (ms: number) => {
          for (let t = 0; t < ms; t += SAVE_EVERY_MS) {
            tick(SAVE_EVERY_MS);
            time.save();
          }
        };
        onIssue();
        if (pipWorks) status(pip, 'thinking');
        time.startUat(ISSUE);
        runs(5 * MIN);
        time.personActive();
        runs(40 * MIN);
        if (comesBack) back(0);
      };
      const uatMs = () => time.list().find((t) => t.issue.id === ISSUE.id)?.uatMs;

      it('offers no "At my desk" when no agent ran, and refuses it', () => {
        testedThenAway();
        expect(only().desk).toBeNull();
        expect(() => time.deskAway(only().id)).toThrow(/No agent ran/);
      });

      it('asks whether it was testing, and offers the same time for any other answer', () => {
        testedThenAway();
        // Any answer but "Testing" cuts the timer back, so till they say, its time is theirs to place.
        expect(only()).toMatchObject({
          leftMs: 40 * MIN,
          testing: { issue: ISSUE, ms: 40 * MIN, minutes: [5, 10, 15, 30] },
          offers: [{ issue: ISSUE, maxMs: 40 * MIN }],
        });
      });

      it('"Testing" keeps all of it, the timer running on', () => {
        testedThenAway();
        time.keepUat(only().id);
        expect(time.aways()).toEqual([]);
        expect(time.uat()).not.toBeNull();
        expect(uatMs()).toBe(45 * MIN);
      });

      it('"Testing" for some minutes keeps those, and the rest is asked about as time away', () => {
        testedThenAway();
        const away = only();
        time.keepUat(away.id, 10);
        expect(time.uat()).toBeNull();
        expect(uatMs()).toBe(15 * MIN);
        expect(only()).toMatchObject({ id: away.id, testing: null, leftMs: 30 * MIN });
        expect(() => time.keepUat(away.id)).toThrow(/didn't run/);
      });

      it.each([
        ['"Away"', (id: string) => time.dismissAway(id)],
        ['"Working on" an issue', (id: string) => time.countAway(id, OTHER.id, 5)],
      ])('%s cuts the timer back to their last input', (_, answer) => {
        time.waitsOnPerson(OTHER);
        testedThenAway();
        answer(only().id);
        expect(time.uat()).toBeNull();
        expect(uatMs()).toBe(5 * MIN);
      });

      it('"At my desk" cuts the timer back too, and bills the agent then', () => {
        testedThenAway(true);
        status(pip, 'idle');
        const away = only();
        expect(away.desk).toMatchObject({ maxMs: 40 * MIN, countedMs: 0 }); // What the button would count.
        time.deskAway(away.id);
        expect(time.uat()).toBeNull();
        expect(time.list()[0]).toMatchObject({ uatMs: 5 * MIN, deskMs: 40 * MIN });
        expect(only().desk).toMatchObject({ countedMs: 40 * MIN });
      });

      it.each([
        ['"At my desk"', (id: string) => time.deskAway(id), (id: string) => time.undeskAway(id)],
        [
          '"Working on" an issue',
          (id: string) => time.countAway(id, OTHER.id, 5),
          (id: string) => time.uncountAway(id, OTHER.id),
        ],
      ])(
        'undoing %s puts back the UAT time it cut, the timer running on, and asks again',
        (_, answer, undo) => {
          time.waitsOnPerson(OTHER);
          testedThenAway(true);
          status(pip, 'idle');
          const away = only();
          answer(away.id);
          expect([time.uat(), uatMs()]).toEqual([null, 5 * MIN]);
          tick(30_000);
          undo(away.id);
          // As before the answer: the timer never stopped, so the half minute since counts too.
          expect(time.uat()).toMatchObject({ issue: ISSUE });
          expect(uatMs()).toBe(45.5 * MIN);
          expect(only()).toMatchObject({ id: away.id, testing: { issue: ISSUE, ms: 40 * MIN } });
          // And it goes by the next answer, as any.
          time.dismissAway(away.id);
          expect([time.uat(), uatMs()]).toEqual([null, 5 * MIN]);
        },
      );

      it('undoing "At my desk" once the issue is logged takes back its rework, the UAT put back being hands-on', async () => {
        onIssue();
        status(pip, 'thinking');
        time.startUat(OTHER);
        for (let t = 0; t < 45 * MIN; t += SAVE_EVERY_MS) {
          tick(SAVE_EVERY_MS);
          time.save();
          if (t === 5 * MIN) time.personActive();
        }
        back(0);
        status(pip, 'idle');
        // Testing GRN-43 all along, so Pip's minutes then are no desk time.
        await time.done(ISSUE.id, 'majordomo');
        const deskMs = () => time.list().find((x) => x.issue.id === ISSUE.id)?.deskMs;
        time.deskAway(only().id);
        expect(deskMs()).toBeGreaterThan(0);
        time.undeskAway(only().id);
        expect(time.uat()).toMatchObject({ issue: OTHER });
        expect(deskMs()).toBeUndefined();
      });

      it("undoing an answer once the issue is logged: the UAT time put back takes Pip's minutes off, and if that's kept as invoiced, the UAT's issue gives them up", async () => {
        time.waitsOnPerson(LATER);
        onIssue();
        status(pip, 'thinking');
        time.startUat(OTHER);
        for (let t = 0; t < 45 * MIN; t += SAVE_EVERY_MS) {
          tick(SAVE_EVERY_MS);
          time.save();
          if (t === 5 * MIN) time.personActive();
        }
        back(0);
        status(pip, 'idle');
        const of = (id: string) => time.list().find((x) => x.issue.id === id);
        const away = only();
        // Not testing: Pip's minutes from when they left bill, as the fade, and ISSUE is logged with them.
        time.countAway(away.id, LATER.id, 5);
        const desk = of(ISSUE.id)!.deskMs;
        expect(desk).toBeGreaterThan(0);
        await logs(ISSUE.id);
        const [entry] = repos.issueTime.entriesOf(ISSUE.id);
        repos.issueTime.setHarvestIds(entry!.id, [{ line: 1, harvestId: 'H-1' }]);
        time.uncountAway(away.id, LATER.id);
        // Testing GRN-43 again, so they're no desk time.
        expect(time.uat()).toMatchObject({ issue: OTHER });
        expect(of(ISSUE.id)?.deskMs).toBe(-desk);
        await logs(ISSUE.id);
        const taking = repos.issueTime.entriesOf(ISSUE.id).at(-1)!;
        repos.issueTime.setHarvestIds(taking.id, [{ line: 1, harvestId: 'H-1', invoiced: true }]);
        // H-1 keeps them: GRN-43's UAT time took them, so it gives them up.
        expect(of(OTHER.id)?.deskMs).toBe(-desk);
      });

      it('undoing an answer leaves the UAT time cut while another still counts from the time away', () => {
        time.waitsOnPerson(OTHER);
        testedThenAway(true);
        status(pip, 'idle');
        const away = only();
        time.countAway(away.id, OTHER.id, 5);
        time.deskAway(away.id, 5);
        time.undeskAway(away.id);
        expect([time.uat(), uatMs()]).toEqual([null, 5 * MIN]);
        time.uncountAway(away.id, OTHER.id);
        expect(uatMs()).toBe(45 * MIN);
      });

      it('undoing time counted after "Testing" for some minutes keeps that answer', () => {
        time.waitsOnPerson(OTHER);
        testedThenAway();
        const away = only();
        time.keepUat(away.id, 10);
        time.countAway(away.id, OTHER.id, 5);
        time.uncountAway(away.id, OTHER.id);
        expect(uatMs()).toBe(15 * MIN);
        expect(only()).toMatchObject({ testing: null });
      });

      it('undoing an answer after a UAT run since leaves the stopped timer stopped', () => {
        time.waitsOnPerson(OTHER);
        testedThenAway(true);
        status(pip, 'idle');
        const away = only();
        time.deskAway(away.id);
        time.startUat(OTHER);
        tick(MIN);
        time.stopUat();
        time.undeskAway(away.id);
        expect(time.uat()).toBeNull();
        expect(uatMs()).toBe(45 * MIN);
      });

      /** Each answer but "Testing" (and "Testing" for some minutes), with how much of the away's UAT it keeps. */
      const answers: Array<[string, (id: string) => void, number]> = [
        ['"Away"', (id) => time.dismissAway(id), 0],
        ['"Working on" an issue', (id) => time.countAway(id, OTHER.id, 5), 0],
        ['"At my desk"', (id) => time.deskAway(id), 0],
        ['"Testing" for 10 minutes', (id) => time.keepUat(id, 10), 10],
      ];
      const uatOn = (id: string) => (time.list().find((t) => t.issue.id === id)?.uatMs ?? 0) / MIN;
      /** Saves as the app does while the timer runs. */
      const runs = (ms: number) => {
        for (let t = 0; t < ms; t += SAVE_EVERY_MS) {
          tick(SAVE_EVERY_MS);
          time.save();
        }
      };

      it.each(answers)(
        '%s leaves a UAT run on another issue since they came back alone',
        (_, answer, kept) => {
          time.waitsOnPerson(OTHER);
          testedThenAway(true);
          const away = only();
          time.startUat(OTHER); // Back, they test the footer instead.
          runs(10 * MIN);
          answer(away.id);
          expect(time.uat()).toMatchObject({ issue: OTHER });
          expect([uatOn(ISSUE.id), uatOn(OTHER.id)]).toEqual([5 + kept, 10]);
        },
      );

      it.each(answers)(
        '%s cuts the run from the away to its end, though it stopped before they answered',
        (_, answer, kept) => {
          time.waitsOnPerson(OTHER);
          testedThenAway(true);
          const away = only();
          runs(2 * MIN); // Back, the timer still on GRN-42, then they test the footer instead.
          time.startUat(OTHER);
          runs(10 * MIN);
          answer(away.id);
          expect(time.uat()).toMatchObject({ issue: OTHER });
          expect([uatOn(ISSUE.id), uatOn(OTHER.id)]).toEqual([5 + kept, 10]);
        },
      );

      it.each(answers)(
        '%s leaves a UAT run on the same issue started since they came back alone',
        (_, answer, kept) => {
          time.waitsOnPerson(OTHER);
          testedThenAway(true);
          const away = only();
          time.stopUat();
          tick(MIN);
          time.startUat(ISSUE); // A new run on the header, after the time away.
          runs(10 * MIN);
          answer(away.id);
          expect(time.uat()).toMatchObject({ issue: ISSUE });
          expect(uatOn(ISSUE.id)).toBe(5 + kept + 10);
        },
      );

      it.each(
        [...answers, ['"Testing"', (id: string) => time.keepUat(id), 40] as const].flatMap(
          ([name, answer, kept]) => [
            [
              `done while they were away, then ${name}`,
              'majordomo' as const,
              false,
              answer,
              kept,
              name,
            ] as const,
            [
              `done once back, before they answered, then ${name}`,
              'person' as const,
              true,
              answer,
              kept,
              name,
            ] as const,
          ],
        ),
      )(
        'logged %s: its time away is still asked about, and its UAT goes as the answer says',
        async (_, by, backFirst, answer, kept, name) => {
          time.waitsOnPerson(OTHER);
          // "At my desk" is offered only with an agent at work.
          const desk = name === '"At my desk"';
          testedThenAway(desk, backFirst);
          await time.done(ISSUE.id, by);
          if (!backFirst) back(0);
          // The entry has the 5 minutes tested before they left; the 40 wait for their answer.
          expect(uatOn(ISSUE.id)).toBe(40);
          if (!desk)
            expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.08 }]);
          const away = only();
          expect(away.testing).toMatchObject({ issue: ISSUE, ms: 40 * MIN });
          answer(away.id);
          expect(uatOn(ISSUE.id)).toBe(kept);
        },
      );

      it("logged while they were away: reading its chat once back isn't rework, though its UAT waits for their answer", async () => {
        time.waitsOnPerson(OTHER);
        testedThenAway(false, false);
        await time.done(ISSUE.id, 'majordomo');
        back(0);
        const handsOn = () => time.list().find((t) => t.issue.id === ISSUE.id)?.handsOnMs;
        const held = handsOn(); // The away's UAT, waiting for their answer.
        tick(5 * MIN);
        time.personActive();
        expect(handsOn()).toBe(held);
      });

      it('undoing "At my desk" long after leaves the stopped timer stopped, with no time since', () => {
        time.waitsOnPerson(OTHER);
        testedThenAway(true);
        status(pip, 'idle');
        const away = only();
        time.deskAway(away.id);
        tick(3 * SAVE_EVERY_MS); // Long enough that a running timer would have been seen.
        time.undeskAway(away.id);
        expect(time.uat()).toBeNull();
        expect(uatMs()).toBe(45 * MIN);
      });

      it('"At my desk" settled once the issue is done leaves the timer stopped', async () => {
        time.waitsOnPerson(OTHER);
        testedThenAway(true);
        status(pip, 'idle');
        const away = only();
        time.deskAway(away.id);
        await time.done(ISSUE.id, 'person');
        expect(() => time.undeskAway(away.id)).toThrow(/answered already/);
        expect(time.uat()).toBeNull();
      });

      it.each([
        [
          '"Working on" an issue no one knows',
          (id: string) => time.countAway(id, 'ZZ-404'),
          /No issue ZZ-404/,
        ],
        [
          '"Working on" for minutes not offered',
          (id: string) => time.countAway(id, ISSUE.id, 7),
          /can't be counted/,
        ],
        ['"At my desk" for minutes not offered', (id: string) => time.deskAway(id, 7), /can't be counted/],
      ])('%s is refused, leaving the timer and its time as they were', (_, answer, error) => {
        testedThenAway(true);
        const away = only();
        expect(() => answer(away.id)).toThrow(error);
        expect(time.uat()).toMatchObject({ issue: ISSUE });
        expect(uatOn(ISSUE.id)).toBe(45);
        expect(only()).toMatchObject({ id: away.id, testing: { issue: ISSUE, ms: 40 * MIN } });
      });
    });

    it("doesn't count more later: time away counted joins nothing across a gap", () => {
      onIssue();
      const before = own()!;
      time.setViewing(null, true); // Leaves for the Time page, then the desk.
      backFromWork(40 * MIN);
      time.countAway(only().id, ISSUE.id, 5);
      expect(own()).toBe(before + 5);
      // Into Pip's chat 36 minutes after the 5 counted: still just those 5, not the gap too.
      tick(MIN);
      look(pip.id);
      expect(own()).toBe(before + 5);
    });

    it("isn't fooled by the app changing the view by itself while the person is away", () => {
      onIssue();
      status(pip, 'thinking');
      tick(30 * MIN);
      time.setViewing(majordomo.id, true); // Pip archived: its chat falls back to the majordomo's.
      expect(time.aways()).toEqual([]);
      back(15 * MIN);
      expect(only()).toMatchObject({ startAt: now - 45 * MIN, endAt: now });
    });

    it('stops asking after "Not work", even after a restart; unanswered, it asks again', () => {
      onIssue();
      backFromWork(40 * MIN);
      const first = only();
      backFromWork(40 * MIN);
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
      repos.delegations.finishAllRunning('done', 'Built it');
      task(pip, OTHER);
      backFromWork(40 * MIN);
      // Suggested from before it was done: what the person was on when they left.
      expect(offer()).toMatchObject({ suggested: true, maxMs: 40 * MIN, minutes: [5, 10, 15, 30] });
      time.countAway(only().id, ISSUE.id, 15);
      expect(own()).toBe(15);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-03', hours: 0.25 }]);
    });

    it('time away across midnight goes in its month’s one line, on the day it’s done', async () => {
      now = new Date(2026, 11, 3, 23, 50).getTime();
      onIssue();
      backFromWork(40 * MIN);
      time.countAway(only().id, ISSUE.id);
      await time.done(ISSUE.id, 'majordomo');
      expect(repos.issueTime.entries()[0]?.days).toEqual([{ date: '2026-12-04', hours: 0.67 }]);
    });

    it('tells the window', () => {
      onIssue();
      status(pip, 'thinking');
      const seen: number[] = [];
      const off = hub.subscribe((e) => e.type === 'time-changed' && seen.push(e.away.length));
      back(40 * MIN);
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
      backFromWork(40 * MIN);
      expect(only().offers).toHaveLength(21);
      const few = queries(() => time.personActive());
      expect(few).toBeGreaterThan(0);
      more(29, 20);
      expect(only().offers).toHaveLength(50);
      expect(time.list()).toHaveLength(50);
      expect(queries(() => time.personActive())).toBe(few);
    });

    describe("the majordomo's Done, held for their next input", () => {
      /** What the majordomo was sent to log for the issue. */
      const sentFor = (id: string) => toMajordomo().filter((m) => m.text.includes(`${id} `));
      const entriesOf = (id = ISSUE.id) => repos.issueTime.entriesOf(id);
      /** Time no entry has: open, or rework to log. */
      const unlogged = () =>
        repos.db.prepare('SELECT COUNT(*) FROM issue_time WHERE entry_id IS NULL').pluck().get();
      /** Pip's `min` minutes on its issue, with the person's last input at their start, then the majordomo's Done. */
      const doneAfter = async (min: number) => {
        onIssue();
        status(pip, 'thinking');
        tick(min * MIN);
        status(pip, 'idle');
        await time.done(ISSUE.id, 'majordomo');
      };
      /** Each entry of the issue: whether it's held, its lines, and whether it was sent. */
      const state = () => entriesOf().map((e) => [e.held, e.days, e.sentAt !== null]);
      /** Which of the issue's entries went to the majordomo last (one with nothing to log names none). */
      const sentLast = () => entriesOf().findIndex((e) => sentFor(ISSUE.id).at(-1)?.text.includes(e.id));

      it("desk time: Pip's minutes in the gap go in, and it logs once, with no rework (rule 8)", async () => {
        await doneAfter(15);
        expect(entriesOf()).toEqual([expect.objectContaining({ held: true, sentAt: null })]);
        expect(time.list()).toEqual([]);
        // Its lines are made again when it logs: no Harvest entry can be kept on them yet.
        expect(repos.issueTime.setHarvestIds(entriesOf()[0]!.id, [{ line: 1, harvestId: 'H-1' }])).toBeNull();
        back(5 * MIN); // 20 minutes since their last input: at the desk.
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.25 }] }),
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it('a time away waits for its answer, then logs once with what it says', async () => {
        await doneAfter(40);
        back(5 * MIN);
        const away = only();
        await new Promise((r) => setTimeout(r, 20));
        expect(sentFor(ISSUE.id)).toEqual([]);
        expect(entriesOf()[0]?.held).toBe(true);
        time.deskAway(away.id); // At the desk: Pip's 40 minutes bill.
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.67 }] }),
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it('several at once: each logs once, at the same input', async () => {
        const bo = await agents.create({ roomId: pip.roomId!, name: 'Bo' });
        task(bo, OTHER);
        status(bo, 'thinking');
        await doneAfter(15);
        status(bo, 'idle');
        await time.done(OTHER.id, 'majordomo');
        expect([entriesOf()[0]?.held, entriesOf(OTHER.id)[0]?.held]).toEqual([true, true]);
        back(5 * MIN); // At the desk: the 15 minutes both ran split evenly between them, a half that rounds to even.
        await until(() => sentFor(ISSUE.id).length > 0 && sentFor(OTHER.id).length > 0);
        for (const id of [ISSUE.id, OTHER.id]) {
          expect(repos.issueTime.entryTime(entriesOf(id)[0]!.id).time.deskDays).toEqual(
            new Map([['2026-12-03', 7.5 * MIN]]),
          );
          expect(entriesOf(id)).toEqual([
            expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.12 }] }),
          ]);
          expect(sentFor(id)).toHaveLength(1);
        }
        expect(unlogged()).toBe(0);
      });

      it('the app closed soon after: closing was their last input, so it logs once it starts again', async () => {
        await doneAfter(5);
        tick(MIN);
        time.save();
        time.close(); // Under IDLE_MS since their last input: they were here up to it.
        tick(40 * MIN);
        time = startTime({ repos, agents, hub, now: clock });
        expect(entriesOf()[0]?.held).toBe(false); // Logged on the start, and handed over as the app does then:
        time.resendUnsent();
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.08 }] }),
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it('the app closed long after: it stays held through the start, and logs once their next input is answered', async () => {
        await doneAfter(35);
        tick(MIN);
        time.save();
        time.close(); // Over IDLE_MS since their last input: closing says nothing of them.
        tick(40 * MIN);
        time = startTime({ repos, agents, hub, now: clock });
        time.setViewing(pip.id, true);
        time.save();
        await new Promise((r) => setTimeout(r, 20));
        expect(sentFor(ISSUE.id)).toEqual([]); // Not handed over on the start: it isn't to log yet.
        expect(entriesOf()[0]?.held).toBe(true);
        back(MIN); // 37 open minutes since their last input, with the time closed nobody's: a time away.
        const away = only();
        await new Promise((r) => setTimeout(r, 20));
        expect(sentFor(ISSUE.id)).toEqual([]);
        time.deskAway(away.id);
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.58 }] }),
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it('a time away counted on it: what it counts up to the Done goes in, and only the rest is rework', async () => {
        await doneAfter(40);
        back(5 * MIN);
        time.countAway(only().id, ISSUE.id);
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.67 }] }),
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect(own()).toBe(5);
      });

      it('done twice by the majordomo before their next input: each entry gets its own stretch, sent once', async () => {
        await doneAfter(5);
        status(pip, 'thinking'); // Rework, then done again.
        tick(3 * MIN);
        status(pip, 'idle');
        await time.done(ISSUE.id, 'majordomo');
        expect(entriesOf().map((e) => e.held)).toEqual([true, true]);
        back(MIN); // 9 minutes since their last input: hands-on, on it up to the second Done.
        await until(() => sentFor(ISSUE.id).length > 1);
        expect(entriesOf().map((e) => [e.held, e.days])).toEqual([
          [false, [{ date: '2026-12-03', hours: 0.08 }]],
          [false, [{ date: '2026-12-03', hours: 0.05 }]],
        ]);
        expect(sentFor(ISSUE.id)).toHaveLength(2);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it('done again while the first still waits on a time away: the second waits for it, and they log in order', async () => {
        await doneAfter(40);
        back(5 * MIN);
        const away = only(); // Across the first Done: it waits for the answer.
        status(pip, 'thinking'); // Rework, then done again.
        tick(3 * MIN);
        status(pip, 'idle');
        await time.done(ISSUE.id, 'majordomo');
        back(MIN); // Past the second Done, with no time away across it: it waits for the first all the same.
        await new Promise((r) => setTimeout(r, 20));
        expect(entriesOf().map((e) => e.held)).toEqual([true, true]);
        expect(sentFor(ISSUE.id)).toEqual([]);
        time.deskAway(away.id); // At the desk: Pip's 40 minutes bill, as desk rework, on the latest Done (assign).
        await until(() => sentFor(ISSUE.id).length > 1);
        expect([sentFor(ISSUE.id).length, sentLast()]).toEqual([2, 1]);
        expect(state()).toEqual([
          [false, [], true],
          [false, [{ date: '2026-12-03', hours: 0.72 }], true],
        ]);
        // The first has none of it: it says its time logs with the next, not that none was kept.
        expect(sentFor(ISSUE.id)[0]!.text).toMatch(
          /Its time logs with its next Done, still held: .* nothing to log for this one\.$/,
        );
        expect(sentFor(ISSUE.id)[0]!.text).not.toMatch(/No time was kept/);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it("their Done while the majordomo's waits on a time away: no empty entry, and none of its time shows as open", async () => {
        await doneAfter(40);
        back(5 * MIN); // Across the Done: it waits for the answer.
        const away = only();
        expect(time.list()).toEqual([]); // What's before it is the held Done's: nothing to be done again.
        const said = await time.done(ISSUE.id, 'person');
        expect(said).toMatch(/nothing to log/);
        expect(state()).toEqual([[true, [], false]]);
        time.deskAway(away.id);
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(state()).toEqual([[false, [{ date: '2026-12-03', hours: 0.67 }], true]]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it("their Done once their click answers the majordomo's: that one logs first, then theirs with what's since", async () => {
        await doneAfter(15);
        status(pip, 'thinking'); // Rework, with them here.
        tick(5 * MIN);
        status(pip, 'idle');
        await time.done(ISSUE.id, 'person');
        await until(() => sentFor(ISSUE.id).length > 1);
        expect(state()).toEqual([
          [false, [{ date: '2026-12-03', hours: 0.25 }], true],
          [false, [{ date: '2026-12-03', hours: 0.08 }], true],
        ]);
        expect([sentFor(ISSUE.id).length, sentLast()]).toEqual([2, 1]);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it("their Done with rework since, while the majordomo's waits on a time away: theirs waits too, and they log in order", async () => {
        await doneAfter(40);
        status(pip, 'thinking'); // Rework, with them still away.
        tick(10 * MIN);
        status(pip, 'idle');
        back(5 * MIN);
        const away = only();
        await time.done(ISSUE.id, 'person');
        await new Promise((r) => setTimeout(r, 20));
        expect(entriesOf().map((e) => e.held)).toEqual([true, true]);
        expect(sentFor(ISSUE.id)).toEqual([]);
        time.deskAway(away.id); // At the desk: Pip's 50 minutes bill.
        await until(() => sentFor(ISSUE.id).length > 1);
        expect([sentFor(ISSUE.id).length, sentLast()]).toEqual([2, 1]);
        // Desk rework is the issue's, not a run's: the latest Done has it (assign).
        const lines = entriesOf().flatMap((e) => e.days.map((d) => d.hours));
        expect(lines.reduce((t, h) => t + h, 0)).toBeCloseTo(0.83);
        expect(entriesOf().every((e) => !e.held)).toBe(true);
        expect([unlogged(), time.list()]).toEqual([0, []]);
      });

      it("desk time their Done billed, taken back while the majordomo's waits: it comes off theirs, not as more than the first has", async () => {
        await doneAfter(5);
        back(35 * MIN); // Across the Done, unanswered: it waits.
        const first = only();
        const bo = await agents.create({ roomId: pip.roomId!, name: 'Bo' });
        task(bo, OTHER);
        status(bo, 'thinking');
        status(pip, 'thinking'); // Rework, the desk shared with Bo's.
        tick(40 * MIN);
        status(pip, 'idle');
        status(bo, 'idle');
        back(5 * MIN);
        const second = time.aways().find((a) => a.id !== first.id)!;
        time.deskAway(second.id);
        await time.done(ISSUE.id, 'person'); // Pip's half of the 40 minutes at the desk, billed.
        expect(entriesOf().map((e) => e.held)).toEqual([true, true]);
        time.undeskAway(second.id); // Not at the desk after all: that half comes off.
        time.deskAway(first.id);
        await until(() => sentFor(ISSUE.id).length > 1);
        // Only Pip's 5 minutes before the Done, with the desk's tail, bill: none of the 20 taken back.
        // Desk rework goes on the latest Done (assign): theirs has it all, with nothing to take off.
        expect(state()).toEqual([
          [false, [], true],
          [false, [{ date: '2026-12-03', hours: 0.21 }], true],
        ]);
        expect([sentFor(ISSUE.id).length, sentLast()]).toEqual([2, 1]);
        // The first's time is on theirs, still held as the first logs: it says so, not that none was kept.
        expect(sentFor(ISSUE.id)[0]!.text).toMatch(
          /done in the app, .* Its time logs with its next Done, still held: .* nothing to log for this one\.$/,
        );
        // Theirs, held: the majordomo still has to set it completed in Linear.
        expect(sentFor(ISSUE.id).at(-1)!.text).toContain("Set it to its team's completed status");
      });

      it('time from before the first of two held Dones, put down after the second, goes on the first', async () => {
        await doneAfter(40);
        status(pip, 'thinking'); // Rework, then done again, with them still away.
        tick(3 * MIN);
        status(pip, 'idle');
        await time.done(ISSUE.id, 'majordomo');
        back(5 * MIN);
        time.countAway(only().id, ISSUE.id); // On it all along: put down now, across both Dones.
        await until(() => sentFor(ISSUE.id).length > 1);
        expect(state()).toEqual([
          [false, [{ date: '2026-12-03', hours: 0.67 }], true],
          [false, [{ date: '2026-12-03', hours: 0.05 }], true],
        ]);
        expect([sentFor(ISSUE.id).length, sentLast()]).toEqual([2, 1]);
        expect(own()).toBe(5); // Since the second: rework.
      });

      it('work on it after the Done stays rework: only what came before goes in', async () => {
        await doneAfter(5);
        status(pip, 'thinking'); // Started again on it before their next input.
        tick(3 * MIN);
        status(pip, 'idle');
        back(MIN);
        await until(() => sentFor(ISSUE.id).length > 0);
        expect(entriesOf()).toEqual([
          expect.objectContaining({ held: false, days: [{ date: '2026-12-03', hours: 0.08 }] }),
        ]);
        expect(time.list().map((t) => t.issue.id)).toEqual([ISSUE.id]);
        expect(sentFor(ISSUE.id)).toHaveLength(1);
      });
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
      task(pip, ISSUE);
      time.setViewing(null, true);
      time.personActive();
      status(pip, 'thinking');
      tick(40 * MIN);
      time.personActive();
      status(pip, 'idle');
      const away = time.aways()[0]!;
      expect(away.offers.map((o) => o.issue.id)).toEqual([ISSUE.id]);
      expect(time.awayOffer(away.id, FOUND.id)).toMatchObject({
        issue: FOUND,
        maxMs: 40 * MIN,
        countedMs: 0,
      });
      expect(repos.issueTime.issue(FOUND.id)).toBeUndefined(); // Asking isn't counting.
      // Nor is placing time that can't be placed.
      expect(() => time.place('no-such-message', { issueId: FOUND.id })).toThrow(/placed already/);
      expect(repos.issueTime.issue(FOUND.id)).toBeUndefined();
      time.countAway(away.id, FOUND.id, 5);
      expect(repos.issueTime.issue(FOUND.id)).toMatchObject({ id: FOUND.id, project: 'MB: 2026-Q4' });
      expect(time.aways()[0]?.offers.find((o) => o.issue.id === FOUND.id)).toMatchObject({
        issue: FOUND,
        project: 'MB: 2026-Q4',
        countedMs: 5 * MIN,
      });
      expect(() => time.awayOffer(away.id, 'ZZ-8')).toThrow(/look it up in Linear again/);
      expect(() => time.countAway(away.id, 'ZZ-8')).toThrow(/look it up in Linear again/);
    });
  });
});

describe('takeOffs', () => {
  const day = '2026-12-03';
  const off = (hours: number) => [{ date: day, hours }];

  it('takes time off the month’s Harvest entries newest first, each no more than it has', () => {
    const had = [
      { date: '2026-12-01', hours: 0.25, harvestId: 'H-1' },
      { date: '2026-12-02', hours: 0.1, harvestId: 'H-2' },
    ];
    expect(takeOffs(off(-0.3), had)).toEqual([
      { date: day, hours: -0.1, onto: 'H-2' },
      { date: day, hours: -0.2, onto: 'H-1' },
    ]);
  });

  it('counts what was taken off already, and leaves an entry whose take-off was invoiced', () => {
    const had = [
      { date: '2026-12-01', hours: 0.5, harvestId: 'H-1' },
      { date: '2026-12-01', hours: -0.2, harvestId: 'H-1' },
      { date: '2026-12-02', hours: 0.25, harvestId: 'H-2' },
      { date: '2026-12-02', hours: -0.1, harvestId: 'H-2', invoiced: true },
      { date: '2026-11-30', hours: 2, harvestId: 'H-0' },
    ];
    expect(takeOffs(off(-0.2), had)).toEqual([{ date: day, hours: -0.2, onto: 'H-1' }]);
  });

  it('more than Harvest has stays on as if invoiced; a line not reported back yet is where it was sent', () => {
    const known = [{ date: '2026-12-01', hours: 0.1, harvestId: 'H-1' }];
    expect(takeOffs(off(-0.25), known)).toEqual([
      { date: day, hours: -0.1, onto: 'H-1' },
      { date: day, hours: -0.15, invoiced: true },
    ]);
    // Sent onto H-1 (logLine), so H-1 has it.
    expect(takeOffs(off(-0.25), [...known, { date: '2026-12-02', hours: 0.5 }])).toEqual([
      { date: day, hours: -0.25, onto: 'H-1' },
    ]);
    // Sent to the month's entry found by its notes.
    expect(takeOffs(off(-0.25), [{ date: '2026-12-02', hours: 0.5 }])).toEqual([{ date: day, hours: -0.25 }]);
    // A line that took time off, or was kept off, put none on: still none there to take.
    const putNone = [
      { date: '2026-12-02', hours: -0.2, invoiced: true },
      { date: '2026-12-02', hours: -0.1 },
    ];
    expect(takeOffs(off(-0.25), [...known, ...putNone])).toEqual([
      { date: day, hours: -0.1, onto: 'H-1' },
      { date: day, hours: -0.15, invoiced: true },
    ]);
  });

  it('counts a take-off not reported yet as come off its entry: two in a row ask no more than it has', () => {
    const had = [
      { date: '2026-12-01', hours: 0.5, harvestId: 'H-1' },
      { date: '2026-12-02', hours: -0.4, onto: 'H-1' },
    ];
    expect(takeOffs(off(-0.25), had)).toEqual([
      { date: day, hours: -0.1, onto: 'H-1' },
      { date: day, hours: -0.15, invoiced: true },
    ]);
  });

  it('counts take-offs not reported yet against the entry found by its notes: two in a row take no more than it was sent', () => {
    const had = [
      { date: '2026-12-01', hours: 0.5 },
      { date: '2026-12-02', hours: -0.3 },
    ];
    expect(takeOffs(off(-0.4), had)).toEqual([
      { date: day, hours: -0.2 },
      { date: day, hours: -0.2, invoiced: true },
    ]);
  });

  it('leaves time put on as it is', () => {
    expect(takeOffs(off(0.5), [])).toEqual(off(0.5));
  });
});

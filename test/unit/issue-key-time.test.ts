import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from '../../src/core/agents/agent-manager';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { RoomRegistry } from '../../src/core/rooms/room-registry';
import { TimeKeeper } from '../../src/core/time/time-keeper';
import type { AgentStatus } from '../../src/shared/agent-events';
import { SAVE_EVERY_MS, type Agent } from '../../src/shared/models';
import { FakeEngine } from '../fakes/fake-engine';

const MIN = 60_000;
const URL = 'https://linear.app/x/issue/GRN-42';

describe('issue ids in the time kept (issueKey)', () => {
  let dir: string;
  let repos: Repos;
  let hub: EventHub;
  let agents: AgentManager;
  let time: TimeKeeper;
  let pip: Agent;
  let now: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'estate-key-'));
    mkdirSync(join(dir, 'garden'));
    repos = createRepos(openDatabase(':memory:'));
    hub = new EventHub();
    const rooms = new RoomRegistry(repos.rooms);
    const garden = rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' });
    agents = new AgentManager({
      repos,
      rooms,
      hub,
      engines: { claude: new FakeEngine() },
      loginStatus: () => ({ ok: true, detail: 'ok' }),
      leadDir: join(dir, 'majordomo'),
      now: () => now,
    });
    const majordomo = agents.ensureLead();
    pip = await agents.create({ roomId: garden.id, name: 'Pip' });
    now = new Date(2026, 11, 3, 10).getTime();
    // Handed out before ids were kept in one form: the delegation says "grn-42 ".
    repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g',
      task: 't',
      issue: { id: 'grn-42 ', title: 'Build header', url: URL },
    });
    time = new TimeKeeper({ repos, agents, hub, now: () => now });
    time.start();
  });

  afterEach(async () => {
    time.close();
    await agents.shutdown();
    repos.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const status = (s: AgentStatus) =>
    hub.publish({ type: 'agent-event', agentId: pip.id, event: { kind: 'status', status: s } });
  const minutes = () => {
    const t = time.list().find((x) => x.issue.id === 'GRN-42');
    return t ? (t.handsOnMs + t.deskMs + t.adjustMs) / MIN : undefined;
  };

  it('finds one issue\'s time whichever way its id is written ("grn-42 ", "Grn-42", "GRN-42")', async () => {
    repos.personTime.add([[now, now + 60 * MIN]], { place: 'desk' });
    status('thinking');
    now += 20 * MIN;
    status('idle');
    expect(time.list().map((t) => t.issue.id)).toEqual(['GRN-42']);
    expect(minutes()).toBe(20);

    time.adjust('Grn-42', 5);
    expect(minutes()).toBe(25);
    expect(repos.issueTime.issue(' grn-42')?.id).toBe('GRN-42');
    expect(time.pickable([' grn-42 ']).filter((p) => p.issue.id === 'GRN-42')).toHaveLength(1);

    // As issue_done hands it on, after the majordomo wrote it its own way.
    await time.done('grn-42 ', 'majordomo');
    expect(repos.issueTime.entriesOf('GRN-42').map((e) => e.days)).toEqual([
      [{ date: expect.any(String), hours: 0.42 }],
    ]);
    expect(repos.issueTime.lastCompletedAt('grn-42')).toBe(now);
    expect(minutes()).toBeUndefined();
  });

  it('keeps a new issue in the one form, so its time and its lookups meet', () => {
    time.waitsOnPerson({ id: ' grn-43', title: 'Footer', url: URL });
    expect(repos.issueTime.issue('GRN-43')).toMatchObject({ id: 'GRN-43', waitingSince: now });
    time.startUatOn('grn-43');
    now += SAVE_EVERY_MS; // Within uatEnd's guard: a longer silence would read as a crash.
    time.stopUat();
    expect(repos.issueTime.open('Grn-43 ').uatSpans).toHaveLength(1);
  });

  it('finds threads, plans and approvals by any form of the id, and keeps the one form', () => {
    const { threads } = repos;
    const ref = (id: string) => ({ id, title: 'Footer', url: URL });
    const own = threads.forIssue(ref('grn-43 '));
    expect(own.issueId).toBe('GRN-43');
    expect(threads.forIssue(ref('Grn-43')).id).toBe(own.id);
    // A thread with no issue gets one written another way: it merges into the issue's thread.
    const loose = threads.create({ title: 'Footer chat', roomId: null });
    expect(threads.setIssue(loose.id, ref(' grn-43')).id).toBe(own.id);
    // Asked again in another form: it's about that issue already, not another.
    expect(threads.setIssue(own.id, ref('grn-43')).id).toBe(own.id);
    const other = threads.create({ title: 'Header chat', roomId: null });
    expect(threads.setIssue(other.id, ref('grn-44')).issueId).toBe('GRN-44');

    // The plan was written "grn-42 " (beforeEach's delegation is a task, so make a plan).
    const majordomo = agents.lead()!;
    repos.delegations.create({
      leadAgentId: majordomo.id,
      workerAgentId: pip.id,
      goalId: 'g2',
      task: 'plan it',
      phase: 'plan',
      issue: { id: 'grn-42 ', title: 'Build header', url: URL },
    });
    expect(repos.delegations.latestPlan('GRN-42', pip.roomId!)?.task).toBe('plan it');
    expect(repos.delegations.latestPlan(' Grn-42', pip.roomId!)?.task).toBe('plan it');
  });

  it('places what the majordomo says a message is about by any form of the id', () => {
    time.waitsOnPerson({ id: 'GRN-43', title: 'Footer', url: URL });
    repos.personTime.add([[now - 20 * MIN, now]], {
      place: 'held',
      messageId: null,
      seenIn: 'majordomo',
      client: null,
      left: false,
    });
    time.saysAbout({ issues: [{ id: 'grn-43 ', title: 'Footer', url: URL }], clients: [] });
    expect(time.list().map((t) => t.issue.id)).not.toContain('grn-43 ');
    expect(repos.issueTime.issue('GRN-43')?.waitingSince).toBeNull();
    // What they responded about is kept in the one form, so a lookup by it finds it.
    repos.personTime.responded('majordomo', now, { on: [{ issueId: ' grn-43' }] });
    expect(repos.personTime.lastResponse('majordomo', now)?.on).toEqual([{ issueId: 'GRN-43' }]);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { realFolder } from '../../src/core/rooms/room-registry';
import { DB_FILE } from '../../src/main/legacy-data';
import { fillSample } from '../../src/main/sample-data';
import { APP_SENDER, type IssueRef } from '../../src/shared/models';
import type { NewThreadLink } from '../../src/shared/threads';

const gate: IssueRef = {
  id: 'SAMPLE-1',
  title: 'Paint the garden gate',
  url: 'https://example.com/SAMPLE-1',
};

const link = (l: Partial<NewThreadLink> & Pick<NewThreadLink, 'messageId' | 'role'>): NewThreadLink => ({
  threadId: null,
  askId: null,
  under: null,
  part: null,
  ...l,
});

describe('threads in the database', () => {
  let repos: Repos;
  let room: string;
  let lead: string;
  let fern: string;

  beforeEach(() => {
    repos = createRepos(openDatabase(':memory:'));
    room = repos.rooms.create({ name: 'Sample Garden', kind: 'workspace', path: 'C:/sample/garden' }).id;
    lead = repos.agents.create({ roomId: null, name: 'Majordomo', engine: 'claude', role: 'lead' }).id;
    fern = repos.agents.create({ roomId: room, name: 'Fern', engine: 'claude' }).id;
  });

  afterEach(() => repos.db.close());

  describe('threads', () => {
    it('makes an issue’s thread once, with its row in issues, and keeps its title there', () => {
      const t = repos.threads.forIssue(gate);
      expect(t).toMatchObject({ issueId: 'SAMPLE-1', title: null, roomId: null });
      expect(repos.threads.forIssue({ ...gate, title: 'Paint the gate green' }).id).toBe(t.id);
      expect(repos.issueTime.issue('SAMPLE-1')?.title).toBe('Paint the gate green');
      expect(repos.threads.list()).toHaveLength(1);
    });

    it('makes one about no issue with its own title and room, and lists oldest first', () => {
      const a = repos.threads.create({ title: 'Seed packets', roomId: room });
      const b = repos.threads.create({ title: 'Harvest hours', roomId: null });
      expect(repos.threads.get(a.id)).toMatchObject({ issueId: null, title: 'Seed packets', roomId: room });
      expect(repos.threads.list().map((t) => t.id)).toEqual([a.id, b.id]);
      expect(repos.threads.get('nope')).toBeUndefined();
    });

    it('refuses a thread with both an issue and a title, or neither, and two threads for one issue', () => {
      repos.threads.forIssue(gate);
      const add = repos.db.prepare(
        'INSERT INTO threads (id, issue_id, title, room_id, created_at) VALUES (?, ?, ?, ?, 1)',
      );
      expect(() => add.run('x', 'SAMPLE-1', 'Both', null)).toThrow();
      expect(() => add.run('y', null, null, null)).toThrow();
      expect(() => add.run('z', 'SAMPLE-1', null, null)).toThrow();
    });

    it('gives one about no issue its issue: its own title and room go', () => {
      const t = repos.threads.create({ title: 'Plan the gate', roomId: room });
      const kept = repos.threads.setIssue(t.id, gate);
      expect(kept).toMatchObject({ id: t.id, issueId: 'SAMPLE-1', title: null, roomId: null });
      expect(repos.threads.forIssue(gate).id).toBe(t.id);
    });

    it('merges one into the issue’s thread when it has one: asks and links move, a message in both stays once', () => {
      const issueThread = repos.threads.forIssue(gate);
      const plan = repos.threads.create({ title: 'Plan the gate', roomId: room });
      const ask = repos.asks.add(lead, plan.id, { kind: 'question', question: 'Which plan?' });
      const both = repos.messages.add(lead, { type: 'user', text: 'Green, and the path too.' });
      const only = repos.messages.add(lead, { type: 'user', text: 'Use the big brush.' });
      repos.threadLinks.add(link({ messageId: both.id, role: 'in', threadId: issueThread.id }));
      repos.threadLinks.add(link({ messageId: both.id, role: 'in', threadId: plan.id }));
      repos.threadLinks.add(link({ messageId: only.id, role: 'in', threadId: plan.id }));

      const kept = repos.threads.setIssue(plan.id, gate);

      expect(kept.id).toBe(issueThread.id);
      // Gone, but its id still finds the one it went into: what names it outlives a restart.
      expect(repos.threads.list().map((t) => t.id)).not.toContain(plan.id);
      expect(repos.threads.get(plan.id)?.id).toBe(issueThread.id);
      expect(repos.asks.get(ask.id)?.threadId).toBe(issueThread.id);
      expect(repos.threadLinks.inThread(issueThread.id).map((l) => l.messageId)).toEqual([both.id, only.id]);
      expect(repos.threadLinks.of(both.id)).toHaveLength(1);
    });

    it('makes a room’s crew thread once, with no title or issue, and one for each room', () => {
      const other = repos.rooms.create({
        name: 'Sample Kitchen',
        kind: 'workspace',
        path: 'C:/sample/kitchen',
      }).id;
      const c = repos.threads.forCrew(room);
      expect(c).toMatchObject({ crew: true, roomId: room, title: null, issueId: null });
      expect(repos.threads.forCrew(room).id).toBe(c.id);
      const d = repos.threads.forCrew(other);
      expect(d.id).not.toBe(c.id);
      expect(repos.threads.create({ title: 'Seed packets', roomId: room }).crew).toBe(false);
      expect(repos.threads.forIssue(gate).crew).toBe(false);
      expect(
        repos.threads
          .list()
          .filter((t) => t.crew)
          .map((t) => t.id),
      ).toEqual([c.id, d.id]);
    });

    it('refuses a second crew thread for a room, or one with a title, an issue or no room', () => {
      repos.threads.forCrew(room);
      repos.db
        .prepare('INSERT INTO issues (id, title, url) VALUES (?, ?, ?)')
        .run(gate.id, gate.title, gate.url);
      const add = repos.db.prepare(
        'INSERT INTO threads (id, issue_id, title, room_id, crew, created_at) VALUES (?, ?, ?, ?, 1, 1)',
      );
      expect(() => add.run('again', null, null, room)).toThrow(/UNIQUE/);
      expect(() => add.run('titled', null, 'Crew', 'room-other')).toThrow(/CHECK/);
      expect(() => add.run('issued', gate.id, null, null)).toThrow(/CHECK/);
      expect(() => add.run('roomless', null, null, null)).toThrow(/CHECK/);
      // Not a crew thread: the room may have others, titled.
      repos.threads.create({ title: 'Seed packets', roomId: room });
      expect(repos.threads.list()).toHaveLength(2);
    });

    it('refuses to give a crew thread an issue', () => {
      const c = repos.threads.forCrew(room);
      expect(() => repos.threads.setIssue(c.id, gate)).toThrow(/crew thread/);
      expect(repos.threads.get(c.id)).toMatchObject({ crew: true, issueId: null });
    });

    it('leaves a thread about its issue as it is, and refuses to give it another', () => {
      const t = repos.threads.forIssue(gate);
      expect(repos.threads.setIssue(t.id, gate).id).toBe(t.id);
      expect(() => repos.threads.setIssue(t.id, { ...gate, id: 'SAMPLE-2' })).toThrow(/about SAMPLE-1/);
      expect(() => repos.threads.setIssue('nope', gate)).toThrow(/no thread/);
    });
  });

  describe('delegations’ threads', () => {
    const task = (input: { issue?: IssueRef; threadId?: string } = {}) =>
      repos.delegations.create({
        leadAgentId: lead,
        workerAgentId: fern,
        goalId: 'goal',
        task: 'Plan it.',
        ...input,
      });

    it('keeps the thread named for a task with no issue, and none for one with an issue', () => {
      const t = repos.threads.create({ title: 'Seed packets', roomId: room });
      const draft = task({ threadId: t.id });
      expect(draft.threadId).toBe(t.id);
      expect(repos.delegations.get(draft.id)?.threadId).toBe(t.id);
      expect(task({ issue: gate, threadId: t.id }).threadId).toBeNull();
      expect(task().threadId).toBeNull();
      expect(() => task({ threadId: 'nope' })).toThrow(/FOREIGN KEY/);
    });

    it('lets the thread go once the task gets its issue', () => {
      const t = repos.threads.create({ title: 'Seed packets', roomId: room });
      const draft = repos.delegations.create({
        leadAgentId: lead,
        workerAgentId: fern,
        goalId: 'goal',
        task: 'Plan it.',
        phase: 'plan',
        draft: 'round-1',
        threadId: t.id,
      });
      repos.delegations.giveIssue('round-1', gate);
      expect(repos.delegations.get(draft.id)).toMatchObject({ issue: gate, threadId: null });
    });

    it('points a task at the issue’s thread when its own merges into it, and keeps it when its own gets the issue', () => {
      const issueThread = repos.threads.forIssue(gate);
      const merged = repos.threads.create({ title: 'Gate colour', roomId: room });
      const kept = repos.threads.create({ title: 'Jar labels', roomId: room });
      const a = task({ threadId: merged.id });
      const b = task({ threadId: kept.id });
      repos.threads.setIssue(merged.id, gate);
      expect(repos.delegations.get(a.id)?.threadId).toBe(issueThread.id);
      repos.threads.setIssue(kept.id, { ...gate, id: 'SAMPLE-2', url: 'https://example.com/SAMPLE-2' });
      expect(repos.delegations.get(b.id)?.threadId).toBe(kept.id);
      expect(repos.db.pragma('foreign_key_check')).toEqual([]);
    });
  });

  describe('asks', () => {
    it('adds, reads and updates each kind, in its thread', () => {
      const t = repos.threads.forIssue(gate);
      const q = repos.asks.add(lead, t.id, {
        kind: 'question',
        question: 'Which green?',
        options: ['Moss', 'Fern'],
        settle: { room: { id: room, name: 'Sample Garden' }, issue: gate, plan: true },
      });
      const p = repos.asks.add(
        fern,
        t.id,
        { kind: 'permission', requestId: 'r1', tool: 'Bash', input: { command: 'ls' } },
        'given',
      );
      const c = repos.asks.add(lead, t.id, { kind: 'crew', agentIds: [fern] });
      expect(q).toMatchObject({
        kind: 'question',
        agentId: lead,
        threadId: t.id,
        resolvedAt: null,
        options: ['Moss', 'Fern'],
      });
      expect(p.id).toBe('given');
      expect(repos.asks.inThread(t.id).map((a) => a.id)).toEqual([q.id, p.id, c.id]);
      repos.asks.update(c.id, { kind: 'crew', agentIds: [fern], kept: true });
      expect(repos.asks.get(c.id)).toMatchObject({ kind: 'crew', kept: true });
    });

    it('refuses a kind that isn’t an ask, and an ask in no thread', () => {
      const t = repos.threads.forIssue(gate);
      expect(() => repos.asks.add(lead, t.id, { kind: 'done' } as never)).toThrow();
      expect(() => repos.asks.add(lead, 'nope', { kind: 'question', question: '?' })).toThrow();
    });

    it('keeps an answer on any kind but crew', () => {
      const t = repos.threads.forIssue(gate);
      const q = repos.asks.add(lead, t.id, { kind: 'question', question: 'Which green?' });
      const p = repos.asks.add(fern, t.id, { kind: 'permission', requestId: 'r1', tool: 'Bash', input: {} });
      const c = repos.asks.add(lead, t.id, { kind: 'crew', agentIds: [fern] });
      for (const a of [q, p, c]) repos.asks.setAnswer(a.id, 'Moss');
      expect(repos.asks.get(q.id)).toMatchObject({ answer: 'Moss' });
      expect(repos.asks.get(p.id)).toMatchObject({ answer: 'Moss' });
      expect(repos.asks.get(c.id)).not.toHaveProperty('answer');
    });

    it('resolves only open ones, counting them, lists open oldest first, and reopens', () => {
      const t = repos.threads.forIssue(gate);
      const a = repos.asks.add(lead, t.id, { kind: 'question', question: 'One?' });
      const b = repos.asks.add(lead, t.id, { kind: 'question', question: 'Two?' });
      expect(repos.asks.open().map((x) => x.id)).toEqual([a.id, b.id]);
      expect(repos.asks.resolve([a.id], 1234)).toBe(1);
      expect(repos.asks.resolve([a.id, b.id], 5678)).toBe(1);
      expect(repos.asks.get(a.id)?.resolvedAt).toBe(1234);
      expect(repos.asks.open()).toEqual([]);
      repos.asks.reopen([a.id]);
      expect(repos.asks.open().map((x) => x.id)).toEqual([a.id]);
    });
  });

  describe('links', () => {
    it('adds a link once: the same again is the one kept, with its seq and part', () => {
      const t = repos.threads.forIssue(gate);
      const m = repos.messages.add(lead, { type: 'user', text: 'Green, and sweep the path.' });
      const first = repos.threadLinks.add(
        link({ messageId: m.id, role: 'in', threadId: t.id, part: [0, 5] }),
      );
      const again = repos.threadLinks.add(
        link({ messageId: m.id, role: 'in', threadId: t.id, part: [7, 20] }),
      );
      expect(again).toEqual(first);
      expect(first.part).toEqual([0, 5]);
      expect(repos.threadLinks.of(m.id)).toHaveLength(1);
    });

    it('dates a link by its message (as written, before a queue), unless told', () => {
      const t = repos.threads.forIssue(gate);
      const m = repos.messages.add(lead, { type: 'user', text: 'Green.', queuedAt: 1000 });
      const n = repos.messages.add(lead, { type: 'user', text: 'Moss.' });
      expect(repos.threadLinks.add(link({ messageId: m.id, role: 'in', threadId: t.id })).at).toBe(1000);
      expect(repos.threadLinks.add(link({ messageId: n.id, role: 'in', threadId: t.id })).at).toBe(
        n.createdAt,
      );
      expect(
        repos.threadLinks.add(link({ messageId: 'elsewhere', role: 'in', threadId: t.id, at: 42 })).at,
      ).toBe(42);
    });

    it('refuses a link with no target, or two, or one its role doesn’t take', () => {
      const t = repos.threads.forIssue(gate);
      const a = repos.asks.add(lead, t.id, { kind: 'question', question: '?' });
      expect(() => repos.threadLinks.add(link({ messageId: 'm', role: 'in' }))).toThrow();
      expect(() =>
        repos.threadLinks.add(link({ messageId: 'm', role: 'in', threadId: t.id, askId: a.id })),
      ).toThrow();
      expect(() => repos.threadLinks.add(link({ messageId: 'm', role: 'asks', threadId: t.id }))).toThrow();
      expect(() => repos.threadLinks.add(link({ messageId: 'm', role: 'details', askId: a.id }))).toThrow();
      expect(() =>
        repos.threadLinks.add(link({ messageId: 'm', role: 'asks', askId: a.id, part: [0, 1] })),
      ).toThrow();
    });

    it('lists a thread’s links by seq: in it, to its asks, and details under its messages', () => {
      const t = repos.threads.forIssue(gate);
      const other = repos.threads.create({ title: 'Seed packets', roomId: room });
      const a = repos.asks.add(lead, t.id, { kind: 'question', question: 'Which green?' });
      const asks = repos.messages.add(lead, { type: 'assistant', text: 'Which green?' });
      const report = repos.messages.add(lead, { type: 'user', text: 'First coat on.', fromAgentIds: [fern] });
      const elsewhere = repos.messages.add(lead, { type: 'user', text: 'Order seeds.' });
      const l1 = repos.threadLinks.add(link({ messageId: asks.id, role: 'asks', askId: a.id }));
      const l2 = repos.threadLinks.add(link({ messageId: report.id, role: 'details', under: asks.id }));
      repos.threadLinks.add(link({ messageId: elsewhere.id, role: 'in', threadId: other.id }));
      const l3 = repos.threadLinks.add(link({ messageId: elsewhere.id, role: 'in', threadId: t.id }));
      expect(repos.threadLinks.inThread(t.id).map((l) => l.seq)).toEqual([l1.seq, l2.seq, l3.seq]);
      expect(repos.threadLinks.forAsk(a.id).map((l) => l.seq)).toEqual([l1.seq]);
      expect(repos.threadLinks.inThread(other.id).map((l) => l.messageId)).toEqual([elsewhere.id]);
    });

    it('takes a message out of a thread, and never gives its seq again', () => {
      const t = repos.threads.forIssue(gate);
      const other = repos.threads.create({ title: 'Seed packets', roomId: room });
      expect(repos.threadLinks.lastSeq()).toBe(0);
      const m = repos.messages.add(lead, { type: 'user', text: 'Order seeds.' });
      const moved = repos.threadLinks.add(link({ messageId: m.id, role: 'in', threadId: t.id }));
      repos.threadLinks.removeIn(m.id, t.id);
      expect(repos.threadLinks.of(m.id)).toEqual([]);
      expect(repos.threadLinks.lastSeq()).toBe(moved.seq);
      const again = repos.threadLinks.add(link({ messageId: m.id, role: 'in', threadId: other.id }));
      expect(again.seq).toBeGreaterThan(moved.seq);
      expect(repos.threadLinks.lastSeq()).toBe(again.seq);
    });

    it('removes only `in` links when taking a message out', () => {
      const t = repos.threads.forIssue(gate);
      const a = repos.asks.add(lead, t.id, { kind: 'question', question: '?' });
      const m = repos.messages.add(lead, { type: 'user', text: 'Moss.' });
      repos.threadLinks.add(link({ messageId: m.id, role: 'answers', askId: a.id }));
      repos.threadLinks.removeIn(m.id, t.id);
      expect(repos.threadLinks.of(m.id).map((l) => l.role)).toEqual(['answers']);
    });
  });
});

describe('sample data with threads', () => {
  it('has an issue thread, a titled one, an ask on the person and one on the majordomo, and a report as details', () => {
    const dir = mkdtempSync(join(tmpdir(), 'estate-sample-'));
    try {
      fillSample(dir);
      const repos = createRepos(openDatabase(join(realFolder(dir), DB_FILE)));
      try {
        const threads = repos.threads.list();
        expect(threads.filter((t) => t.issueId).length).toBeGreaterThan(0);
        expect(threads.map((t) => t.title)).toContain('Seed packets for spring');
        const lead = repos.agents.list().find((a) => a.role === 'lead');
        const open = repos.asks.open();
        expect(open.some((a) => a.agentId === lead?.id)).toBe(true);
        expect(open.some((a) => a.agentId !== lead?.id)).toBe(true);
        // Something of each kind for the chat's bottom: a notice, and the app's own question.
        expect(open.some((a) => a.kind === 'notice')).toBe(true);
        expect(open.some((a) => a.agentId === APP_SENDER)).toBe(true);
        const details = threads
          .flatMap((t) => repos.threadLinks.inThread(t.id))
          .filter((l) => l.role === 'details');
        expect(details).toHaveLength(1);
      } finally {
        repos.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

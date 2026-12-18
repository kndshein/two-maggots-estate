// Made-up data for a dev build (ESTATE_SAMPLE=1): rooms, agents, chats, what
// waits on the person, queued work and time, so a page can be looked at with
// something on it, without a copy of anyone's real data. It opens on hold
// (data-folder.ts), so live states, like an agent at work, can't be shown.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRepos, openDatabase, openToRead, type Repos } from '../core/db';
import { MAJORDOMO_NAME } from '../core/agents/agent-manager';
import { realFolder } from '../core/rooms/room-registry';
import { APP_SENDER, type IssueRef, type MessageBody } from '../shared/models';
import { isUsed, readMark, writeMark } from './data-folder';
import { DB_FILE } from './legacy-data';

const MINUTE = 60_000;

/** Whether the database is sample data, or has nothing in it. Looks without changing it. */
function mayReplace(file: string): boolean {
  let db: Repos['db'] | undefined;
  try {
    db = openToRead(file);
    const there = createRepos(db);
    const mark = readMark(there);
    return mark ? 'sample' in mark : !isUsed(there);
  } catch {
    return false; // Can't tell, so it's left alone.
  } finally {
    db?.close();
  }
}

/** Fills the folder afresh. Refuses one with anything but sample data in it. */
export function fillSample(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  // As the app names it (createApp), so the rooms' folders read the same.
  const dir = realFolder(dataDir);
  const file = join(dir, DB_FILE);
  if (existsSync(file)) {
    if (!mayReplace(file))
      throw new Error(`${dir} has data in it that isn't sample data, so it was left as it is.`);
    for (const end of ['', '-wal', '-shm']) rmSync(file + end, { force: true });
  }
  const repos = createRepos(openDatabase(file));
  try {
    repos.db.transaction(() => {
      writeMark(repos, { sample: true });
      fill(repos, dir);
    })();
  } finally {
    repos.db.close();
  }
}

const issue = (n: number, title: string): IssueRef => ({
  id: `SAMPLE-${n}`,
  title,
  url: `https://example.com/SAMPLE-${n}`,
});

function fill(repos: Repos, dir: string): void {
  const now = Date.now();
  const room = (name: string) => {
    const path = join(dir, 'rooms', name);
    mkdirSync(path, { recursive: true });
    return repos.rooms.create({ name, kind: 'workspace', path });
  };
  const [garden, kitchen, library] = [room('Sample Garden'), room('Sample Kitchen'), room('Sample Library')];
  const lead = repos.agents.create({ roomId: null, name: MAJORDOMO_NAME, engine: 'claude', role: 'lead' });
  const worker = (roomId: string, name: string, engine: 'claude' | 'antigravity' = 'claude') =>
    repos.agents.create({ roomId, name, engine });
  const fern = worker(garden.id, 'Fern');
  const moss = worker(garden.id, 'Moss', 'antigravity');
  const basil = worker(kitchen.id, 'Basil');
  const quill = worker(library.id, 'Quill');
  const say = (agentId: string, ...bodies: MessageBody[]) =>
    bodies.map((b) => repos.messages.add(agentId, b)).at(-1)!;

  const gate = issue(1, 'Paint the garden gate');
  const path = issue(2, 'Sweep the path');
  const jars = issue(3, 'Label the spice jars');
  const shelf = issue(4, 'Sort the top shelf');
  for (const i of [gate, path, jars, shelf]) repos.issueTime.upsertIssue(i);
  // Made-up clients' quarters: their codes group the issues to pick from (ME-205). The shelf's isn't told yet.
  repos.issueTime.setProjects(
    [
      { id: gate.id, project: 'SG: 2026-Q4' },
      { id: path.id, project: 'SG: 2026-Q4' },
      { id: jars.id, project: 'SK: 2026-Q4' },
    ],
    now,
  );

  // The majordomo's chat, and what it handed out.
  const goal = say(lead.id, {
    type: 'user',
    text: 'Please get the gate painted and the spice jars labelled.',
  });
  const handOut = (workerAgentId: string, task: string, about: IssueRef) =>
    repos.delegations.create({ leadAgentId: lead.id, workerAgentId, goalId: goal.id, task, issue: about });
  const paints = handOut(fern.id, 'Paint the garden gate green.', gate);
  const labels = handOut(basil.id, 'Label every jar on the spice rack.', jars);
  repos.delegations.finish(labels.id, 'done', 'All twelve jars have labels.');
  say(lead.id, {
    type: 'assistant',
    text: 'Fern has the gate and Basil has the jars. I’ll tell you when there’s something to look at.',
  });
  const report = say(lead.id, {
    type: 'user',
    text: 'All twelve jars have labels.',
    from: basil.name,
    fromAgentIds: [basil.id],
  });
  const done = say(lead.id, {
    type: 'assistant',
    text: 'The spice jars are done: **12 of 12** labelled.\n\n| Shelf | Jars |\n| --- | --- |\n| Top | 5 |\n| Bottom | 7 |',
    roomId: kitchen.id,
  });
  const asks = say(lead.id, {
    type: 'assistant',
    text: 'The gate needs a second coat. Which green should it be: Moss green or Fern green?',
    roomId: garden.id,
  });
  // Enough since that the question above is older than the chat draws at first: it's still shown, as it waits.
  for (let bed = 1; bed <= 60; bed++)
    say(
      lead.id,
      { type: 'user', text: `Is bed ${bed} watered?` },
      { type: 'assistant', text: `Bed ${bed} is watered.` },
    );

  // The workers' chats.
  say(
    fern.id,
    { type: 'user', text: paints.task, from: lead.name, fromAgentIds: [lead.id] },
    { type: 'assistant', text: 'I’ll start with the hinges, then the slats.' },
    {
      type: 'tool',
      toolUseId: 'sample-1',
      tool: 'Edit',
      input: {
        file_path: join(garden.path, 'gate.css'),
        old_string: 'color: grey;',
        new_string: 'color: green;',
      },
      ok: true,
      startedAt: now - 3 * MINUTE,
      endedAt: now - 3 * MINUTE + 800,
    },
    { type: 'assistant', text: 'The first coat is on:\n\n```css\n.gate {\n  color: green;\n}\n```' },
  );
  say(moss.id, { type: 'user', text: 'What grows by the gate?' });
  say(moss.id, { type: 'assistant', text: 'Mostly ivy, and a little thyme along the path.' });
  say(basil.id, { type: 'user', text: labels.task, from: lead.name, fromAgentIds: [lead.id] });
  say(basil.id, { type: 'assistant', text: 'All twelve jars have labels.' });
  say(quill.id, { type: 'user', text: 'Sort the top shelf by author.' });
  say(quill.id, { type: 'error', message: 'The ladder is missing.' });

  // Threads: what waits, and on whom.
  {
    const gateThread = repos.threads.forIssue(gate);
    const decision = repos.asks.add(lead.id, gateThread.id, {
      kind: 'question',
      question: 'Which green should the gate be?',
      options: ['Moss green', 'Fern green'],
      settle: { room: { id: garden.id, name: garden.name }, issue: gate, handOut: paints.id },
    });
    repos.threadLinks.add({
      messageId: asks.id,
      role: 'asks',
      threadId: null,
      askId: decision.id,
      under: null,
      part: null,
    });
    // Fern's own question waits on the majordomo, which hasn't asked it of the person.
    repos.asks.add(fern.id, gateThread.id, { kind: 'question', question: 'Should the hinges be green too?' });
    // A thread about no issue, with a title of its own.
    const seeds = repos.threads.create({ title: 'Seed packets for spring', roomId: garden.id });
    const order = say(lead.id, { type: 'user', text: 'Can we order more seed packets before spring?' });
    repos.threadLinks.add({
      messageId: order.id,
      role: 'in',
      threadId: seeds.id,
      askId: null,
      under: null,
      part: null,
    });
    const asking = (
      agentId: string,
      threadId: string,
      text: string,
      ask: Parameters<Repos['asks']['add']>[2],
      // As tell_papa saves one about a room. Left out, the first start would add it (room-messages-backfill).
      roomId?: string,
    ) => {
      const m = say(lead.id, { type: 'assistant', text, ...(roomId ? { roomId } : {}) });
      const a = repos.asks.add(agentId, threadId, ask);
      repos.threadLinks.add({
        messageId: m.id,
        role: 'asks',
        threadId: null,
        askId: a.id,
        under: null,
        part: null,
      });
    };
    // A question to answer in words, and an agent's the majordomo puts to the person.
    asking(lead.id, seeds.id, 'How many seed packets should I order? One sows about a metre of the bed.', {
      kind: 'question',
      question: 'How many seed packets should I order?',
    });
    asking(moss.id, seeds.id, 'Moss asks whether to sow the seeds in trays first.', {
      kind: 'question',
      question: 'Should the seeds start in trays?',
      options: ['In trays', 'Straight into the beds'],
    });
    const jarsThread = repos.threads.forIssue(jars);
    // Something to know, not a question.
    asking(
      lead.id,
      jarsThread.id,
      'Heads up: the spice rack is full, so new jars go on the window sill.',
      {
        kind: 'notice',
        notice: 'The spice rack is full: new jars go on the window sill.',
      },
      kitchen.id,
    );
    // The app's own question, which no message of the majordomo's has asked yet.
    repos.asks.add(APP_SENDER, repos.threads.forIssue(path).id, {
      kind: 'question',
      question: `Start ${path.id} "${path.title}" in ${garden.name} now?`,
    });
    repos.threadLinks.add({
      messageId: done.id,
      role: 'in',
      threadId: jarsThread.id,
      askId: null,
      under: null,
      part: null,
    });
    repos.threadLinks.add({
      messageId: report.id,
      role: 'details',
      threadId: null,
      askId: null,
      under: done.id,
      part: null,
    });
  }

  repos.workQueue.add(garden.id, { task: 'Sweep the path.', engine: 'claude', issue: path, goalId: goal.id });
  repos.workQueue.add(library.id, {
    task: 'Sort the top shelf.',
    engine: 'claude',
    issue: shelf,
    goalId: goal.id,
  });

  repos.issueTime.addAgentTime(gate.id, now - 50 * MINUTE, now - 12 * MINUTE);
  repos.issueTime.addAgentTime(jars.id, now - 90 * MINUTE, now - 60 * MINUTE);
  // The jars are logged: time on them now is rework.
  repos.issueTime.complete(jars.id, now - 55 * MINUTE, []);
  // A time away to count, while Fern's time on the gate covers it there.
  repos.issueTime.addAway(now - 45 * MINUTE, now - 25 * MINUTE);
  // A message whose subject the app couldn't tell.
  const unsure = say(lead.id, { type: 'user', text: 'Is the hose long enough for the back beds?' });
  repos.personTime.add([[now - 20 * MINUTE, now - 14 * MINUTE]], {
    place: 'unplaced',
    messageId: unsure.id,
    seenIn: null,
    client: null,
    left: false,
  });
  for (const [agent, output] of [
    [lead, 9_000],
    [fern, 24_000],
    [basil, 12_000],
  ] as const) {
    repos.tokenUse.record({
      agentId: agent.id,
      engine: agent.engine,
      at: now,
      models: [{ model: 'sample', input: 2_000, cacheRead: 150_000, cacheWrite: 8_000, output }],
      compactions: 0,
    });
  }
}

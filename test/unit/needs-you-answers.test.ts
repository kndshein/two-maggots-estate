// Answering agents from Needs-you (ME-192), as the app wires it: finished
// work, errors and questions are answered from their cards or the agent's
// chat, stay until then (a restart included), and the majordomo keeps up with
// what the person settles with an agent on work it handed out.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../../src/main/app';
import { DB_FILE } from '../../src/main/legacy-data';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { AntigravityEngine } from '../../src/core/engines/antigravity/engine';
import type { Notice } from '../../src/core/notify/needs-you';
import type { Agent, IssueRef, NeedsYouItem } from '../../src/shared/models';
import { engineCapKey } from '../../src/shared/settings';
import { fakeAcpAgent, type FakeAcp } from '../fakes/fake-acp-agent';
import { FAKE_PROMPTS, FAKE_REVIEWER, FakeEngine } from '../fakes/fake-engine';
import { fakeNameModel } from '../fakes/fake-names';
import { noProcesses } from '../fakes/fake-processes';
import { PROMPTS } from '../fakes/scripts';
import { toolCall } from '../fakes/tool-call';

async function until(pred: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ISSUE: IssueRef = { id: 'ME-1', title: 'Issue 1', url: 'https://linear.app/x/issue/ME-1' };
const QUESTION = 'Blue or green?';
/** The fakes say back what they're sent, so this makes a reply that needs an answer. */
const PAINT = `Paint the gate.\n\nNeeds an answer: ${QUESTION}`;

let dir: string;
let app: App;
let engine: FakeEngine;
let acp: FakeAcp;
let notices: Notice[];
let garden: string;
let lead: Agent;

const start = async () => {
  engine = new FakeEngine();
  acp = fakeAcpAgent();
  app = createApp({
    notify: (n) => notices.push(n),
    dataDir: join(dir, 'data'),
    engines: {
      claude: engine,
      antigravity: new AntigravityEngine({
        transport: acp,
        unsafeSettings: () => undefined,
        resolveExecutable: async () => 'agy',
        usage: async () => 'Gemini Models\tWeekly Limit Remaining\t100%',
      }),
    },
    processes: noProcesses,
    askModel: fakeNameModel().ask,
  });
  await app.refreshLogins();
};
const restart = async () => {
  await app.close();
  await start();
};

beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-answers-')));
  notices = [];
  await start();
  mkdirSync(join(dir, 'Garden'));
  garden = app.rooms.createWorkspaceRoom({ path: join(dir, 'Garden'), name: 'Garden' }).id;
  lead = app.agents.lead()!;
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const tool = (name: string, args: Record<string, unknown> = {}) =>
  app.lead
    .tools()
    .find((t) => t.name === name)!
    .run(args, toolCall());
const tick = () => new Promise((r) => setTimeout(r, 3));
const settled = () =>
  until(
    () =>
      app.agents.list().every((a) => !app.agents.isBusy(a.id)) &&
      !app.agents.queued(lead.id).length &&
      app.repos.delegations.list().every((d) => d.reportedAt !== null),
  );
const make = (name: string, engineId: 'claude' | 'antigravity' = 'claude') =>
  app.agents.create({ roomId: garden, name, engine: engineId });
/** What waits on the person from this agent, the kinds given or all. */
const cards = (agent: Agent, ...kinds: Array<NeedsYouItem['kind']>) =>
  app.needsYou.waiting().filter((i) => i.agentId === agent.id && (!kinds.length || kinds.includes(i.kind)));
const decisions = () => app.needsYou.list().flatMap((i) => (i.kind === 'decision' ? [i] : []));
const thread = () =>
  decisions()[0]?.thread?.map(({ body }) =>
    body.type === 'user' || body.type === 'assistant' ? body.text : '',
  );
/** What the person wrote to the agent, as its chat shows it. */
const wrote = (agent: Agent) =>
  app.repos.messages
    .list(agent.id)
    .flatMap((m) => (m.body.type === 'user' && !m.body.from ? [m.body.text] : []));
/** What the majordomo was sent from the agent, in order. */
const heard = (agent: Agent) =>
  app.repos.messages
    .list(lead.id)
    .flatMap((m) => (m.body.type === 'user' && m.body.from === agent.name ? [m.body.text] : []));
const says = async (agent: Agent, text: string) => {
  await tick();
  await app.agents.send(agent.id, text);
  await settled();
  await tick();
};
/** Changes what's stored while the app is closed, as a crash would have left it. */
const closedWith = async (edit: (repos: Repos) => void) => {
  await app.close();
  const repos = createRepos(openDatabase(join(dir, 'data', DB_FILE)));
  edit(repos);
  repos.db.close();
  await start();
};
/** The agent's session ends by itself, as a crash of its process would. */
const die = (session: FakeEngine['sessions'][number]) => {
  (session as unknown as { ended: boolean }).ended = true;
  session.events.close();
};
/** The next reply of the session lasts until it's let finish (finishLong) or dies. */
const holdNext = (session: FakeEngine['sessions'][number]) => {
  const send = session.send.bind(session);
  session.send = () => {
    session.send = send;
    return send(PROMPTS.long);
  };
};
/** Keeps the majordomo busy, so what it's told waits. */
const busyLead = async () => {
  await app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
  await until(() => app.agents.isBusy(lead.id));
};
/** The agent's session won't take the next message. */
const refuseOnce = (session: FakeEngine['sessions'][number]) => {
  const send = session.send.bind(session);
  session.send = () => {
    session.send = send;
    return Promise.reject(new Error('It has ended'));
  };
};
const handOut = async (agent: Agent, task: string, phase: 'work' | 'plan' | 'ask' = 'work') => {
  await app.lead.delegate({ direct: true, agent: agent.id, task, issue: ISSUE, phase });
  await settled();
  await tick();
};

describe.each(['claude', 'antigravity'] as const)('an agent on %s', (engineId) => {
  let pip: Agent;

  beforeEach(async () => {
    pip = await make('Pip', engineId);
  });

  it('gets the reply to its finished card, which clears at once and not before', async () => {
    await says(pip, 'Sweep the path');
    const [card] = cards(pip);
    expect(card).toMatchObject({ kind: 'done', summary: 'echo: Sweep the path' });
    app.needsYou.setViewing(pip.id, true);
    expect(cards(pip)).toEqual([card]);
    app.needsYou.setViewing(null, true);

    const sent = app.needsYou.reply(card!.id, '  Now the steps  ');
    expect(cards(pip)).toEqual([]);
    await sent;
    await settled();
    expect(wrote(pip)).toEqual(['Sweep the path', 'Now the steps']);
    // Nothing of the app's is in what it read: its chat makes clear what they answer.
    expect(cards(pip)).toMatchObject([{ kind: 'done', summary: 'echo: Now the steps' }]);
    expect(cards(pip)[0]!.id).not.toBe(card!.id);
    await expect(app.needsYou.reply(card!.id, 'Again')).rejects.toThrow(/no longer open/);
  });

  it('keeps its whole reply on the card, however long', async () => {
    const long = `${'A line about the path. '.repeat(400)}The end.`;
    await says(pip, long);
    expect(cards(pip)).toMatchObject([{ summary: `echo: ${long}` }]);
  });

  it('makes a card while the person reads its chat only when it needs an answer', async () => {
    app.needsYou.setViewing(pip.id, true);
    await says(pip, 'Sweep the path');
    expect(cards(pip)).toEqual([]);
    await says(pip, PAINT);
    expect(cards(pip)).toMatchObject([{ kind: 'done', asks: QUESTION }]);
    // They're looking at it, so no notification.
    expect(notices).toEqual([]);
    await says(pip, 'Green');
    expect(cards(pip)).toEqual([]);
  });

  it('keeps a question it needs answered through a restart, until they answer', async () => {
    await says(pip, PAINT);
    expect(notices.at(-1)).toMatchObject({ title: 'Pip needs an answer', body: QUESTION });
    await restart();
    const [card] = cards(pip);
    expect(card).toMatchObject({ kind: 'done', asks: QUESTION, summary: `echo: ${PAINT}` });
    await app.needsYou.reply(card!.id, 'Green');
    await settled();
    expect(wrote(pip)).toEqual([PAINT, 'Green']);
    expect(cards(pip).map((i) => i.id)).not.toContain(card!.id);
  });

  it('gets the reply to its error card', async () => {
    if (engineId === 'antigravity') acp.options.promptError = 'overloaded';
    await app.agents.send(pip.id, FAKE_PROMPTS.fail).catch(() => undefined);
    await until(() => cards(pip, 'error').length === 1);
    await settled();
    delete acp.options.promptError;
    const [card] = cards(pip, 'error');
    expect(card).toMatchObject({ message: expect.stringContaining('overloaded') });
    await app.needsYou.reply(card!.id, 'Try once more');
    await settled();
    expect(wrote(pip).at(-1)).toBe('Try once more');
    expect(cards(pip, 'error')).toEqual([]);
    expect(cards(pip)).toMatchObject([{ kind: 'done', summary: 'echo: Try once more' }]);
  });

  it('has its message marked as never sent when the app closes while it waits for a slot', async () => {
    await says(pip, 'Sweep the path');
    const [card] = cards(pip);
    const moss = await make('Moss', engineId);
    app.settings.set(engineCapKey(engineId), 1);
    await app.agents.send(moss.id, PROMPTS.long);
    await until(() => app.agents.isBusy(moss.id));
    await app.needsYou.reply(card!.id, 'Now the steps');
    expect(app.agents.get(pip.id)?.status).toBe('queued');
    expect(cards(pip)).toEqual([]);
    await restart();
    expect(wrote(pip)).toEqual(['Sweep the path']);
    expect(cards(pip)).toMatchObject([
      { id: card!.id, unsent: { text: 'Now the steps', reason: 'the app closed while it was queued' } },
    ]);
    // Sent again, it's as any reply.
    await app.needsYou.reply(card!.id, 'Now the steps');
    await settled();
    expect(cards(pip, 'done')).toMatchObject([{ summary: 'echo: Now the steps' }]);
  });
});

describe('messages that wait for a slot and never go', () => {
  let pip: Agent;
  let moss: Agent;
  const unsent = (agent: Agent) =>
    app.repos.messages
      .list(agent.id)
      .flatMap((m) => (m.body.type === 'note' && m.body.unsent ? [[m.body.text, m.body.unsent.reason]] : []));

  beforeEach(async () => {
    pip = await make('Pip');
    moss = await make('Moss');
    await says(pip, 'Sweep the path');
    app.settings.set(engineCapKey('claude'), 1);
    await app.agents.send(moss.id, PROMPTS.long);
    await until(() => app.agents.isBusy(moss.id));
  });

  it('say so for each, while what others sent is left as it is', async () => {
    await app.agents.send(pip.id, 'Now the steps');
    await app.agents.send(pip.id, 'A report.', { from: 'Bramble' });
    await app.agents.send(pip.id, 'And the gate');
    await app.agents.shutdown();
    expect(unsent(pip).map(([text]) => text)).toEqual(['Now the steps', 'And the gate']);
    expect(app.repos.messages.list(pip.id).filter((m) => m.body.type === 'user')).toHaveLength(2);
  });

  it('say so when the agent is stopped first, and its card is back', async () => {
    const [card] = cards(pip);
    await app.needsYou.reply(card!.id, 'Now the steps');
    expect(cards(pip)).toEqual([]);
    await app.agents.interrupt(pip.id);
    expect(unsent(pip)).toEqual([['Now the steps', 'it was stopped before it went']]);
    expect(cards(pip)).toMatchObject([{ id: card!.id, unsent: { text: 'Now the steps' } }]);
  });

  it('say so when their turn comes and the session can’t take them', async () => {
    const [card] = cards(pip);
    await app.needsYou.reply(card!.id, 'Now the steps');
    const session = engine.sessions[0]!;
    session.send = () => Promise.reject(new Error('It has ended'));
    await app.agents.interrupt(moss.id);
    await until(() => unsent(pip).length === 1);
    expect(unsent(pip)).toEqual([['Now the steps', "couldn't send it: It has ended"]]);
    expect(cards(pip, 'done')).toMatchObject([{ id: card!.id }]);
  });

  it('say so after a crash too, with a note of the app’s between them', async () => {
    const [card] = cards(pip);
    await app.needsYou.reply(card!.id, 'Now the steps');
    const sent = app.repos.messages.list(pip.id).at(-1)!;
    app.agents.note(pip.id, 'It waits for a slot.');
    await app.agents.send(pip.id, 'And the gate');
    const then = app.repos.messages.list(pip.id).at(-1)!;
    // Nothing marked them.
    await closedWith((repos) => {
      for (const m of [sent, then]) repos.messages.updateBody(m.id, m.body);
      repos.needsYou.resolve([card!.id]);
      repos.agents.setStatus(pip.id, 'queued');
    });
    expect(unsent(pip)).toEqual([
      ['Now the steps', 'the app closed while it was queued'],
      ['And the gate', 'the app closed while it was queued'],
    ]);
    expect(cards(pip)).toMatchObject([{ id: card!.id, unsent: { text: 'Now the steps' } }]);
    expect(app.agents.get(pip.id)?.status).not.toBe('queued');
  });
});

describe('questions an agent asks mid-turn', () => {
  let pip: Agent;
  const asked = () => {
    const item = cards(pip).find((i) => i.kind === 'permission');
    if (item?.kind !== 'permission') throw new Error('no questions');
    return item;
  };
  const asks = async () => {
    await app.agents.send(pip.id, FAKE_PROMPTS.question);
    await until(() => cards(pip, 'permission').length === 1);
  };
  const said = () =>
    app.repos.messages.list(pip.id).flatMap((m) => (m.body.type === 'assistant' ? [m.body.text] : []));

  beforeEach(async () => {
    pip = await make('Pip');
  });

  it('take an answer on the form while it waits, and as a message once it doesn’t', async () => {
    await asks();
    expect(asked()).not.toHaveProperty('late');
    expect(() => app.needsYou.dismiss(asked().id)).toThrow(/needs an answer/);
    expect(await app.needsYou.answerQuestions(asked().requestId, ['Postgres', 'Lint'])).toBe(true);
    await settled();
    expect(said().at(-1)).toMatch(/Told:.*Postgres/);
    expect(cards(pip, 'permission')).toEqual([]);

    await asks();
    await app.agents.interrupt(pip.id);
    await settled();
    expect(asked().late).toBe(true);
    await restart();
    const { id, requestId } = asked();
    expect(asked().late).toBe(true);
    await expect(app.needsYou.answerQuestions(requestId, ['Postgres'])).rejects.toThrow();
    expect(asked().id).toBe(id);
    expect(await app.needsYou.answerQuestions(requestId, ['SQLite', 'Tests'])).toBe(false);
    await settled();
    // Their words are only theirs; what they answer went before them.
    expect(wrote(pip).at(-1)).toBe('SQLite\nTests');
    expect(said().at(-1)).toMatch(/"Which database\?", "Which checks\?"[\s\S]*SQLite\nTests/);
    expect(cards(pip, 'permission')).toEqual([]);
    await expect(app.needsYou.answerQuestions(requestId, ['SQLite', 'Tests'])).rejects.toThrow(
      /no longer open/,
    );
  });

  it('are answered by writing in its chat, which it then reads', async () => {
    await asks();
    await app.agents.send(pip.id, 'Use the one we had');
    await until(() => said().length === 2);
    expect(cards(pip, 'permission')).toEqual([]);
    expect(said()).toEqual(['Not answered.', 'echo: Use the one we had']);
  });

  it('can be dismissed once late, and are one card when asked again', async () => {
    await asks();
    await app.agents.interrupt(pip.id);
    await settled();
    const first = asked().id;
    // Started by the majordomo's side, so it isn't a reply to them.
    await app.agents.send(pip.id, FAKE_PROMPTS.question, { from: 'Bramble' });
    await until(() => asked().id !== first);
    expect(cards(pip, 'permission')).toHaveLength(1);
    await app.agents.interrupt(pip.id);
    await settled();
    app.needsYou.dismiss(asked().id);
    expect(cards(pip, 'permission')).toEqual([]);
  });

  it('reach the majordomo with their answers, on work it handed out', async () => {
    await app.lead.delegate({ direct: true, agent: pip.id, task: FAKE_PROMPTS.question, issue: ISSUE });
    await until(() => cards(pip, 'permission').length === 1);
    await app.needsYou.answerQuestions(asked().requestId, ['Postgres', 'Lint']);
    await settled();
    expect(heard(pip).at(-1)).toMatch(/Asked "Which database\?", they answered: Postgres/);
    // Once.
    await says(pip, 'Thanks');
    expect(heard(pip).at(-1)).toContain('Thanks');
    expect(heard(pip).at(-1)).not.toContain('Postgres');
  });
});

describe('a question left by work the majordomo handed out', () => {
  let pip: Agent;

  beforeEach(async () => {
    pip = await make('Pip');
  });

  it('is asked by the majordomo, which hears them settle it with the agent', async () => {
    await handOut(pip, PAINT);
    // One card, the majordomo's: the agent has none of its own.
    expect(cards(pip)).toEqual([]);
    const [asked] = decisions();
    expect(asked).toMatchObject({ question: QUESTION, room: { name: 'Garden' }, issue: ISSUE });
    expect(heard(pip)[0]).toContain(`as decision ${asked!.id}`);
    expect(cards(lead).map((i) => i.id)).toEqual([asked!.id]);

    await says(pip, 'Green, with a white trim');
    // Their words and the reply, in one message, saying what they may settle.
    expect(heard(pip)).toHaveLength(2);
    expect(heard(pip)[1]).toMatch(
      /They wrote:\s+Green, with a white trim[\s\S]*Pip replied:\s+echo: Green, with a white trim/,
    );
    expect(heard(pip)[1]).toContain(`decision ${asked!.id}`);
    // It ended its reply with the decision open, so that waits on them again. Only taking note made no card.
    expect(cards(lead).map((i) => [i.kind, i.id])).toEqual([['decision', asked!.id]]);
    expect(thread()).toEqual([expect.stringContaining(QUESTION), 'Green, with a white trim']);

    await expect(tool('decided', { decisionIds: [asked!.id], quote: 'Blue' })).rejects.toThrow();
    await tool('decided', { decisionIds: [asked!.id], quote: 'Green, with a white trim' });
    expect(decisions()).toEqual([]);

    // The agent's next replies too, until the issue is done or released.
    await says(pip, 'And the hinges');
    expect(heard(pip)).toHaveLength(3);
    expect(heard(pip)[2]).toContain('None of your open decisions is on it.');
    expect(heard(pip)[2]).not.toContain('white trim');
    await tool('release_issue', { issueId: 'ME-1' });
    await says(pip, 'Thanks');
    expect(heard(pip)).toHaveLength(3);
  });

  it('keeps its card, with the whole exchange, when the agent asks on', async () => {
    await handOut(pip, PAINT);
    const { id } = decisions()[0]!;
    await app.needsYou.reply(id, 'Green');
    expect(cards(lead)).toEqual([]);
    await handOut(pip, 'They said green.\n\nNeeds an answer: Dark or light green?');
    expect(decisions()).toMatchObject([{ id, question: 'Dark or light green?' }]);
    expect(cards(lead).map((i) => i.id)).toEqual([id]);
    expect(thread()).toEqual([
      expect.stringContaining(QUESTION),
      'Green',
      expect.stringContaining('Dark or light green?'),
    ]);
  });

  it('is asked on after a restart when the majordomo settled what came before it meanwhile', async () => {
    await handOut(pip, PAINT);
    const { id } = decisions()[0]!;
    holdNext(engine.sessions[1]!);
    await app.needsYou.reply(id, 'Green');
    await until(() => app.agents.isBusy(lead.id));
    await app.lead.delegate({
      direct: true,
      agent: pip.id,
      task: 'They said green.\n\nNeeds an answer: Dark or light green?',
      issue: ISSUE,
    });
    await until(() => app.agents.queued(lead.id).length === 1);
    await tool('decided', { decisionIds: [id], quote: 'Green' });
    expect(decisions()).toEqual([]);
    await restart();
    app.lead.resendLost();
    await settled();
    expect(decisions()).toMatchObject([{ question: 'Dark or light green?' }]);
  });

  it('isn’t asked when the majordomo sends the agent on in the same reply', async () => {
    let on: Promise<unknown> | undefined;
    const stop = app.hub.subscribe((e) => {
      if (e.type !== 'message' || e.message.agentId !== lead.id || on) return;
      const { body } = e.message;
      if (body.type === 'user' && body.from === 'Pip')
        on = app.lead.delegate({ direct: true, agent: pip.id, task: PROMPTS.hello, issue: ISSUE });
    });
    await handOut(pip, PAINT);
    await on;
    stop();
    await settled();
    expect(heard(pip)).toHaveLength(2);
    expect(decisions()).toEqual([]);
  });

  it('is there after the app closes while the majordomo is still replying about it', async () => {
    let reading = false;
    app.hub.subscribe((e) => {
      if (e.type === 'message' && e.message.agentId === lead.id && e.message.body.type === 'user')
        reading = true;
    });
    await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
    await until(() => reading && app.needsYou.decisionsComing(lead.id).length > 0);
    await restart();
    expect(decisions().map((d) => d.question)).toEqual([QUESTION]);
    app.lead.resendLost();
    await settled();
    expect(decisions().map((d) => d.question)).toEqual([QUESTION]);
  });

  it('is asked after a restart when its report never reached the majordomo', async () => {
    await app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
    await until(() => app.agents.isBusy(lead.id));
    await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
    await until(() => app.agents.queued(lead.id).length === 1);
    await restart();
    expect(decisions()).toEqual([]);
    app.lead.resendLost();
    await settled();
    expect(decisions().map((d) => d.question)).toEqual([QUESTION]);
  });

  it('is asked once a report the majordomo couldn’t take does reach it', async () => {
    await says(lead, 'How are things?');
    refuseOnce(engine.sessions[0]!);
    await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
    await until(() =>
      app.repos.messages
        .list(lead.id)
        .some((m) => m.body.type === 'note' && m.body.text.includes("couldn't be told")),
    );
    expect(decisions()).toEqual([]);
    // Its next reply shows it's working again.
    await says(lead, 'And now?');
    await until(() => decisions().length === 1);
    expect(decisions()[0]).toMatchObject({ question: QUESTION });
    await settled();
    expect(app.repos.leadNews.list()).toEqual([]);
  });

  it('is asked after a crash while the majordomo read the report', async () => {
    let news: ReturnType<Repos['leadNews']['list']> = [];
    app.hub.subscribe((e) => {
      if (e.type === 'message' && e.message.agentId === lead.id && e.message.body.type === 'user')
        news = app.repos.leadNews.list();
    });
    await handOut(pip, PAINT);
    expect(news).toMatchObject([{ kind: 'report', asks: { decision: { question: QUESTION } } }]);
    const { id } = decisions()[0]!;
    // Its turn never ended: the decision wasn't opened, and the news is still there.
    await closedWith((repos) => {
      repos.db.prepare('DELETE FROM needs_you WHERE id = ?').run(id);
      repos.leadNews.add(news[0]!);
    });
    expect(decisions()).toEqual([]);
    app.lead.resendLost();
    await settled();
    expect(decisions()).toMatchObject([{ question: QUESTION }]);
    expect(app.repos.leadNews.list()).toEqual([]);
  });

  it('isn’t notified while the majordomo reads what may settle it', async () => {
    await busyLead();
    await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
    await until(() => app.agents.queued(lead.id).length === 1);
    await tick();
    await app.agents.send(pip.id, `${PROMPTS.long} Green`);
    await until(() => app.agents.isBusy(pip.id));
    await app.agents.interrupt(lead.id);
    // It opens in hand, as the agent is still on what they wrote.
    await until(() => decisions().length === 1 && !app.agents.isBusy(lead.id));
    expect(cards(lead, 'decision')).toEqual([]);
    const [onLead, onPip] = engine.sessions;
    holdNext(onLead!);
    onPip!.finishLong();
    await until(() => app.agents.isBusy(lead.id));
    await tick();
    const told = () => notices.filter((n) => n.body.includes(QUESTION));
    expect(told()).toEqual([]);
    await tool('decided', { decisionIds: [decisions()[0]!.id], quote: 'Green' });
    onLead!.finishLong();
    await settled();
    await tick();
    expect(told()).toEqual([]);
  });

  describe('that the agent asks again, word for word, before the majordomo reads that', () => {
    let id: string;

    beforeEach(async () => {
      await handOut(pip, PAINT);
      id = decisions()[0]!.id;
    });

    it('isn’t asked anew once settled, if its report couldn’t be sent at first', async () => {
      const session = engine.sessions[1]!;
      refuseOnce(session);
      await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
      await until(() => !app.agents.isBusy(pip.id) && app.repos.leadNews.list().length === 1);
      await tick();
      holdNext(session);
      await app.needsYou.reply(id, 'Green');
      await until(() => app.agents.isBusy(lead.id));
      await tool('decided', { decisionIds: [id], quote: 'Green' });
      session.finishLong();
      await settled();
      expect(app.repos.leadNews.list()).toEqual([]);
      expect(heard(pip).at(-1)).toContain(QUESTION);
      expect(decisions()).toEqual([]);
    });

    it('isn’t asked anew once settled, if its report was waiting its turn', async () => {
      await busyLead();
      await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
      await until(() => app.agents.queued(lead.id).length === 1);
      await tick();
      await app.agents.send(pip.id, 'Green');
      await until(() => app.agents.queued(lead.id).length === 2);
      await tool('decided', { decisionIds: [id], quote: 'Green' });
      await app.agents.interrupt(lead.id);
      await settled();
      expect(decisions()).toEqual([]);
    });

    it('is asked when their words came before it', async () => {
      await busyLead();
      await app.agents.send(pip.id, 'Green');
      await until(() => app.agents.queued(lead.id).length === 1);
      await tick();
      await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
      await until(() => app.agents.queued(lead.id).length === 2);
      await tool('decided', { decisionIds: [id], quote: 'Green' });
      await app.agents.interrupt(lead.id);
      await settled();
      expect(decisions()).toMatchObject([{ question: QUESTION }]);
    });
  });

  describe('that the person answers in its chat before the majordomo reads it', () => {
    beforeEach(async () => {
      await busyLead();
      await app.lead.delegate({ direct: true, agent: pip.id, task: PAINT, issue: ISSUE });
      await until(() => app.agents.queued(lead.id).length === 1);
      await tick();
      await app.agents.send(pip.id, 'Green');
      await until(() => app.agents.queued(lead.id).length === 2);
    });

    it('is asked as one they’ve replied to, until the majordomo settles it', async () => {
      await app.agents.interrupt(lead.id);
      await settled();
      const [asked] = decisions();
      expect(decisions()).toMatchObject([{ question: QUESTION, answeredAt: expect.any(Number) }]);
      expect(thread()).toEqual([expect.stringContaining(QUESTION), 'Green']);
      expect(heard(pip)).toHaveLength(2);
      expect(heard(pip)[1]).toContain(`decision ${asked!.id}`);
      // They may not have seen the question as they wrote.
      const told = () => notices.filter((n) => n.body.includes(QUESTION));
      await until(() => told().length > 0);
      await says(lead, 'How are things?');
      expect(told()).toHaveLength(1);
      await tool('decided', { decisionIds: [asked!.id], quote: 'Green' });
      expect(decisions()).toEqual([]);
    });

    it('can be settled in the very reply that was to ask it, by their words only', async () => {
      const session = engine.sessions[0]!;
      holdNext(session);
      await app.agents.interrupt(lead.id);
      await until(() => app.needsYou.decisionsComing(lead.id).length === 1);
      const { id } = app.repos.leadNews.list().find((n) => n.asks)!.asks!;
      const decided = (args: object) => tool('decided', { decisionIds: [id], ...args });
      await expect(decided({ quote: 'Blue' })).rejects.toThrow('hasn\'t written "Blue"');
      await expect(decided({ quote: 'Green', approves: ['push'] })).rejects.toThrow('leave out approves');
      await expect(decided({ quote: 'Green' })).resolves.toContain(QUESTION);
      // Nor asked after a crash, when the report is told again.
      expect(app.repos.leadNews.list().some((n) => n.asks)).toBe(false);
      session.finishLong();
      await settled();
      expect(decisions()).toEqual([]);
    });
  });

  it('is asked with the majordomo’s own words when its session dies as it ends its reply', async () => {
    const fern = await make('Fern');
    await says(lead, 'How are things?');
    const session = engine.sessions[0]!;
    holdNext(session);
    await app.lead.delegate({
      direct: true,
      agent: fern.id,
      task: 'Plan the gate',
      issue: ISSUE,
      phase: 'plan',
    });
    await until(() => app.needsYou.decisionsComing(lead.id).length === 1);
    await tool('tell_papa', { text: 'The plan is a low gate.', room: 'Garden' });
    die(session);
    await until(() => decisions().length === 1);
    expect(thread()).toEqual(['The plan is a low gate.']);
  });

  it.each(['claude', 'antigravity'] as const)(
    'lets work start on a plan agreed with its %s planner',
    async (by) => {
      const fern = await make('Fern', by);
      await handOut(fern, 'Plan the gate', 'plan');
      const [card] = decisions();
      expect(card?.question).toMatch(/Choose a plan/);
      const work = () => tool('delegate', { agent: 'Pip', task: 'Go ahead.', issue: ISSUE });
      await expect(work()).rejects.toThrow(/Work starts only once/);
      await says(fern, 'Good plan, go with it');
      expect(heard(fern).at(-1)).toContain(`decision ${card!.id}`);
      await work();
      await settled();
      expect(decisions()).toEqual([]);
    },
  );
});

describe('what the person tells an agent on work the majordomo handed out', () => {
  let pip: Agent;

  beforeEach(async () => {
    pip = await make('Pip');
    await handOut(pip, 'Sweep the path');
  });

  it('reaches the majordomo after a restart, if it was still to read it', async () => {
    await app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
    await until(() => app.agents.isBusy(lead.id));
    await app.agents.send(pip.id, 'Do the steps too');
    await until(() => app.agents.queued(lead.id).length === 1);
    const before = heard(pip).length;
    await restart();
    app.lead.resendLost();
    await settled();
    expect(heard(pip).slice(before)).toEqual([expect.stringContaining('Do the steps too')]);
    // Told once: not with what they say next.
    await says(pip, 'And the gate');
    expect(heard(pip).at(-1)).toContain('And the gate');
    expect(heard(pip).at(-1)).not.toContain('Do the steps too');
  });

  it('goes with the next exchange when its own turn was stopped, a restart between them', async () => {
    await app.agents.send(pip.id, `${PROMPTS.long} Do the steps too`);
    await until(() => app.agents.isBusy(pip.id));
    await app.agents.interrupt(pip.id);
    await settled();
    expect(heard(pip)).toHaveLength(1);
    await restart();
    await says(pip, 'And the gate');
    expect(heard(pip)).toHaveLength(2);
    expect(heard(pip)[1]).toMatch(/Do the steps too[\s\S]*And the gate/);
  });

  it('says which questions a late answer answers', async () => {
    await app.lead.delegate({ direct: true, agent: pip.id, task: FAKE_PROMPTS.question, issue: ISSUE });
    await until(() => cards(pip, 'permission').length === 1);
    await app.agents.interrupt(pip.id);
    await settled();
    const [item] = cards(pip, 'permission');
    if (item?.kind !== 'permission') throw new Error('no questions');
    await app.needsYou.answerQuestions(item.requestId, ['SQLite', 'Tests']);
    await settled();
    expect(heard(pip).at(-1)).toMatch(
      /After it asked "Which database\?", "Which checks\?", they wrote:\s+SQLite\nTests/,
    );
  });

  it('isn’t told with a reply of before, when the agent says nothing', async () => {
    await handOut(pip, FAKE_PROMPTS.leavePlan);
    expect(heard(pip)).toHaveLength(2);
    expect(heard(pip)[0]).toContain('echo: Sweep the path');
    expect(heard(pip)[1]).toContain('(No reply.)');
    expect(heard(pip)[1]).not.toContain('echo: Sweep the path');
  });

  it('goes to the majordomo before the agent’s next task, if its turn was stopped', async () => {
    await app.agents.send(pip.id, `${PROMPTS.long} Do the steps too`);
    await until(() => app.agents.isBusy(pip.id));
    await app.agents.interrupt(pip.id);
    await settled();
    expect(heard(pip)).toHaveLength(1);
    await handOut(pip, 'Paint the gate');
    expect(heard(pip)).toHaveLength(3);
    expect(heard(pip)[1]).toMatch(/Do the steps too[\s\S]*was stopped before it finished answering/);
    expect(heard(pip)[2]).toContain('echo: Paint the gate');
    expect(heard(pip)[2]).not.toContain('Do the steps too');
  });

  it('is told as it ended when the issue was out of the majordomo’s hands meanwhile', async () => {
    await tool('release_issue', { issueId: 'ME-1' });
    await says(pip, 'Do the steps too');
    expect(heard(pip)).toHaveLength(1);
    await handOut(await make('Moss'), 'Paint the gate');
    await handOut(pip, 'Oil the hinges');
    expect(heard(pip)[1]).toContain('Pip replied:\n\necho: Do the steps too');
  });

  /** The agent's last turn has no end, as a crash would leave it. */
  const cutOff = ({ db }: Repos) =>
    db
      .prepare(
        `DELETE FROM messages WHERE rowid = (SELECT MAX(rowid) FROM messages
           WHERE agent_id = ? AND json_extract(body_json, '$.type') = 'turn_end')`,
      )
      .run(pip.id);

  it('is told as cut off when the app crashed before the agent answered', async () => {
    await app.agents.send(pip.id, `${PROMPTS.long} Do the steps too`);
    await until(() => app.agents.isBusy(pip.id));
    await closedWith(cutOff);
    await handOut(pip, 'Oil the hinges');
    expect(heard(pip)[1]).toMatch(/Do the steps too[\s\S]*was stopped before it finished answering/);
  });

  it('is told as cut off too when all they did was answer what it asked mid-turn', async () => {
    await app.agents.send(pip.id, PROMPTS.long, { from: 'Bramble' });
    await until(() => app.agents.isBusy(pip.id));
    await closedWith((repos) => {
      cutOff(repos);
      const passed = repos.agents.passedOn(pip.id);
      repos.agents.setPassedOn(pip.id, { ...passed, answered: ['Asked "Which gate?", they answered: Both'] });
    });
    await handOut(pip, 'Oil the hinges');
    expect(heard(pip)[1]).toMatch(/they answered: Both[\s\S]*was stopped before it finished answering/);
  });

  it('tries only the oldest while the majordomo can’t be told, then tells all in order', async () => {
    const session = engine.sessions[1]!;
    const send = session.send.bind(session);
    session.send = () => Promise.reject(new Error('It has ended'));
    for (const text of ['One', 'Two', 'Three']) await says(pip, text);
    const tried = heard(pip).length;
    expect(app.repos.leadNews.list()).toHaveLength(3);
    const rows = () =>
      app.repos.messages.list(lead.id).filter((m) => JSON.stringify(m.body).includes('They wrote:'));
    expect(rows()).toHaveLength(3);
    session.send = send;
    await says(pip, 'Four');
    await until(() => !app.repos.leadNews.list().length);
    expect(heard(pip).slice(tried)).toEqual(
      ['One', 'Two', 'Three', 'Four'].map((t) => expect.stringContaining(`echo: ${t}`)),
    );
  });

  describe('while the agent’s background work keeps its reply waiting', () => {
    beforeEach(async () => {
      engine.sessions[0]!.runInBackground([FAKE_REVIEWER]);
      await app.agents.send(pip.id, PAINT, { from: 'Bramble' });
      await settled();
      await tick();
      expect(heard(pip)).toHaveLength(1);
    });

    it('is told after a restart, with what the agent asks, once', async () => {
      await restart();
      app.lead.resendLost();
      await settled();
      expect(heard(pip)).toHaveLength(2);
      expect(heard(pip)[1]).toContain(`echo: ${PAINT}`);
      expect(decisions().map((d) => d.question)).toEqual([QUESTION]);
      await restart();
      app.lead.resendLost();
      await settled();
      expect(heard(pip)).toHaveLength(2);
    });

    it('is told before its next task', async () => {
      // It ended just now, and the app gives the agent a moment to carry on by itself.
      engine.sessions[0]!.finishBackground({ wake: false });
      await until(() => !app.agents.awaitedBackground(pip.id).length);
      await handOut(pip, 'Oil the hinges');
      expect(heard(pip)).toHaveLength(3);
      expect(heard(pip)[1]).toContain(`echo: ${PAINT}`);
      expect(heard(pip)[2]).toContain('echo: Oil the hinges');
    });
  });

  it('isn’t told again, or of work the majordomo stopped itself, on the next start', async () => {
    await app.lead.delegate({ direct: true, agent: pip.id, task: FAKE_PROMPTS.background, issue: ISSUE });
    await until(() => app.agents.get(pip.id)?.status === 'waiting_background');
    await tool('cancel', { agent: 'Pip' });
    await settled();
    const before = heard(pip).length;
    await restart();
    app.lead.resendLost();
    await settled();
    expect(heard(pip)).toHaveLength(before);
  });

  it('is told in the order it happened, what couldn’t be sent first', async () => {
    refuseOnce(engine.sessions.at(-1)!);
    expect(engine.sessions).toHaveLength(2);
    await app.agents.send(pip.id, 'First the steps');
    await settled();
    await tick();
    expect(app.repos.leadNews.list()).toHaveLength(1);
    const before = heard(pip).length;
    await says(pip, 'Then the gate');
    expect(heard(pip).slice(before)).toEqual([
      expect.stringContaining('First the steps'),
      expect.stringContaining('Then the gate'),
    ]);
    expect(app.repos.leadNews.list()).toEqual([]);
  });
});

it('a reply that never went stays on its error card when the agent fails again', async () => {
  const pip = await make('Pip');
  await says(pip, FAKE_PROMPTS.fail);
  const [card] = cards(pip, 'error');
  refuseOnce(engine.sessions[0]!);
  await app.needsYou.reply(card!.id, 'Try the other gate').catch(() => undefined);
  await settled();
  expect(cards(pip)).toMatchObject([{ id: card!.id, unsent: { text: 'Try the other gate' } }]);
  await app.agents.send(pip.id, FAKE_PROMPTS.fail, { from: 'Bramble' });
  await settled();
  expect(cards(pip)).toMatchObject([{ id: card!.id, kind: 'error', unsent: { text: 'Try the other gate' } }]);
});

it('the same error again on a card that’s kept is news once it’s not the same failure', async () => {
  const pip = await make('Pip');
  await says(pip, FAKE_PROMPTS.fail);
  const [card] = cards(pip, 'error');
  refuseOnce(engine.sessions[0]!);
  await app.needsYou.reply(card!.id, 'Try the other gate').catch(() => undefined);
  await settled();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 60_000);
  const before = notices.length;
  try {
    await app.agents.send(pip.id, FAKE_PROMPTS.fail, { from: 'Bramble' });
    await until(() => notices.length > before);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    clock.mockRestore();
  }
  expect(notices.slice(before)).toHaveLength(1);
  expect(cards(pip).map((i) => i.id)).toEqual([card!.id]);
});

describe('the majordomo’s own finished and error cards', () => {
  it('tell it which message the reply is to, apart from the person’s words', async () => {
    await says(lead, 'How are things?');
    const [card] = cards(lead);
    expect(card).toMatchObject({ kind: 'done', summary: 'echo: How are things?' });
    await app.needsYou.reply(card!.id, 'Good to hear');
    expect(cards(lead).map((i) => i.id)).not.toContain(card!.id);
    await settled();
    expect(wrote(lead).at(-1)).toBe('Good to hear');
    expect(cards(lead)).toMatchObject([
      { summary: expect.stringMatching(/answered your message "echo: How are things\?"[\s\S]*Good to hear/) },
    ]);
  });

  it('clear an error once it answers them again', async () => {
    await says(lead, FAKE_PROMPTS.fail);
    expect(cards(lead).map((i) => i.kind)).toEqual(['error']);
    await app.agents.send(lead.id, 'A report.', { from: 'Bramble' });
    await settled();
    expect(cards(lead, 'error')).toHaveLength(1);
    await says(lead, 'Try again');
    expect(cards(lead).map((i) => i.kind)).toEqual(['done']);
  });

  it('keep a finished card for a message about something else', async () => {
    await app.needsYou.setViewing(null, false);
    await tool('tell_papa', { text: 'Shed news' });
    await app.agents.send(lead.id, 'A report.', { from: 'Bramble' });
    await settled();
    const [card] = cards(lead, 'done');
    await tick();
    app.needsYou.setViewing(lead.id, true);
    await says(lead, 'How is the garden?');
    expect(cards(lead, 'done').map((i) => i.id)).toEqual([card!.id]);
    await tool('about_issue', { none: true });
    expect(cards(lead, 'done')).toEqual([]);
  });
});

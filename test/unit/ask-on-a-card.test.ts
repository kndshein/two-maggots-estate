// Every question for the person on a Needs-you card (ME-209), as the app wires
// it: a majordomo reply that asks something while its turn opens no decision
// is sent back, once, to ask it with tell_papa and a decision.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/main/app';
import { ASK_ON_A_CARD } from '../../src/core/lead/lead-service';
import type { Agent } from '../../src/shared/models';
import { FAKE_PROMPTS, FakeEngine, type FakeScript } from '../fakes/fake-engine';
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

let dir: string;
let app: App;
let engine: FakeEngine;
let lead: Agent;
/** The test closed the app itself. */
let closed: boolean;

beforeEach(async () => {
  closed = false;
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-ask-on-a-card-')));
  engine = new FakeEngine();
  app = createApp({
    notify: () => undefined,
    dataDir: join(dir, 'data'),
    engines: { claude: engine },
    processes: noProcesses,
    askModel: fakeNameModel().ask,
  });
  await app.refreshLogins();
  mkdirSync(join(dir, 'Garden'));
  app.rooms.createWorkspaceRoom({ path: join(dir, 'Garden'), name: 'Garden' });
  lead = app.agents.lead()!;
});

afterEach(async () => {
  if (!closed) await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const idle = () => until(() => !app.agents.isBusy(lead.id) && !app.agents.queued(lead.id).length);
/** The majordomo's session now. */
const session = () => {
  const i = engine.started.findLastIndex((o) => o.agentId === lead.id);
  return engine.sessions[i]!;
};
/** Plays a turn of the majordomo's and waits for it to end; what it was sent back with. */
const plays = async (script: FakeScript, quiet = false) => {
  const before = engine.sessions.length ? session().sentBack.length : 0;
  await app.agents.send(lead.id, `${FAKE_PROMPTS.script}${JSON.stringify(script)}`, quiet ? { quiet } : {});
  await idle();
  return session().sentBack.slice(before);
};
const tellPapa = (args: Record<string, unknown>) => ({ name: 'tell_papa', args });
const questions = () => app.threads.openAsks().flatMap((a) => (a.kind === 'question' ? [a] : []));

describe('a question only in the majordomo’s reply', () => {
  it('is sent back once to ask it on a card, and the card it then opens ends the turn', async () => {
    const sent = await plays({
      say: 'Moss finished ME-4. Which client is ME-9 for?',
      sentBack: {
        tools: [
          tellPapa({
            text: 'Which client is ME-9 for?',
            thread: { new: 'ME-9’s client' },
            asks: [{ question: 'Which client is ME-9 for?' }],
          }),
        ],
      },
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
    expect(questions()).toEqual([
      expect.objectContaining({ question: 'Which client is ME-9 for?', waitsOn: 'papa' }),
    ]);
  });

  it('is sent back only once in a turn, even when it still asks nothing on a card', async () => {
    expect(await plays({ say: 'Shall I start ME-4?', sentBack: { say: 'Shall I start ME-4?' } })).toEqual([
      ASK_ON_A_CARD,
    ]);
    // The next turn may be sent back again.
    expect(await plays({ say: 'And ME-5?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('may be sent back again after a turn that was stopped part-way', async () => {
    await app.agents.send(lead.id, PROMPTS.long);
    await until(() => app.agents.isBusy(lead.id));
    expect(app.lead.stopCheck('Shall I start ME-4?')).toBe(ASK_ON_A_CARD);
    await app.agents.interrupt(lead.id);
    await idle();
    expect(await plays({ say: 'Shall I start ME-5?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('is checked on quiet turns too (replies to agents’ exchanges)', async () => {
    expect(await plays({ say: 'Fern is done. Merge it?' }, true)).toEqual([ASK_ON_A_CARD]);
  });

  it('is still sent back after an ask answered in the same turn', async () => {
    const turn = plays({
      tools: [
        tellPapa({
          text: 'Blue or green?',
          thread: { new: 'Paint' },
          asks: [{ question: 'Blue or green?' }],
        }),
      ],
      say: 'Green it is. Shall I start the footer too?',
    });
    await until(() => questions().length > 0);
    void app.threads.answer(questions()[0]!.id, 'Green');
    expect(await turn).toEqual([ASK_ON_A_CARD]);
  });
});

describe('what is not sent back', () => {
  it.each([
    ['a reply that asks nothing', 'Moss finished ME-4. The PR is open.'],
    ['a "?" only in code and links', 'It matches `a?b`; see [Why slow?](https://example.com/q?x=1).'],
    ['a quoted question', 'Fern asked "blue or green?" and I told her green.'],
  ])('%s', async (_, say) => {
    expect(await plays({ say })).toEqual([]);
  });

  it('a reply question when the turn opened a decision', async () => {
    const sent = await plays({
      tools: [tellPapa({ text: 'Start ME-4?', room: 'Garden', decision: { question: 'Start ME-4?' } })],
      say: 'Start ME-4?',
    });
    expect(sent).toEqual([]);
    expect(questions()).toHaveLength(1);
  });

  it('a reply question when the turn asks an open decision again (updates)', async () => {
    await plays({
      tools: [tellPapa({ text: 'Start ME-4?', room: 'Garden', decision: { question: 'Start ME-4?' } })],
    });
    const [open] = questions();
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss is free now. Start ME-4?',
          room: 'Garden',
          decision: { question: 'Start ME-4 now?', updates: open!.id },
        }),
      ],
      say: 'Start ME-4 now?',
    });
    expect(sent).toEqual([]);
    expect(questions()).toEqual([expect.objectContaining({ id: open!.id, question: 'Start ME-4 now?' })]);
  });

  it('a tell_papa with a decision whose text asks, when the reply asks nothing', async () => {
    const sent = await plays({
      tools: [
        tellPapa({ text: 'Moss is done. Merge it?', room: 'Garden', decision: { question: 'Merge it?' } }),
      ],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([]);
  });
});

describe('decisions that aren’t the majordomo’s own this turn', () => {
  const ME5 = { id: 'ME-5', title: 'Fix the footer', url: 'https://linear.app/x/issue/ME-5' };
  /** Pip plans ME-5; its report comes to the majordomo, whose turn on it plays `turn`; what that was sent back with. */
  const planReport = async (turn: FakeScript) => {
    await plays({ say: 'Hello.' });
    const garden = app.repos.rooms.list().find((r) => r.name === 'Garden')!.id;
    await app.agents.create({ roomId: garden, name: 'Pip' });
    const majordomo = session();
    const before = majordomo.sentBack.length;
    majordomo.nextTurn = turn;
    await app.lead
      .tools()
      .find((t) => t.name === 'delegate')!
      .run({ phase: 'plan', agent: 'Pip', task: PROMPTS.hello, issue: ME5 }, toolCall());
    await until(
      () => app.repos.delegations.list().every((d) => d.reportedAt !== null) && !majordomo.nextTurn,
    );
    await idle();
    return majordomo.sentBack.slice(before);
  };
  const PLAN = expect.objectContaining({ question: 'Choose a plan for ME-5 "Fix the footer"' });

  /** The plans, told as asked: about Garden, with no decision (the app marks it), ending in a question. */
  const plans = tellPapa({ text: 'Pip planned ME-5: a footer of links. Go ahead with it?', room: 'Garden' });

  it('plans compared, told with a question, aren’t sent back: their card has it', async () => {
    const sent = await planReport({ tools: [plans], say: 'Pip has a plan for ME-5.' });
    expect(sent).toEqual([]);
    expect(questions()).toEqual([PLAN]);
  });

  it('plans compared don’t cover another question in the reply: it is sent back', async () => {
    const sent = await planReport({
      tools: [plans],
      say: 'Pip has a plan for ME-5. Which Harvest project should it go on?',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
    expect(questions()).toEqual([PLAN]);
  });

  it('nor in a tell_papa about another room', async () => {
    mkdirSync(join(dir, 'Shed'));
    app.rooms.createWorkspaceRoom({ path: join(dir, 'Shed'), name: 'Shed' });
    const sent = await planReport({
      tools: [plans, tellPapa({ text: 'Shed is quiet. Shall I tidy it?', room: 'Shed' })],
      say: 'Pip has a plan for ME-5.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('nor in an earlier tell_papa about the same room: the card links only the last', async () => {
    const sent = await planReport({
      tools: [tellPapa({ text: 'Garden builds again. Shall I rerun its tests?', room: 'Garden' }), plans],
      say: 'Pip has a plan for ME-5.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('nor is it sent back when that question has its own card', async () => {
    const question = 'Which Harvest project should ME-5 go on?';
    const sent = await planReport({
      tools: [plans, tellPapa({ text: question, decision: { question } })],
      say: 'Pip has a plan for ME-5.',
    });
    expect(sent).toEqual([]);
    expect(questions()).toEqual(
      expect.arrayContaining([PLAN, expect.objectContaining({ question, room: null })]),
    );
  });

  it('a decision open from an earlier turn doesn’t cover a new question: it is sent back', async () => {
    await plays({
      tools: [tellPapa({ text: 'Start ME-4?', room: 'Garden', decision: { question: 'Start ME-4?' } })],
    });
    expect(questions()).toHaveLength(1);
    expect(await plays({ say: 'Moss is free. Which client is ME-9 for?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('nor a question told about its room with no decision: it is sent back', async () => {
    await plays({
      tools: [tellPapa({ text: 'Start ME-4?', room: 'Garden', decision: { question: 'Start ME-4?' } })],
    });
    const sent = await plays({
      tools: [tellPapa({ text: 'Moss is free in Garden. Shall it take ME-9?', room: 'Garden' })],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });
});

describe('tell_papa without a decision', () => {
  it('is sent back when its text asks', async () => {
    const sent = await plays({
      tools: [tellPapa({ text: 'Moss is done. Merge it?', room: 'Garden' })],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('is not when its text asks nothing', async () => {
    const sent = await plays({
      tools: [tellPapa({ text: 'Moss is done; the PR is open.', room: 'Garden' })],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([]);
  });
});

describe('the stop check while the app closes', () => {
  it('sends nothing back', async () => {
    await plays({ say: 'Hello.' });
    const onStop = engine.started.findLast((o) => o.agentId === lead.id)!.onStop!;
    const worker = await app.agents.create({
      roomId: app.repos.rooms.list()[0]!.id,
      name: 'Moss',
      engine: 'claude',
    });
    await app.agents.send(worker.id, 'Hello.');
    await until(() => !app.agents.isBusy(worker.id));
    // Only the majordomo's session has it.
    expect(engine.started.findLast((o) => o.agentId === worker.id)!.onStop).toBeUndefined();
    closed = true;
    await app.close();
    expect(onStop('Shall I start ME-4?')).toBeUndefined();
  });
});

describe('the majordomo’s instructions', () => {
  it('send every question to a card, keeping ask_papa for mid-work questions that wait', async () => {
    await plays({ say: 'Hello.' });
    const prompt = engine.started.findLast((o) => o.agentId === lead.id)!.systemPromptAppend ?? '';
    expect(prompt).not.toMatch(/ask in your reply/i);
    expect(prompt).toContain('never ask only in your reply');
    expect(prompt).toContain("with no room when it's about no room");
    expect(prompt).toContain('except a question: that goes in a tell_papa call with a decision and no room');
    expect(prompt).toContain('ask with ask_papa instead');
  });
});

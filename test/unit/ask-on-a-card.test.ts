// Every question for the person on a Needs-you card (ME-209), as the app wires
// it: a majordomo reply that asks something while its turn raises no ask is
// sent back, once, to ask it with tell_papa and an ask.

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
/** A tell_papa asking whether to start QQ-4, in a new thread of Garden's. */
const startMe4 = tellPapa({
  text: 'Start QQ-4?',
  thread: { new: 'Start QQ-4', room: 'Garden' },
  asks: [{ question: 'Start QQ-4?' }],
});
const questions = () => app.threads.openAsks().flatMap((a) => (a.kind === 'question' ? [a] : []));

describe('a question only in the majordomo’s reply', () => {
  it('is sent back once to ask it on a card, and the card it then opens ends the turn', async () => {
    const sent = await plays({
      say: 'Moss finished QQ-4. Which client is QQ-9 for?',
      sentBack: {
        tools: [
          tellPapa({
            text: 'Which client is QQ-9 for?',
            thread: { new: 'QQ-9’s client' },
            asks: [{ question: 'Which client is QQ-9 for?' }],
          }),
        ],
      },
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
    expect(questions()).toEqual([
      expect.objectContaining({ question: 'Which client is QQ-9 for?', waitsOn: 'papa' }),
    ]);
  });

  it('is sent back only once in a turn, even when it still asks nothing on a card', async () => {
    expect(await plays({ say: 'Shall I start QQ-4?', sentBack: { say: 'Shall I start QQ-4?' } })).toEqual([
      ASK_ON_A_CARD,
    ]);
    // The next turn may be sent back again.
    expect(await plays({ say: 'And QQ-5?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('may be sent back again after a turn that was stopped part-way', async () => {
    await app.agents.send(lead.id, PROMPTS.long);
    await until(() => app.agents.isBusy(lead.id));
    expect(app.lead.stopCheck('Shall I start QQ-4?')).toBe(ASK_ON_A_CARD);
    await app.agents.interrupt(lead.id);
    await idle();
    expect(await plays({ say: 'Shall I start QQ-5?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('is checked on quiet turns too (replies to agents’ exchanges)', async () => {
    expect(await plays({ say: 'Fern is done. Merge it?' }, true)).toEqual([ASK_ON_A_CARD]);
  });
});

describe('what is not sent back', () => {
  it.each([
    ['a reply that asks nothing', 'Moss finished QQ-4. The PR is open.'],
    ['a "?" only in code and links', 'It matches `a?b`; see [Why slow?](https://example.com/q?x=1).'],
    ['a quoted question', 'Fern asked "blue or green?" and I told her green.'],
  ])('%s', async (_, say) => {
    expect(await plays({ say })).toEqual([]);
  });

  it('a reply question when the turn raised an ask', async () => {
    const sent = await plays({
      tools: [startMe4],
      say: 'Start QQ-4?',
    });
    expect(sent).toEqual([]);
    expect(questions()).toHaveLength(1);
  });

  it('a reply question when the turn asks an open question again (updates)', async () => {
    await plays({ tools: [startMe4] });
    const [open] = questions();
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss is free now. Start QQ-4?',
          thread: open!.threadId,
          asks: [{ question: 'Start QQ-4 now?', updates: open!.id }],
        }),
      ],
      say: 'Start QQ-4 now?',
    });
    expect(sent).toEqual([]);
    expect(questions()).toEqual([expect.objectContaining({ id: open!.id, question: 'Start QQ-4 now?' })]);
  });

  it('a tell_papa with an ask whose text asks, when the reply asks nothing', async () => {
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss is done. Merge it?',
          thread: { new: 'Merge Moss’s work', room: 'Garden' },
          asks: [{ question: 'Merge it?' }],
        }),
      ],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([]);
  });
});

describe('asks that aren’t the majordomo’s own this turn', () => {
  const QQ5 = { id: 'QQ-5', title: 'Fix the footer', url: 'https://linear.app/x/issue/QQ-5' };
  /** Pip plans QQ-5; its report comes to the majordomo, whose turn on it plays `turn`; what that was sent back with. */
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
      .run({ phase: 'plan', agent: 'Pip', task: PROMPTS.hello, issue: QQ5 }, toolCall());
    await until(
      () => app.repos.delegations.list().every((d) => d.reportedAt !== null) && !majordomo.nextTurn,
    );
    await idle();
    return majordomo.sentBack.slice(before);
  };
  const PLAN = expect.objectContaining({ question: 'Choose a plan for QQ-5 "Fix the footer"' });

  /** The plans, told in QQ-5's thread with no ask of its own (the app's plan ask is waiting there), ending in a question. */
  const plans = tellPapa({
    text: 'Pip planned QQ-5: a footer of links. Go ahead with it?',
    thread: { issueId: 'QQ-5' },
  });

  it('plans compared, told with a question, aren’t sent back: their card has it', async () => {
    const sent = await planReport({ tools: [plans], say: 'Pip has a plan for QQ-5.' });
    expect(sent).toEqual([]);
    expect(questions()).toEqual([PLAN]);
  });

  it('plans compared don’t cover another question in the reply: it is sent back', async () => {
    const sent = await planReport({
      tools: [plans],
      say: 'Pip has a plan for QQ-5. Which Harvest project should it go on?',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
    expect(questions()).toEqual([PLAN]);
  });

  it('nor in a tell_papa in a thread of another room', async () => {
    mkdirSync(join(dir, 'Shed'));
    app.rooms.createWorkspaceRoom({ path: join(dir, 'Shed'), name: 'Shed' });
    const sent = await planReport({
      tools: [
        plans,
        tellPapa({ text: 'Shed is quiet. Shall I tidy it?', thread: { new: 'Tidy', room: 'Shed' } }),
      ],
      say: 'Pip has a plan for QQ-5.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('nor in a tell_papa in another thread of the same room', async () => {
    const sent = await planReport({
      tools: [
        tellPapa({
          text: 'Garden builds again. Shall I rerun its tests?',
          thread: { new: 'Garden’s build', room: 'Garden' },
        }),
        plans,
      ],
      say: 'Pip has a plan for QQ-5.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('nor is it sent back when that question has its own card', async () => {
    const question = 'Which Harvest project should QQ-5 go on?';
    const sent = await planReport({
      tools: [plans, tellPapa({ text: question, thread: { issueId: 'QQ-5' }, asks: [{ question }] })],
      say: 'Pip has a plan for QQ-5.',
    });
    expect(sent).toEqual([]);
    expect(questions()).toEqual(expect.arrayContaining([PLAN, expect.objectContaining({ question })]));
  });

  it('an ask open from an earlier turn doesn’t cover a new question: it is sent back', async () => {
    await plays({ tools: [startMe4] });
    expect(questions()).toHaveLength(1);
    expect(await plays({ say: 'Moss is free. Which client is QQ-9 for?' })).toEqual([ASK_ON_A_CARD]);
  });

  it('nor a question told with no ask in another thread of its room: it is sent back', async () => {
    await plays({ tools: [startMe4] });
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss is free in Garden. Shall it take QQ-9?',
          thread: { new: 'Moss', room: 'Garden' },
        }),
      ],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });
});

describe('tell_papa without an ask', () => {
  it('is sent back when its text asks', async () => {
    const sent = await plays({
      tools: [tellPapa({ text: 'Moss is done. Merge it?', thread: { new: 'Moss', room: 'Garden' } })],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('ends a turn with no text after it, and only its call gets no card', async () => {
    const sent = await plays({
      tools: [
        { name: 'list_threads' },
        tellPapa({ text: 'Moss is done; the PR is open.', thread: { new: 'Moss', room: 'Garden' } }),
      ],
    });
    expect(sent).toEqual([]);
    const said = app.repos.messages.list(lead.id).map((m) => m.body);
    expect(said).toContainEqual(expect.objectContaining({ type: 'tool', tool: 'mcp__estate__list_threads' }));
    expect(said.some((b) => b.type === 'tool' && b.tool === 'mcp__estate__tell_papa')).toBe(false);
    expect(said).toContainEqual(
      expect.objectContaining({ type: 'assistant', text: 'Moss is done; the PR is open.' }),
    );
  });

  it('is not when its text asks nothing', async () => {
    const sent = await plays({
      tools: [tellPapa({ text: 'Moss is done; the PR is open.', thread: { new: 'Moss', room: 'Garden' } })],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([]);
  });
});

describe('tell_papa with a notice', () => {
  const notices = () => app.threads.openAsks().flatMap((a) => (a.kind === 'notice' ? [a] : []));

  it('waits on the person and isn’t sent back when its text asks nothing', async () => {
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss’s branch was reset: its last hour is gone.',
          thread: { new: 'Moss', room: 'Garden' },
          asks: [{ notice: 'Moss’s branch was reset: its last hour is gone.' }],
        }),
      ],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([]);
    expect(notices().map((a) => [a.notice, a.waitsOn])).toEqual([
      ['Moss’s branch was reset: its last hour is gone.', 'papa'],
    ]);
  });

  it('doesn’t cover a question in its text: it is sent back', async () => {
    const sent = await plays({
      tools: [
        tellPapa({
          text: 'Moss’s branch was reset. Shall it start again?',
          thread: { new: 'Moss', room: 'Garden' },
          asks: [{ notice: 'Moss’s branch was reset.' }],
        }),
      ],
      say: 'Told you about Garden.',
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
  });

  it('is given on its own, never with a question', async () => {
    await plays({ say: 'Hello.' });
    const tell = app.lead.tools().find((t) => t.name === 'tell_papa')!;
    await expect(
      tell.run(
        {
          text: 'Moss’s branch was reset.',
          thread: { new: 'Moss', room: 'Garden' },
          asks: [{ notice: 'Moss’s branch was reset.', question: 'Start again?' }],
        },
        toolCall(),
      ),
    ).rejects.toThrow('Give notice on its own');
    expect(notices()).toEqual([]);
    expect(app.threads.openAsks()).toEqual([]);
  });

  it('tells the majordomo it waits until the person marks it seen', async () => {
    await plays({ say: 'Hello.' });
    const tell = app.lead.tools().find((t) => t.name === 'tell_papa')!;
    const out = await tell.run(
      {
        text: 'Moss’s branch was reset.',
        thread: { new: 'Moss', room: 'Garden' },
        asks: [{ notice: 'Moss’s branch was reset.' }],
      },
      toolCall(),
    );
    expect(out).toContain(
      `It gives notice ${notices()[0]!.id}: it waits on the person until they mark it seen`,
    );
    expect(out).not.toContain('It asks');
  });

  it('tells the majordomo which of a call’s asks wait for an answer and which to be marked seen', async () => {
    await plays({ say: 'Hello.' });
    const tell = app.lead.tools().find((t) => t.name === 'tell_papa')!;
    const out = await tell.run(
      {
        text: 'Moss’s branch was reset. Shall it start again?',
        thread: { new: 'Moss', room: 'Garden' },
        asks: [{ notice: 'Moss’s branch was reset.' }, { question: 'Shall it start again?' }],
      },
      toolCall(),
    );
    expect(out).toContain(`It asks ${questions()[0]!.id}: it waits on the person until they answer`);
    expect(out).toContain(
      `It gives notice ${notices()[0]!.id}: it waits on the person until they mark it seen`,
    );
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
    expect(onStop('Shall I start QQ-4?')).toBeUndefined();
  });
});

describe('the majordomo’s instructions', () => {
  it('make every question an ask, and say a reply question with none is sent back', async () => {
    await plays({ say: 'Hello.' });
    const prompt = engine.started.findLast((o) => o.agentId === lead.id)!.systemPromptAppend ?? '';
    expect(prompt).not.toMatch(/ask in your reply/i);
    expect(prompt).toContain(
      "Questions for the person: every one is an ask, never only in your reply or a tell_papa's text",
    );
    expect(prompt).toContain(
      "If your reply or a tell_papa's text asks something and you raised no ask that turn, the app sends you back",
    );
    expect(prompt).not.toContain('ask_papa');
  });
});

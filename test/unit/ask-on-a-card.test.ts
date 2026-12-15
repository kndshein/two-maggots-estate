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
const decisions = () => app.needsYou.list().flatMap((i) => (i.kind === 'decision' ? [i] : []));

describe('a question only in the majordomo’s reply', () => {
  it('is sent back once to ask it on a card, and the card it then opens ends the turn', async () => {
    const sent = await plays({
      say: 'Moss finished ME-4. Which client is ME-9 for?',
      sentBack: {
        tools: [
          tellPapa({
            text: 'Which client is ME-9 for?',
            decision: { question: 'Which client is ME-9 for?' },
          }),
        ],
      },
    });
    expect(sent).toEqual([ASK_ON_A_CARD]);
    expect(decisions()).toEqual([
      expect.objectContaining({ question: 'Which client is ME-9 for?', room: null }),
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

  it('is still sent back after an ask_papa call in the same turn', async () => {
    const turn = plays({
      tools: [{ name: 'ask_papa', args: { question: 'Blue or green?' } }],
      say: 'Green it is. Shall I start the footer too?',
    });
    await until(() => app.needsYou.list().some((i) => i.kind === 'question'));
    app.needsYou.answer(app.needsYou.list().find((i) => i.kind === 'question')!.id, 'Green');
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
    expect(decisions()).toHaveLength(1);
  });

  it('a reply question when the turn asks an open decision again (updates)', async () => {
    await plays({
      tools: [tellPapa({ text: 'Start ME-4?', room: 'Garden', decision: { question: 'Start ME-4?' } })],
    });
    const [open] = decisions();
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
    expect(decisions()).toEqual([expect.objectContaining({ id: open!.id, question: 'Start ME-4 now?' })]);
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

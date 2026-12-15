// Which decisions and rooms each message of the person's is about (ME-193), as
// the app wires it: what their words dim, what they close, and which agents
// may be told.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/main/app';
import type { Notice } from '../../src/core/notify/needs-you';
import type { Agent, IssueRef } from '../../src/shared/models';
import { repliedInMajordomosChat } from '../../src/shared/replied';
import { FakeEngine } from '../fakes/fake-engine';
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

const issue = (n: number): IssueRef => ({
  id: `ME-${n}`,
  title: `Issue ${n}`,
  url: `https://linear.app/x/issue/ME-${n}`,
});

describe('what the person’s messages are about', () => {
  let dir: string;
  let app: App;
  let engine: FakeEngine;
  let notices: Notice[];
  let lead: Agent;
  let garden: string;
  let shed: string;
  /** In Garden, on ME-1 and ME-2; in Shed, on ME-3. */
  let pip: Agent;
  let moss: Agent;
  let tansy: Agent;

  beforeEach(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-message-links-')));
    notices = [];
    engine = new FakeEngine();
    app = createApp({
      notify: (n) => notices.push(n),
      dataDir: join(dir, 'data'),
      engines: { claude: engine },
      processes: noProcesses,
      askModel: fakeNameModel().ask,
    });
    await app.refreshLogins();
    const room = (name: string) => {
      mkdirSync(join(dir, name));
      return app.rooms.createWorkspaceRoom({ path: join(dir, name), name }).id;
    };
    garden = room('Garden');
    shed = room('Shed');
    pip = await app.agents.create({ roomId: garden, name: 'Pip' });
    moss = await app.agents.create({ roomId: garden, name: 'Moss' });
    tansy = await app.agents.create({ roomId: shed, name: 'Tansy' });
    lead = app.agents.lead()!;
    await works(pip, 1);
    await works(moss, 2);
    await works(tansy, 3);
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
  /** Past this millisecond, so what comes next is later by time too. */
  const tick = () => new Promise((r) => setTimeout(r, 3));
  /** Nobody is working and the majordomo has heard all there is to. */
  const settled = () =>
    until(
      () =>
        app.agents.list().every((a) => !app.agents.isBusy(a.id)) &&
        !app.agents.queued(lead.id).length &&
        app.repos.delegations.list().every((d) => d.reportedAt !== null),
    );
  /** The majordomo has nothing left to say or read, whoever else is working. */
  const settledLead = () => until(() => !app.agents.isBusy(lead.id) && !app.agents.queued(lead.id).length);
  const works = async (agent: Agent, n: number) => {
    await app.lead.delegate({ direct: true, agent: agent.id, task: PROMPTS.hello, issue: issue(n) });
    await settled();
  };
  const decisions = () => app.needsYou.list().flatMap((i) => (i.kind === 'decision' ? [i] : []));
  const asked = (question: string) => decisions().find((d) => d.question === question)!;
  /** A reply of the majordomo's that asks these, each [room, issue number, question]. */
  const asks = async (...qs: Array<[string, number, string]>) => {
    for (const [room, n, question] of qs)
      await tool('tell_papa', {
        text: question,
        room,
        decision: { question, issueId: `ME-${n}` },
      });
    await replyEnds();
    for (const [, , question] of qs) expect(asked(question)).toBeDefined();
  };
  /** The majordomo's reply under way ends (the fake one only echoes). */
  const replyEnds = async () => {
    await app.agents.send(lead.id, 'A report.', { from: 'Bramble' });
    await settled();
    await tick();
  };
  const says = async (text: string) => {
    await tick();
    await app.agents.send(lead.id, text);
    await settled();
    await tick();
  };
  /** The majordomo's messages shown dimmed, of those with these texts. */
  const dimmed = (...texts: string[]) => {
    const messages = app.repos.messages.list(lead.id);
    const ids = repliedInMajordomosChat(
      messages,
      { links: app.repos.links.forAgent(lead.id), since: app.repos.links.since() },
      new Map(decisions().map((d) => [d.id, d])),
    );
    return messages.flatMap((m) =>
      m.body.type === 'assistant' && ids.has(m.id) && texts.includes(m.body.text) ? [m.body.text] : [],
    );
  };
  const open = () => decisions().map((d) => d.question);
  /** What the agent was sent after its first task. */
  const told = (agent: Agent) =>
    app.repos.messages
      .list(agent.id)
      .flatMap((m) => (m.body.type === 'user' ? [m.body.text] : []))
      .slice(1);
  const instructs = async (agent: Agent, n: number, task: string, direct = true) => {
    const out = await tool('delegate', { agent: agent.name, task, issue: issue(n), direct });
    await settled();
    return out;
  };

  const MERGE = 'Merge the footer?';
  const COLOUR = 'Which colour for the gate?';
  const SIGN = 'Put up the new sign?';

  it('closes and dims every decision one message settles, across rooms, and each agent gets its own part', async () => {
    await asks(['Garden', 1, MERGE], ['Shed', 3, SIGN]);
    expect(dimmed(MERGE, SIGN)).toEqual([]);
    await says('Merge the footer after lunch. The sign goes by the back door.');
    const ids = [asked(MERGE).id, asked(SIGN).id];
    await tool('about_issue', { issues: [], decisions: ids });
    expect(dimmed(MERGE, SIGN)).toEqual([MERGE, SIGN]);
    await tool('decided', { decisionIds: [ids[0]], quote: 'Merge the footer after lunch' });
    await tool('decided', { decisionIds: [ids[1]], quote: 'The sign goes by the back door' });
    expect(open()).toEqual([]);
    expect(dimmed(MERGE, SIGN)).toEqual([MERGE, SIGN]);

    // Neither the other's words nor the whole message.
    await expect(instructs(tansy, 3, 'They said: "merge the footer after lunch"')).rejects.toThrow(
      /the person's words about something else than ME-3/,
    );
    await expect(
      instructs(pip, 1, 'Merge the footer after lunch. The sign goes by the back door.'),
    ).rejects.toThrow(/something else than ME-1/);
    expect([told(pip), told(tansy)]).toEqual([[], []]);
    await instructs(pip, 1, 'Merge the footer after lunch.');
    await instructs(tansy, 3, 'The sign goes by the back door.');
    expect(told(pip)).toEqual([expect.stringContaining('Merge the footer after lunch.')]);
    expect(told(tansy)).toEqual([expect.stringContaining('The sign goes by the back door.')]);
  });

  it('closes and dims only the one a message settles: the others stay open, bright, and their agents hear nothing', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR], ['Shed', 3, SIGN]);
    await says('Merge the footer after lunch');
    await tool('about_issue', { decisions: [asked(MERGE).id] });
    // The other one in the same room too.
    expect(dimmed(MERGE, COLOUR, SIGN)).toEqual([MERGE]);
    await tool('decided', { decisionIds: [asked(MERGE).id], quote: 'Merge the footer after lunch' });
    expect(open()).toEqual([COLOUR, SIGN]);
    expect(dimmed(MERGE, COLOUR, SIGN)).toEqual([MERGE]);

    await expect(instructs(moss, 2, 'Go on with the gate.')).rejects.toThrow(
      /"Which colour for the gate\?" \(decision \S+\) still waits on the person.*Nothing was sent/,
    );
    await expect(instructs(tansy, 3, 'Go on with the sign.')).rejects.toThrow(/still waits on the person/);
    await instructs(pip, 1, 'Merge it after lunch.');
    expect([told(pip).length, told(moss), told(tansy)]).toEqual([1, [], []]);
    expect(open()).toEqual([COLOUR, SIGN]);
  });

  it('doesn’t stop the majordomo instructing agents after a report, which holds none of the person’s words', async () => {
    await asks(['Garden', 2, COLOUR]);
    await says('Where is the list of seeds?');
    await tool('about_issue', { none: true });
    await replyEnds();
    await instructs(moss, 2, 'Fix the failing check.');
    expect(told(moss)).toHaveLength(1);
    expect(open()).toEqual([COLOUR]);
  });

  it('leaves a decision open when more work is handed out on its issue, until they make it', async () => {
    await asks(['Garden', 1, MERGE]);
    await says('Make the footer links bigger first');
    await tool('about_issue', { issues: [issue(1)] });
    await instructs(pip, 1, 'Make the footer links bigger.');
    expect(open()).toEqual([MERGE]);
    expect(dimmed(MERGE)).toEqual([]);
    await tool('release_issue', { issueId: 'ME-1' });
    expect(open()).toEqual([]);
  });

  it('dims only the room’s messages when a message about it settles nothing, and only those before it', async () => {
    const news = ['Garden news', 'Shed news', 'Harvest news'];
    await tool('tell_papa', { text: news[0], room: 'Garden' });
    await tool('tell_papa', { text: news[1], room: 'Shed' });
    await tool('tell_papa', { text: news[2] });
    await asks(['Garden', 2, COLOUR]);
    await says('How is the garden looking?');
    expect(dimmed(...news, COLOUR)).toEqual([]);
    const out = await tool('about_issue', { none: true, rooms: ['Garden'] });
    expect(out).not.toMatch(/Still waiting/);
    expect(dimmed(...news, COLOUR)).toEqual(['Garden news']);
    await tool('tell_papa', { text: 'More garden news', room: 'Garden' });
    expect(dimmed(...news, 'More garden news')).toEqual(['Garden news']);
    // Said again: it replaces what was said, and dims what's about no room.
    await tool('about_issue', { none: true });
    expect(dimmed(...news, COLOUR)).toEqual(['Harvest news']);
  });

  it('dims and closes nothing while it isn’t clear what a message is about', async () => {
    await tool('tell_papa', { text: 'Garden news', room: 'Garden' });
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR], ['Shed', 3, SIGN]);
    await says('Yes, do it');
    expect(dimmed('Garden news', MERGE, COLOUR, SIGN)).toEqual([]);
    expect(open()).toEqual([MERGE, COLOUR, SIGN]);
    // About an issue: the majordomo hears what still waits there, and nothing asked dims.
    const out = await tool('about_issue', { issues: [issue(1)] });
    expect(out).toContain(`decision ${asked(MERGE).id} ("${MERGE}")`);
    expect(out).not.toContain(COLOUR);
    expect(dimmed('Garden news', MERGE, COLOUR, SIGN)).toEqual(['Garden news']);
    expect(open()).toEqual([MERGE, COLOUR, SIGN]);
  });

  it('counts an answer from a Needs-you card for that card only', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
    await tick();
    await app.needsYou.reply(asked(COLOUR).id, 'Merge green and blue paint');
    await settled();
    expect(dimmed(MERGE, COLOUR)).toEqual([COLOUR]);
    expect(asked(COLOUR).answeredAt).toBeDefined();
    expect(asked(MERGE)).not.toHaveProperty('answeredAt');
    await expect(tool('about_issue', { decisions: [asked(MERGE).id] })).rejects.toThrow(
      /their answer from Needs-you to "Which colour for the gate\?"/,
    );
    await expect(
      tool('decided', { decisionIds: [asked(MERGE).id], quote: 'Merge green and blue paint' }),
    ).rejects.toThrow(/answers only that decision/);
    await expect(instructs(pip, 1, 'Go on.')).rejects.toThrow(
      /still waits on the person, and their message is their answer from Needs-you to "Which colour/,
    );
    // Its own agent may be told at once.
    await instructs(moss, 2, 'Merge green and blue paint.');
    await tool('decided', { decisionIds: [asked(COLOUR).id], quote: 'Merge green and blue paint' });
    expect(open()).toEqual([MERGE]);
    expect(dimmed(MERGE, COLOUR)).toEqual([COLOUR]);
  });

  it('closes a decision with an answer from its card that waited while it was asked again', async () => {
    await asks(['Garden', 1, MERGE]);
    const { id } = asked(MERGE);
    // The majordomo is writing: the answer waits in its queue.
    const slow = app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
    await until(() => app.agents.isBusy(lead.id));
    await app.needsYou.reply(id, 'Merge the footer after lunch');
    await tick();
    await tool('tell_papa', {
      text: 'Merge tonight?',
      room: 'Garden',
      decision: { question: 'Merge the footer tonight?', issueId: 'ME-1', updates: id },
    });
    await app.agents.interrupt(lead.id);
    await slow.catch(() => undefined);
    await settled();
    const again = asked('Merge the footer tonight?');
    expect(again.id).toBe(id);
    expect(again.answeredAt).toBeDefined();
    await tool('decided', { decisionIds: [id], quote: 'Merge the footer after lunch' });
    expect(open()).toEqual([]);
  });

  it('holds an agent’s instructions to its own issue when the hand-out names none', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
    await says('Merge the footer after lunch');
    await tool('decided', { decisionIds: [asked(MERGE).id], quote: 'Merge the footer after lunch' });
    const bare = async (agent: string, task: string) => {
      await tool('delegate', { agent, task, phase: 'ask' });
      await settled();
    };
    await expect(bare('Moss', 'They said: merge the footer after lunch')).rejects.toThrow(
      /something else than ME-2/,
    );
    expect(told(moss)).toEqual([]);
    // A question of the majordomo's own may still go to an agent that waits.
    await bare('Moss', 'Which branch is the gate on?');
    await bare('Pip', 'Merge the footer after lunch');
    expect([told(moss).length, told(pip).length]).toEqual([1, 1]);
    expect(open()).toEqual([COLOUR]);
  });

  it('gives each agent the words that settled both their decisions, when each was closed with them', async () => {
    await asks(['Garden', 1, MERGE], ['Shed', 3, SIGN]);
    const both = 'Wait for the rain to stop';
    await says(`${both}, then tell me how it went`);
    await tool('decided', { decisionIds: [asked(MERGE).id], quote: both });
    await tool('decided', { decisionIds: [asked(SIGN).id], quote: both });
    await instructs(pip, 1, `${both}.`);
    await instructs(tansy, 3, `${both}.`);
    expect([told(pip).length, told(tansy).length]).toEqual([1, 1]);
  });

  it('doesn’t ask again what they decided in the same reply, but keeps what newer words must answer', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
    await says('Merge the footer after lunch');
    const again = (q: string, n: number, id: string) =>
      tool('tell_papa', {
        text: q,
        room: 'Garden',
        decision: { question: q, issueId: `ME-${n}`, updates: id },
      });
    await tick();
    const merge = asked(MERGE).id;
    const colour = asked(COLOUR).id;
    await again('Tonight?', 1, merge);
    await again('Green or blue?', 2, colour);
    await tick();
    // Their earlier words can't answer what it asks now.
    await tool('decided', { decisionIds: [merge], quote: 'Merge the footer after lunch' });
    const answer = tool('ask_papa', { question: 'Which colour?', options: ['The green one', 'Blue'] });
    await until(() => app.needsYou.list().some((i) => i.kind === 'question'));
    app.needsYou.answer(app.needsYou.list().find((i) => i.kind === 'question')!.id, 'The green one');
    await answer;
    await tool('decided', { decisionIds: [colour], quote: 'The green one' });
    await replyEnds();
    expect(open()).toEqual(['Tonight?']);
  });

  it('starts a plan they chose in an ask_papa answer, but not after one about something else', async () => {
    app.settings.set('rooms.issueLimit', 10);
    await tool('delegate', { phase: 'plan', agent: 'Pip', task: PROMPTS.hello, issue: issue(5) });
    await settled();
    await tick();
    const [card] = decisions();
    const answers = async (question: string, option: string) => {
      const answer = tool('ask_papa', { question, options: [option, 'Neither'] });
      await until(() => app.needsYou.list().some((i) => i.kind === 'question'));
      app.needsYou.answer(app.needsYou.list().find((i) => i.kind === 'question')!.id, option);
      await answer;
    };
    await answers('Which Harvest project?', 'Pickles');
    await expect(instructs(pip, 5, 'Go ahead.', false)).rejects.toThrow(/Work starts only once/);
    await answers('Which plan?', 'Go with that plan');
    await tool('decided', { decisionIds: [card!.id], quote: 'Go with that plan' });
    await instructs(pip, 5, 'Go ahead with your plan.', false);
    expect(told(pip)).toContainEqual(expect.stringContaining('Go ahead with your plan.'));
    expect(open()).toEqual([]);
  });

  it('lets an agent be asked the person’s own question when the hand-out names no issue', async () => {
    const question = 'Why do the footer and the gate both fail on phones?';
    await says(question);
    await tool('about_issue', { issues: [issue(1), issue(3)] });
    await tool('delegate', { agent: 'Moss', task: question, phase: 'ask' });
    await settled();
    expect(told(moss)).toHaveLength(1);
  });

  it('dims nothing for a message the majordomo can’t place, until it says what it’s about', async () => {
    await tool('tell_papa', { text: 'Harvest news' });
    await asks(['Garden', 1, MERGE]);
    await says('Yes, do it');
    await expect(tool('about_issue', { unclear: true, none: true })).rejects.toThrow(/on its own/);
    await tool('about_issue', { none: true });
    expect(dimmed('Harvest news', MERGE)).toEqual(['Harvest news']);
    await tool('about_issue', { unclear: true });
    expect(dimmed('Harvest news', MERGE)).toEqual([]);
    await expect(instructs(pip, 1, 'Go on.')).rejects.toThrow(/still waits on the person/);
    await tool('about_issue', { decisions: [asked(MERGE).id] });
    expect(dimmed('Harvest news', MERGE)).toEqual([MERGE]);
  });

  it('forgets what it first said a message is about once it says otherwise', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
    await says('Make the links bigger first');
    await tool('about_issue', { issues: [issue(2)] });
    await tool('about_issue', { issues: [issue(1)] });
    await expect(instructs(moss, 2, 'Go on.')).rejects.toThrow(/haven't said their message is about ME-2/);
    await instructs(pip, 1, 'Make the links bigger.');
    expect(told(pip)).toHaveLength(1);
  });

  it('only matches a message to a decision that was open when they wrote it', async () => {
    await says('Merge the footer');
    await asks(['Garden', 1, MERGE]);
    await expect(tool('about_issue', { decisions: [asked(MERGE).id] })).rejects.toThrow(
      /wrote that before you asked/,
    );
    await expect(tool('about_issue', { decisions: ['gone'] })).rejects.toThrow(/isn't open/);
    expect(dimmed(MERGE)).toEqual([]);
  });

  it('asks a second question on an issue as one of its own, never in the first one’s place', async () => {
    await asks(['Garden', 1, MERGE]);
    const first = asked(MERGE).id;
    const second = { question: 'Which font for the footer?', issueId: 'ME-1' };
    const before = app.repos.messages.list(lead.id).length;
    await expect(tool('tell_papa', { text: 'Font', room: 'Garden', decision: second })).rejects.toThrow(
      new RegExp(`decision ${first} .*updates.*separate: true.*Nothing was shown`),
    );
    expect(app.repos.messages.list(lead.id)).toHaveLength(before);
    await tool('tell_papa', { text: 'Font', room: 'Garden', decision: { ...second, separate: true } });
    await replyEnds();
    expect(open()).toEqual([MERGE, second.question]);

    // Asked again: the same one, bright once more though they had replied.
    await says('When would it go live?');
    await tool('about_issue', { decisions: [first] });
    expect(dimmed(MERGE, 'Font')).toEqual([MERGE]);
    const again = 'Merge the footer tonight?';
    await tool('tell_papa', {
      text: again,
      room: 'Garden',
      decision: { question: again, issueId: 'ME-1', updates: first },
    });
    await replyEnds();
    expect(decisions().map((d) => [d.id === first, d.question])).toEqual([
      [true, again],
      [false, second.question],
    ]);
    expect(asked(again)).not.toHaveProperty('answeredAt');
    expect(dimmed(again, 'Font')).toEqual([]);
  });

  it('refuses a second question on a decision this same reply already asks', async () => {
    await tool('tell_papa', { text: 'One', room: 'Garden', decision: { question: MERGE, issueId: 'ME-1' } });
    await expect(
      tool('tell_papa', {
        text: 'Two',
        room: 'Garden',
        decision: { question: 'And the font?', issueId: 'ME-1' },
      }),
    ).rejects.toThrow(/Already waiting on the person in Garden: decision \S+ \(ME-1, /);
    await replyEnds();
    expect(open()).toEqual([MERGE]);
  });

  describe('a question on no issue (ME-203)', () => {
    const HAT = 'Which hat for the scarecrow?';
    const SCARF = 'Which scarf for the scarecrow?';

    it('is refused while one about its room is open, and taken as that one asked again or as another', async () => {
      await tool('tell_papa', { text: HAT, room: 'Garden', decision: { question: HAT } });
      await replyEnds();
      const { id } = asked(HAT);
      const before = app.repos.messages.list(lead.id).length;
      await expect(
        tool('tell_papa', { text: SCARF, room: 'Garden', decision: { question: SCARF } }),
      ).rejects.toThrow(
        new RegExp(
          `Already waiting on the person in Garden: decision ${id} \\(on no issue, "${HAT.replace('?', '\\?')}"\\).*updates.*separate: true.*Nothing was shown`,
        ),
      );
      expect(app.repos.messages.list(lead.id)).toHaveLength(before);

      const both = 'Which hat and scarf for the scarecrow?';
      await tool('tell_papa', { text: both, room: 'Garden', decision: { question: both, updates: id } });
      await replyEnds();
      expect(decisions().map((d) => [d.id, d.question])).toEqual([[id, both]]);

      await tool('tell_papa', { text: SCARF, room: 'Garden', decision: { question: SCARF, separate: true } });
      await replyEnds();
      expect(open()).toEqual([both, SCARF]);
    });

    it('is compared with one on an issue in its room, either way round, and not with another room’s', async () => {
      await asks(['Garden', 1, MERGE]);
      await expect(
        tool('tell_papa', { text: HAT, room: 'Garden', decision: { question: HAT } }),
      ).rejects.toThrow(new RegExp(`in Garden: decision ${asked(MERGE).id} `));
      await tool('tell_papa', { text: HAT, room: 'Shed', decision: { question: HAT } });
      await replyEnds();
      await expect(
        tool('tell_papa', { text: SIGN, room: 'Shed', decision: { question: SIGN, issueId: 'ME-3' } }),
      ).rejects.toThrow(new RegExp(`in Shed: decision ${asked(HAT).id} \\(on no issue, `));
      expect(open()).toEqual([MERGE, HAT]);
    });

    it('about no room is refused while another about no room is open', async () => {
      await tool('tell_papa', { text: HAT, decision: { question: HAT } });
      await replyEnds();
      await expect(tool('tell_papa', { text: SCARF, decision: { question: SCARF } })).rejects.toThrow(
        new RegExp(`about no room: decision ${asked(HAT).id} `),
      );
      // One about a room isn't one about none.
      await tool('tell_papa', { text: SCARF, room: 'Garden', decision: { question: SCARF } });
      await replyEnds();
      await tool('tell_papa', { text: 'Gloves?', decision: { question: 'Gloves?', separate: true } });
      await replyEnds();
      expect(open()).toEqual([HAT, SCARF, 'Gloves?']);
    });

    it('is refused beside one this same reply already asks about the room', async () => {
      await tool('tell_papa', { text: HAT, room: 'Garden', decision: { question: HAT } });
      await expect(
        tool('tell_papa', { text: SCARF, room: 'Garden', decision: { question: SCARF } }),
      ).rejects.toThrow(/Already waiting on the person in Garden/);
      await replyEnds();
      expect(open()).toEqual([HAT]);
    });

    it('is compared with plans on no issue in its room, which aren’t on another issue', async () => {
      app.settings.set('rooms.issueLimit', 3);
      await app.lead.plan({ room: 'Garden', task: PROMPTS.hello });
      await until(() => decisions().some((d) => d.plan));
      await settled();
      const plan = decisions().find((d) => d.plan)!;
      expect(plan.issue).toBeUndefined();
      await expect(
        tool('tell_papa', { text: HAT, room: 'Garden', decision: { question: HAT } }),
      ).rejects.toThrow(new RegExp(`in Garden: decision ${plan.id} \\(on no issue, `));
      await tool('tell_papa', {
        text: MERGE,
        room: 'Garden',
        decision: { question: MERGE, issueId: 'ME-1' },
      });
      await replyEnds();
      expect(open()).toContain(MERGE);
    });
  });

  it('refuses a blank issueId, rather than taking it as no issue', async () => {
    await expect(
      tool('tell_papa', {
        text: 'Which rake?',
        room: 'Garden',
        decision: { question: 'Which rake?', issueId: '  ' },
      }),
    ).rejects.toThrow(/issueId is blank.*Nothing was shown/);
    await replyEnds();
    expect(open()).toEqual([]);
  });

  it('matches issueId to the issue whatever its case or the spaces around it', async () => {
    await tool('tell_papa', {
      text: MERGE,
      room: 'Garden',
      decision: { question: MERGE, issueId: ' me-1 ' },
    });
    await replyEnds();
    expect(asked(MERGE).issue?.id).toBe('ME-1');
    await expect(
      tool('tell_papa', { text: COLOUR, room: 'Garden', decision: { question: COLOUR, issueId: 'Me-1' } }),
    ).rejects.toThrow(new RegExp(`in Garden: decision ${asked(MERGE).id} \\(ME-1, `));
  });

  it('refuses updates and separate together, as they say opposite things', async () => {
    await asks(['Garden', 1, MERGE]);
    const { id } = asked(MERGE);
    const before = app.repos.messages.list(lead.id).length;
    await expect(
      tool('tell_papa', {
        text: COLOUR,
        room: 'Garden',
        decision: { question: COLOUR, issueId: 'ME-1', updates: id, separate: true },
      }),
    ).rejects.toThrow(/updates .* or separate: true .*not both\. Nothing was shown/);
    expect(app.repos.messages.list(lead.id)).toHaveLength(before);
    await replyEnds();
    expect(decisions().map((d) => [d.id, d.question])).toEqual([[id, MERGE]]);
  });

  it('lets the person dismiss a duplicate card without it counting as an answer', async () => {
    await asks(['Garden', 1, MERGE]);
    await tool('tell_papa', {
      text: 'Merge it?',
      room: 'Garden',
      decision: { question: 'Merge the footer, or wait?', issueId: 'ME-1', separate: true },
    });
    await replyEnds();
    const { id } = asked('Merge the footer, or wait?');
    const before = app.repos.messages.list(lead.id).length;
    app.needsYou.dismiss(id);
    await settled();
    expect(open()).toEqual([MERGE]);
    // Nothing goes to the majordomo, and nothing is kept as their answer to it.
    expect(app.repos.messages.list(lead.id)).toHaveLength(before);
    expect(app.repos.needsYou.get(id)).not.toHaveProperty('answer');
    expect(
      app.repos.links
        .forAgent(lead.id)
        .filter((l) => l.decisionId === id && l.role !== 'asks')
        .map((l) => l.role),
    ).toEqual([]);
    expect(await tool('list_decisions')).not.toContain(id);
    await expect(
      tool('tell_papa', {
        text: 'Merge it?',
        room: 'Garden',
        decision: { question: 'Merge the footer, or wait?', updates: id },
      }),
    ).rejects.toThrow(/isn't open/);
  });

  it('keeps one card for queued work, whether the app or the majordomo asks about it', async () => {
    app.settings.set('rooms.issueLimit', 2);
    const queued = await app.lead.delegate({
      direct: true,
      agent: pip.id,
      task: PROMPTS.hello,
      issue: issue(4),
    });
    const queuedId = /Queued id: (\S+)/.exec(queued)?.[1];
    expect(queuedId).toBeDefined();
    await app.time.done('ME-1', 'majordomo');
    const start = 'Start ME-4 "Issue 4" in Garden?';
    await until(() => open().includes(start));
    await settled();
    const { id } = asked(start);
    // It can name the queued issue now, so it's told one is open.
    await expect(
      tool('tell_papa', {
        text: 'Start it?',
        room: 'Garden',
        decision: { question: 'Go?', issueId: 'ME-4' },
      }),
    ).rejects.toThrow(new RegExp(`decision ${id} `));
    // Nor can it slip a second card past it by naming no issue.
    await expect(
      tool('tell_papa', { text: 'Start it?', room: 'Garden', decision: { question: 'Go?' } }),
    ).rejects.toThrow(new RegExp(`in Garden: decision ${id} `));
    await tool('tell_papa', {
      text: 'Start it?',
      room: 'Garden',
      decision: { question: 'Start the gate work now?', issueId: 'ME-4', updates: id },
    });
    await replyEnds();
    expect(decisions().map((d) => [d.id, d.question, d.queuedId])).toEqual([
      [id, 'Start the gate work now?', queuedId],
    ]);
    await tool('drop_queued', { queuedId });
    expect(open()).toEqual([]);
  });

  it('keeps one card for queued work the majordomo had asked about before the app does', async () => {
    app.settings.set('rooms.issueLimit', 2);
    const queued = await app.lead.delegate({
      direct: true,
      agent: pip.id,
      task: PROMPTS.hello,
      issue: issue(4),
    });
    const queuedId = /Queued id: (\S+)/.exec(queued)?.[1];
    const mine = 'Start the gate work next?';
    await tool('tell_papa', { text: mine, room: 'Garden', decision: { question: mine, issueId: 'ME-4' } });
    await replyEnds();
    const { id } = asked(mine);
    // In the reply to the app's ask, as that tells it to.
    const send = app.agents.send.bind(app.agents);
    let told = '';
    app.agents.send = async (to, text, opts) => {
      const sent = await send(to, text, opts);
      if (to === lead.id && text.startsWith('A slot is free')) {
        told = text;
        await tool('tell_papa', {
          text: 'A slot is free. Start it?',
          room: 'Garden',
          decision: { question: 'Start the gate work now?', issueId: 'ME-4', updates: id, queuedId },
        });
      }
      return sent;
    };
    await app.time.done('ME-1', 'majordomo');
    await until(() => open().includes('Start the gate work now?'));
    await settled();
    expect(told).toContain(`decision ${id} ("${mine}")`);
    expect(decisions().map((d) => [d.id, d.question, d.queuedId])).toEqual([
      [id, 'Start the gate work now?', queuedId],
    ]);
    await tool('drop_queued', { queuedId });
    expect(open()).toEqual([]);
  });

  it('keeps one “Choose a plan” card through a planner’s answer to their question, until work on it is handed out', async () => {
    const plan = (task: string) =>
      tool('delegate', { phase: 'plan', agent: 'Pip', task, issue: issue(5) }).then(settled);
    app.settings.set('rooms.issueLimit', 10);
    await plan(PROMPTS.hello);
    const [card] = decisions();
    expect(open()).toEqual(['Choose a plan for ME-5 "Issue 5"']);
    await tick();

    await says('Would it work on a phone?');
    // Not yet theirs to pass on as work: nothing says it's about this plan.
    await expect(instructs(pip, 5, 'Do it.')).rejects.toThrow();
    await tool('about_issue', { decisions: [card!.id] });
    expect(asked(card!.question).answeredAt).toBeDefined();
    const raised = asked(card!.question).messageId;
    await plan('Would it work on a phone?');
    // The same card, asked again by the answer's report, so it waits on them once more.
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0]).toMatchObject({ id: card!.id, question: card!.question });
    expect(decisions()[0]!.messageId).not.toBe(raised);
    expect(decisions()[0]).not.toHaveProperty('answeredAt');

    await says('Go with that plan');
    // About its issue isn't yet an answer to its decision.
    await tool('about_issue', { issues: [issue(5)] });
    await expect(instructs(pip, 5, 'Go ahead with your plan.', false)).rejects.toThrow(
      /Work starts only once/,
    );
    await tool('about_issue', { decisions: [card!.id] });
    await instructs(pip, 5, 'Go ahead with your plan.');
    expect(open()).toEqual([]);
  });

  it('takes an ask_papa answer as about the rooms the question named', async () => {
    await tool('tell_papa', { text: 'Garden news', room: 'Garden' });
    await tool('tell_papa', { text: 'Shed news', room: 'Shed' });
    await replyEnds();
    const answer = tool('ask_papa', { question: 'Which first?', options: ['A', 'B'], rooms: ['Garden'] });
    const question = () => app.needsYou.list().find((i) => i.kind === 'question');
    await until(() => Boolean(question()));
    app.needsYou.answer(question()!.id, 'A');
    await answer;
    expect(dimmed('Garden news', 'Shed news')).toEqual(['Garden news']);
  });

  it('holds after a restart, as it’s kept with the messages', async () => {
    await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
    await says('Merge the footer after lunch');
    await tool('about_issue', { decisions: [asked(MERGE).id] });
    await app.close();
    app = createApp({
      dataDir: join(dir, 'data'),
      engines: { claude: new FakeEngine() },
      processes: noProcesses,
      askModel: fakeNameModel().ask,
    });
    expect(dimmed(MERGE, COLOUR)).toEqual([MERGE]);
    expect(asked(MERGE).answeredAt).toBeDefined();
    expect(asked(COLOUR)).not.toHaveProperty('answeredAt');
  });

  describe('an answered card', () => {
    const lists = () => app.needsYou.waiting().flatMap((i) => (i.kind === 'decision' ? [i.question] : []));
    /** Who said what on the decision's thread, as its card shows it. */
    const thread = (question: string) =>
      asked(question).thread?.map(({ body }) =>
        body.type === 'user' || body.type === 'assistant'
          ? `${body.type === 'user' && !body.from ? 'You' : 'Majordomo'}: ${body.text}`
          : body.type,
      );
    const answer = async (question: string, text: string) => {
      await tick();
      await app.needsYou.reply(asked(question).id, text);
    };
    /** The majordomo's reply is under way until `rests`. */
    const busy = async () => {
      await app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
      await until(() => app.agents.isBusy(lead.id));
    };
    const rests = async () => {
      await app.agents.interrupt(lead.id);
      await settled();
    };
    /** Hands Pip work on ME-1 that goes on until it's interrupted. */
    const starts = () =>
      app.lead.delegate({ direct: true, agent: pip.id, task: PROMPTS.long, issue: issue(1) });
    const running = () => app.repos.delegations.list({ status: 'running' })[0]!;
    /** Every list the window was sent since, as the questions waiting in it. */
    const watch = () => {
      const seen: string[][] = [];
      app.hub.subscribe((e) => {
        if (e.type === 'needs-you-changed')
          seen.push(e.items.flatMap((i) => (i.kind === 'decision' && !i.inHand ? [i.question] : [])));
      });
      return seen;
    };

    it('leaves at once, while its answer is still on its way, and only it', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await busy();
      const seen = watch();
      await answer(MERGE, 'Merge it after lunch');
      expect(app.agents.queued(lead.id)).toHaveLength(1);
      expect(lists()).toEqual([COLOUR]);
      // Still open: only their words settling it close it.
      expect(open()).toEqual([MERGE, COLOUR]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((s) => !s.includes(MERGE))).toBe(true);
      await rests();
    });

    it('never flashes back as its answer leaves the queue and is read', async () => {
      await asks(['Garden', 1, MERGE]);
      await busy();
      await answer(MERGE, PROMPTS.long);
      const seen = watch();
      await app.agents.interrupt(lead.id);
      await until(() => app.repos.links.answeredAt().has(asked(MERGE).id));
      expect(app.agents.isBusy(lead.id)).toBe(true);
      expect(lists()).toEqual([]);
      expect(seen.flat()).toEqual([]);
      await rests();
    });

    it('comes back when the majordomo’s reply ends with it open and nothing being done', async () => {
      await asks(['Garden', 1, MERGE]);
      const seen = watch();
      await answer(MERGE, 'What would that change?');
      await settled();
      expect(lists()).toEqual([MERGE]);
      expect(seen.at(-1)).toEqual([MERGE]);
      expect(asked(MERGE).answeredAt).toBeDefined();
      expect(thread(MERGE)).toEqual([`Majordomo: ${MERGE}`, 'You: What would that change?']);
    });

    it('comes back when the answer is taken out of the queue', async () => {
      await asks(['Garden', 1, MERGE]);
      await busy();
      await answer(MERGE, 'Merge it');
      const seen = watch();
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      expect(lists()).toEqual([MERGE]);
      expect(seen.at(-1)).toEqual([MERGE]);
      expect(thread(MERGE)).toEqual([`Majordomo: ${MERGE}`]);
      await rests();
    });

    it('leaves on a chat message once the majordomo says it’s about it, not before', async () => {
      await asks(['Garden', 1, MERGE], ['Shed', 3, SIGN]);
      await app.agents.send(lead.id, PROMPTS.long);
      await until(() => app.agents.isBusy(lead.id));
      expect(lists()).toEqual([MERGE, SIGN]);
      await tool('about_issue', { decisions: [asked(MERGE).id] });
      expect(lists()).toEqual([SIGN]);
      await rests();
      expect(lists()).toEqual([MERGE, SIGN]);
    });

    it('comes back with the whole thread, and notifies, when the majordomo follows up', async () => {
      await asks(['Garden', 1, MERGE]);
      const { id } = asked(MERGE);
      await answer(MERGE, 'What would that change?');
      await settled();
      await answer(MERGE, PROMPTS.long);
      await tool('tell_papa', {
        text: 'The links get bigger. Merge it?',
        room: 'Garden',
        decision: { question: MERGE, issueId: 'ME-1', updates: id },
      });
      expect(lists()).toEqual([]);
      const before = notices.length;
      await rests();
      expect(lists()).toEqual([MERGE]);
      expect(notices.slice(before)).toMatchObject([{ title: 'Garden waits on you', body: MERGE }]);
      expect(asked(MERGE)).not.toHaveProperty('answeredAt');
      expect(thread(MERGE)).toEqual([
        `Majordomo: ${MERGE}`,
        'You: What would that change?',
        `You: ${PROMPTS.long}`,
        'Majordomo: The links get bigger. Merge it?',
      ]);
    });

    it('doesn’t notify about a follow-up while an answer to it is still on its way', async () => {
      await asks(['Garden', 1, MERGE]);
      const { id } = asked(MERGE);
      await busy();
      await tool('tell_papa', {
        text: 'It can go now. Merge it?',
        room: 'Garden',
        decision: { question: MERGE, issueId: 'ME-1', updates: id },
      });
      await answer(MERGE, PROMPTS.long);
      const before = notices.length;
      await app.agents.interrupt(lead.id);
      await until(() => !app.agents.queued(lead.id).length && app.agents.isBusy(lead.id));
      expect(lists()).toEqual([]);
      expect(notices.slice(before)).toEqual([]);
      await rests();
      expect(lists()).toEqual([MERGE]);
    });

    it('stays away while work handed out from its answer runs, whatever else its agent is on', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      // Answered too, but the work isn't for it.
      await answer(COLOUR, 'Not sure yet');
      await settled();
      await answer(MERGE, 'Have Moss check the links first');
      // No issue named; Moss is on ME-2.
      await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await settledLead();
      expect(lists()).toEqual([COLOUR]);
      await app.agents.interrupt(moss.id);
      await settled();
      expect(lists()).toEqual([MERGE, COLOUR]);
    });

    it('takes work handed out after a report as for the issue its agent is on, not their latest answer', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await answer(COLOUR, 'Not sure yet');
      await settled();
      await answer(MERGE, 'Let me think');
      await settled();
      await app.agents.send(lead.id, 'The paint is dry.', { from: 'Moss' });
      await settled();
      await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long });
      await settledLead();
      expect(lists()).toEqual([MERGE]);
      await app.agents.interrupt(moss.id);
      await settled();
      expect(lists()).toEqual([MERGE, COLOUR]);
    });

    it('isn’t kept away by work handed out after a report when nothing ties that work to it', async () => {
      const HAT = 'Which hat for the scarecrow?';
      await tool('tell_papa', { text: HAT, room: 'Garden', decision: { question: HAT } });
      await replyEnds();
      await answer(HAT, 'Not sure yet');
      await settled();
      await app.agents.send(lead.id, 'The paint is dry.', { from: 'Moss' });
      await settled();
      await app.lead.delegate({ direct: true, agent: moss.id, task: PROMPTS.long, issue: issue(2) });
      await settledLead();
      expect(lists()).toEqual([HAT]);
      await app.agents.interrupt(moss.id);
      await settled();

      // Nor one on an issue, by an agent that's on none.
      const fern = await app.agents.create({ roomId: garden, name: 'Fern' });
      // separate: the hat card, on no issue in Garden, is still open, and may be the same question (ME-203).
      await tool('tell_papa', {
        text: MERGE,
        room: 'Garden',
        decision: { question: MERGE, issueId: 'ME-1', separate: true },
      });
      await replyEnds();
      await answer(MERGE, 'Let me think');
      await settled();
      await app.agents.send(lead.id, 'The paint is dry.', { from: 'Moss' });
      await settled();
      await app.lead.delegate({ direct: true, agent: fern.id, task: PROMPTS.long });
      await settledLead();
      expect(lists()).toEqual([HAT, MERGE]);
    });

    /** The next message to the majordomo fails to go. */
    const nextFails = () => {
      const session = engine.sessions[engine.started.findIndex((o) => o.agentId === lead.id)]!;
      const send = session.send.bind(session);
      session.send = () => {
        session.send = send;
        return Promise.reject(new Error('Gone'));
      };
    };

    it('leaves on a newer message about it when its card’s answer never went', async () => {
      await asks(['Garden', 1, MERGE]);
      await busy();
      await answer(MERGE, 'Merge it');
      await tick();
      await app.agents.send(lead.id, PROMPTS.long);
      nextFails();
      await app.agents.interrupt(lead.id);
      await until(() => !app.agents.queued(lead.id).length && app.agents.isBusy(lead.id));
      expect(lists()).toEqual([MERGE]);
      expect(asked(MERGE).unsent).toMatchObject({ text: 'Merge it' });
      await tool('about_issue', { decisions: [asked(MERGE).id] });
      expect(lists()).toEqual([]);
      await rests();
      expect(lists()).toEqual([MERGE]);
      expect(asked(MERGE)).not.toHaveProperty('unsent');
    });

    it('still shows the answer that never went when an older message turns out to be about it', async () => {
      await asks(['Garden', 1, MERGE]);
      await says('Is the footer ready?');
      nextFails();
      await expect(answer(MERGE, 'Merge it')).rejects.toThrow('Gone');
      await busy();
      await tool('about_issue', { decisions: [asked(MERGE).id] });
      expect(lists()).toEqual([MERGE]);
      expect(asked(MERGE).unsent).toMatchObject({ text: 'Merge it' });
      await rests();
    });

    it('doesn’t bring back an answer that never went once another did, even when asked again', async () => {
      await asks(['Garden', 1, MERGE]);
      const { id } = asked(MERGE);
      nextFails();
      await expect(answer(MERGE, 'Merge it')).rejects.toThrow('Gone');
      expect(asked(MERGE).unsent).toMatchObject({ text: 'Merge it' });
      await answer(MERGE, 'Merge it after lunch');
      await settled();
      expect(asked(MERGE)).not.toHaveProperty('unsent');
      await tool('tell_papa', {
        text: 'Today or tomorrow?',
        room: 'Garden',
        decision: { question: MERGE, issueId: 'ME-1', updates: id },
      });
      await replyEnds();
      expect(lists()).toEqual([MERGE]);
      expect(asked(MERGE)).not.toHaveProperty('unsent');
    });

    it('leaves when the majordomo says in a later reply that the last message was about it', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await says('Green, I think');
      await tool('about_issue', { decisions: [asked(MERGE).id] });
      await replyEnds();
      await busy();
      expect(lists()).toEqual([MERGE, COLOUR]);
      await tool('about_issue', { decisions: [asked(COLOUR).id] });
      expect(lists()).toEqual([MERGE]);
      await rests();
    });

    it('stays away while an agent works on its issue, and until the majordomo has read how that ended', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await answer(MERGE, 'Make the links bigger first');
      await starts();
      await settledLead();
      expect(lists()).toEqual([COLOUR]);
      // It ends while the majordomo is busy: its report waits to be read.
      await busy();
      const seen = watch();
      const id = running().id;
      await app.agents.interrupt(pip.id);
      await until(() => app.repos.delegations.get(id)?.status !== 'running');
      await until(() => app.agents.queued(lead.id).length === 1);
      expect(lists()).toEqual([COLOUR]);
      expect(seen.flat()).not.toContain(MERGE);
      await rests();
      expect(lists()).toEqual([MERGE, COLOUR]);
    });

    it('comes back when the work on it is cancelled', async () => {
      await asks(['Garden', 1, MERGE]);
      await answer(MERGE, 'Make the links bigger first');
      await starts();
      await settledLead();
      expect(lists()).toEqual([]);
      const seen = watch();
      await app.lead.cancel(running().id);
      await settled();
      expect(lists()).toEqual([MERGE]);
      expect(seen.at(-1)).toEqual([MERGE]);
    });

    it('isn’t kept away by work on another issue in its room, nor by work before it was answered', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await starts();
      expect(lists()).toEqual([MERGE, COLOUR]);
      await answer(COLOUR, 'Not sure yet');
      await settledLead();
      expect(lists()).toEqual([MERGE, COLOUR]);
      await app.lead.cancel(running().id);
    });

    it('is back after a restart, with its thread, if it was away when the app closed', async () => {
      await asks(['Garden', 1, MERGE], ['Garden', 2, COLOUR]);
      await answer(MERGE, 'Make the links bigger first');
      await starts();
      await settledLead();
      await busy();
      await answer(COLOUR, 'Green');
      expect(lists()).toEqual([]);
      await app.close();
      app = createApp({
        dataDir: join(dir, 'data'),
        engines: { claude: new FakeEngine() },
        processes: noProcesses,
        askModel: fakeNameModel().ask,
      });
      expect(lists()).toEqual([MERGE, COLOUR]);
      expect(thread(MERGE)).toEqual([`Majordomo: ${MERGE}`, 'You: Make the links bigger first']);
      // Never sent, so not in the thread: its card offers it again.
      expect(thread(COLOUR)).toEqual([`Majordomo: ${COLOUR}`]);
      expect(asked(COLOUR).unsent).toMatchObject({ text: 'Green' });
    });

    it('leaves at once even while the majordomo’s session is still starting', async () => {
      await asks(['Garden', 1, MERGE]);
      await app.close();
      const engine = new FakeEngine();
      let start!: () => void;
      const may = new Promise<void>((r) => (start = r));
      const starts = engine.start.bind(engine);
      engine.start = async (o) => {
        await may;
        return starts(o);
      };
      app = createApp({
        dataDir: join(dir, 'data'),
        engines: { claude: engine },
        processes: noProcesses,
        askModel: fakeNameModel().ask,
      });
      await app.refreshLogins();
      expect(lists()).toEqual([MERGE]);
      const seen = watch();
      const sent = answer(MERGE, 'Merge it');
      await until(() => seen.length > 0);
      expect(lists()).toEqual([]);
      expect(app.repos.links.answeredAt().size).toBe(0);
      start();
      await sent;
      await settled();
      expect(seen.slice(0, -1).flat()).toEqual([]);
      expect(lists()).toEqual([MERGE]);
    });
  });
});

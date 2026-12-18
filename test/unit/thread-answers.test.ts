// What the person's messages and answers settle, as the app wires the threads
// (ME-224, after ME-193's message links): which asks close, which of the
// majordomo's messages count as replied to, and what holds over a restart.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Notice } from '../../src/core/notify/needs-you';
import { createApp, type App } from '../../src/main/app';
import type { Agent, IssueRef } from '../../src/shared/models';
import { repliedByThreads } from '../../src/shared/replied';
import { papaAsks, roomsWaiting } from '../../src/shared/threads';
import { FAKE_PROMPTS, FakeEngine } from '../fakes/fake-engine';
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
  id: `QQ-${n}`,
  title: `Issue ${n}`,
  url: `https://linear.app/x/issue/QQ-${n}`,
});

describe('what the person’s messages and answers settle', () => {
  let dir: string;
  let app: App;
  let engine: FakeEngine;
  let lead: Agent;
  let garden: string;
  /** In Garden, on QQ-1 and QQ-2; in Shed, on QQ-3. */
  let pip: Agent;
  let moss: Agent;
  let tansy: Agent;
  /** What the person was notified of. */
  let notices: Notice[] = [];

  const open = (data: string) =>
    createApp({
      notify: (n) => void notices.push(n),
      dataDir: data,
      engines: { claude: engine },
      processes: noProcesses,
      askModel: fakeNameModel().ask,
    });

  beforeEach(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-thread-answers-')));
    engine = new FakeEngine();
    notices = [];
    app = open(join(dir, 'data'));
    await app.refreshLogins();
    const room = (name: string) => {
      mkdirSync(join(dir, name));
      return app.rooms.createWorkspaceRoom({ path: join(dir, name), name }).id;
    };
    garden = room('Garden');
    const shed = room('Shed');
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
  const works = async (agent: Agent, n: number) => {
    await app.lead.delegate({ direct: true, agent: agent.id, task: PROMPTS.hello, issue: issue(n) });
    await settled();
  };
  /** The majordomo asks the person in an issue's thread; the ask's id. */
  const ask = async (n: number, question: string, separate?: boolean) => {
    const out = await tool('tell_papa', {
      text: question,
      thread: { issueId: `QQ-${n}` },
      asks: [{ question, ...(separate ? { separate } : {}) }],
    });
    return /It asks (\S+): it waits/.exec(out)![1]!;
  };
  const says = async (text: string) => {
    await tick();
    await app.agents.send(lead.id, text);
    await settled();
    await tick();
  };
  /** The majordomo's reply under way ends (the fake one only echoes). */
  const replyEnds = async () => {
    await app.agents.send(lead.id, 'A report.', { from: 'Bramble' });
    await settled();
    await tick();
  };
  /** What waits on the person, as Needs-you lists it: each open question. */
  const lists = () =>
    app.threads
      .waiting()
      .flatMap((r) => (r.kind === 'thread' ? papaAsks(r.summary) : []))
      .flatMap((a) => (a.kind === 'question' ? [a.question] : []));
  const isOpen = (id: string) => app.threads.openAsks().some((a) => a.id === id);
  /** The majordomo's messages the chat shows as replied to, of those with these texts. */
  const dimmed = (...texts: string[]) => {
    const messages = app.repos.messages.list(lead.id);
    const where = new Map(app.threads.messageThreads(messages.map((m) => m.id)).map((t) => [t.messageId, t]));
    const said = messages.flatMap((message) => {
      const t = where.get(message.id);
      return t && t.role !== 'details'
        ? [{ message, role: t.role, askIds: t.askIds, threadIds: t.threadIds }]
        : [];
    });
    const ids = repliedByThreads(said, isOpen);
    return messages.flatMap((m) =>
      m.body.type === 'assistant' && ids.has(m.id) && texts.includes(m.body.text) ? [m.body.text] : [],
    );
  };

  const MERGE = 'Merge the footer?';
  const COLOUR = 'Which colour for the gate?';
  const SIGN = 'Put up the new sign?';

  it('closes and dims every ask one message settles, across rooms, each with its own words', async () => {
    const merge = await ask(1, MERGE);
    const sign = await ask(3, SIGN);
    await replyEnds();
    expect(dimmed(MERGE, SIGN)).toEqual([]);
    await says('Merge the footer after lunch. The sign goes by the back door.');
    await tool('place_message', {
      settles: [
        { ask: merge, quote: 'Merge the footer after lunch' },
        { ask: sign, quote: 'The sign goes by the back door' },
      ],
    });
    expect(lists()).toEqual([]);
    expect(dimmed(MERGE, SIGN)).toEqual([MERGE, SIGN]);
  });

  it('closes and dims only the one a message settles: the others stay open and bright', async () => {
    const merge = await ask(1, MERGE);
    await ask(2, COLOUR);
    await ask(3, SIGN);
    await replyEnds();
    await says('Merge the footer after lunch');
    const out = await tool('place_message', {
      settles: [{ ask: merge, quote: 'Merge the footer after lunch' }],
    });
    // The other one in the same room is pointed out, not closed.
    expect(out).not.toContain(COLOUR);
    expect(lists().sort()).toEqual([SIGN, COLOUR].sort());
    expect(dimmed(MERGE, COLOUR, SIGN)).toEqual([MERGE]);
  });

  it('counts a thread’s news replied to once the person wrote in that thread, and only what came before', async () => {
    const news = ['Footer news', 'Shed news', 'Harvest news'];
    await tool('tell_papa', { text: news[0], thread: { issueId: 'QQ-1' } });
    await tool('tell_papa', { text: news[1], thread: { issueId: 'QQ-3' } });
    await tool('tell_papa', { text: news[2], thread: { new: 'Harvest' } });
    await replyEnds();
    await says('How is the footer looking?');
    expect(dimmed(...news)).toEqual([]);
    await tool('place_message', { threads: [{ thread: { issueId: 'QQ-1' } }] });
    expect(dimmed(...news)).toEqual(['Footer news']);
    await tool('tell_papa', { text: 'More footer news', thread: { issueId: 'QQ-1' } });
    expect(dimmed(...news, 'More footer news')).toEqual(['Footer news']);
  });

  it('dims and closes nothing while it isn’t clear what a message is about', async () => {
    await tool('tell_papa', { text: 'Footer news', thread: { issueId: 'QQ-1' } });
    await ask(1, MERGE);
    await ask(2, COLOUR);
    await replyEnds();
    await says('Yes, do it');
    await expect(tool('place_message', { unclear: true, clients: ['Moonbeam Pickles'] })).rejects.toThrow(
      /on its own/,
    );
    await expect(tool('place_message', { unclear: true })).resolves.toMatch(/isn't clear/);
    expect(dimmed('Footer news', MERGE, COLOUR)).toEqual([]);
    expect(lists().sort()).toEqual([MERGE, COLOUR].sort());
  });

  it('counts an answer from an ask’s form for that ask only', async () => {
    const merge = await ask(1, MERGE);
    const colour = await ask(2, COLOUR);
    await replyEnds();
    await app.threads.answer(colour, 'Green');
    await settled();
    expect(isOpen(colour)).toBe(false);
    expect(isOpen(merge)).toBe(true);
    expect(dimmed(MERGE, COLOUR)).toEqual([COLOUR]);
    // The answer is in its thread, as an answer to it.
    const colourThread = app.threads.resolve({ issueId: 'QQ-2' }).id;
    expect(app.threads.history(colourThread).entries.map((e) => e.role)).toContain('answers');
  });

  it('lets the person dismiss an ask without it counting as an answer', async () => {
    const merge = await ask(1, MERGE);
    const other = await ask(1, 'Merge the footer, or wait?', true);
    await replyEnds();
    const before = app.repos.messages.list(lead.id).length;
    app.threads.dismiss(other);
    await settled();
    expect(lists()).toEqual([MERGE]);
    // Nothing goes to the majordomo, and nothing is kept as their answer to it.
    expect(app.repos.messages.list(lead.id)).toHaveLength(before);
    expect(app.repos.asks.get(other)).not.toHaveProperty('answer');
    await expect(
      tool('tell_papa', {
        text: 'Merge it?',
        thread: { issueId: 'QQ-1' },
        asks: [{ question: 'Merge the footer, or wait?', updates: other }],
      }),
    ).rejects.toThrow(/isn't one of your open questions/);
    expect(isOpen(merge)).toBe(true);
  });

  it('keeps one ask for queued work: the app’s, which the majordomo puts to the person as it is', async () => {
    app.settings.set('rooms.issueLimit', 2);
    const queued = await app.lead.delegate({
      direct: true,
      agent: pip.id,
      task: PROMPTS.hello,
      issue: issue(4),
    });
    const queuedId = /Queued id: (\S+)/.exec(queued)?.[1];
    expect(queuedId).toBeDefined();
    await app.time.done('QQ-1', 'majordomo');
    const start = 'Start QQ-4 "Issue 4" in Garden?';
    await until(() => lists().includes(start));
    await settled();
    const id = app.threads.openAsks().find((a) => a.kind === 'question' && a.question === start)!.id;
    await tool('tell_papa', {
      text: 'A slot is free. Start it?',
      thread: { issueId: 'QQ-4' },
      asks: [{ forAsk: id }],
    });
    await replyEnds();
    expect(lists()).toEqual([start]);
    await tool('drop_queued', { queuedId });
    await until(() => lists().length === 0);
  });

  it('keeps one “Choose a plan” ask through a planner’s answer to a follow-up', async () => {
    app.settings.set('rooms.issueLimit', 10);
    const plan = (task: string) =>
      tool('delegate', { phase: 'plan', agent: 'Pip', task, issue: issue(5) }).then(settled);
    await plan(PROMPTS.hello);
    expect(lists()).toEqual(['Choose a plan for QQ-5 "Issue 5"']);
    const [first] = app.threads.openAsks({ waitsOn: 'papa' });
    await plan('Would it work on a phone?');
    expect(app.threads.openAsks({ waitsOn: 'papa' }).map((a) => a.id)).toEqual([first!.id]);
  });

  it('holds after a restart: what was settled stays closed and replied to, the rest open', async () => {
    const merge = await ask(1, MERGE);
    const colour = await ask(2, COLOUR);
    await replyEnds();
    await says('Merge the footer after lunch');
    await tool('place_message', { settles: [{ ask: merge, quote: 'Merge the footer after lunch' }] });
    await app.close();
    engine = new FakeEngine();
    app = open(join(dir, 'data'));
    expect(lists()).toEqual([COLOUR]);
    expect([isOpen(merge), isOpen(colour)]).toEqual([false, true]);
    expect(dimmed(MERGE, COLOUR)).toEqual([MERGE]);
  });

  /** As the engine's MCP server calls a tool: its args parsed by its input first. */
  const parsed = (name: string, args: Record<string, unknown>) =>
    z.object(app.lead.tools().find((t) => t.name === name)!.input).parse(args) as Record<string, unknown>;

  it('refuses a second open question of the majordomo’s in a thread, unless it updates the first or is separate', async () => {
    const merge = await ask(1, MERGE);
    await expect(ask(1, 'Merge the footer today?')).rejects.toThrow(
      new RegExp(
        `Already waiting on the person in "Issue 1": ${merge} .*give its id as updates.*separate: true`,
      ),
    );
    await expect(
      tool('tell_papa', {
        text: 'Merge it?',
        thread: { issueId: 'QQ-1' },
        asks: [{ question: 'Merge it today?', updates: merge, separate: true }],
      }),
    ).rejects.toThrow(/not both/);
    expect(lists()).toEqual([MERGE]);
    await ask(1, COLOUR, true);
    expect(lists().sort()).toEqual([MERGE, COLOUR].sort());
    // Another thread's question is no reason to refuse; two new ones in one call are.
    await ask(2, SIGN);
    const both = (separate?: boolean) =>
      tool('tell_papa', {
        text: 'Two questions',
        thread: { issueId: 'QQ-3' },
        asks: [
          { question: 'Paint the shed?' },
          { question: 'Paint it green?', ...(separate ? { separate } : {}) },
        ],
      });
    await expect(both()).rejects.toThrow(/This call asks "Paint the shed\?" in "Issue 3" already/);
    await expect(both(true)).resolves.toContain('It asks');
  });

  it('takes an issue id with stray spaces as that issue, wherever one comes in', async () => {
    const merge = await ask(1, MERGE);
    await expect(
      tool(
        'tell_papa',
        parsed('tell_papa', {
          text: 'Merge it?',
          thread: { issueId: ' QQ-1 ' },
          asks: [{ question: 'Merge it today?', updates: merge }],
        }),
      ),
    ).resolves.toContain(`thread ${app.threads.resolve({ issueId: 'QQ-1' }).id}`);
    const id = (name: string, args: Record<string, unknown>) => JSON.stringify(parsed(name, args));
    const thread = { thread: { issueId: 'QQ-4 ' } };
    expect(id('tell_papa', { text: 'x', ...thread })).toContain('"QQ-4"');
    expect(id('place_message', { threads: [thread] })).toContain('"QQ-4"');
    const named = {
      task: 'x',
      issue: { id: 'QQ-4 ', title: 'Issue 4', url: 'https://linear.app/x/issue/QQ-4' },
    };
    expect(id('plan', { room: 'Garden', ...named })).toContain('"QQ-4"');
    expect(id('delegate', { room: 'Garden', ...named })).toContain('"QQ-4"');
    expect(id('release_issue', { room: 'Garden', issueId: 'QQ-4 ' })).toContain('"QQ-4"');
    expect(id('issue_done', { issueId: ' QQ-4' })).toContain('"QQ-4"');
  });

  it('refuses to settle any other ask with an answer from a card', async () => {
    const merge = await ask(1, MERGE);
    const colour = await ask(2, COLOUR);
    await replyEnds();
    await app.threads.answer(colour, 'Merge the footer');
    await settled();
    await expect(
      tool('place_message', { settles: [{ ask: merge, quote: 'Merge the footer' }] }),
    ).rejects.toThrow(
      new RegExp(
        `answer from the card of ${colour} \\("${COLOUR.replace('?', '\\?')}"\\).*settles no other ask`,
      ),
    );
    expect(isOpen(merge)).toBe(true);
  });

  it('refuses a new question in the same reply as the person settling one there', async () => {
    const merge = await ask(1, MERGE);
    await replyEnds();
    await says('Merge the footer after lunch');
    await tool('place_message', { settles: [{ ask: merge, quote: 'Merge the footer after lunch' }] });
    await expect(ask(1, 'Merge the footer after lunch?')).rejects.toThrow(
      /settled "Merge the footer\?" in "Issue 1" with their words this turn: don't ask it again/,
    );
    expect(lists()).toEqual([]);
    const colour = await ask(1, COLOUR, true);
    app.threads.dismiss(colour);
    // Next reply, it may ask there again.
    await replyEnds();
    await ask(1, 'Which gate?');
  });

  it('knows an issue named in a saved thread after a restart, without its title and url again', async () => {
    const named = { issueId: 'QQ-9', title: 'Issue 9', url: 'https://linear.app/x/issue/QQ-9' };
    await tool('tell_papa', { text: 'Gate news', thread: named });
    await app.close();
    engine = new FakeEngine();
    app = open(join(dir, 'data'));
    lead = app.agents.lead()!;
    await expect(
      tool('tell_papa', { text: 'More gate news', thread: { issueId: 'qq-9' } }),
    ).resolves.toContain('Shown to the person in "Issue 9"');
    // One kept by its id alone isn't known: its title and url still come from Linear, and are kept then.
    app.threads.resolve({ issueId: 'QQ-8' });
    const fence = (more = {}) =>
      tool('tell_papa', { text: 'Fence news', thread: { issueId: 'QQ-8', ...more } });
    await expect(fence()).rejects.toThrow(/give its title and url too/);
    await fence({ title: 'Issue 8', url: 'https://linear.app/x/issue/QQ-8' });
    await app.close();
    engine = new FakeEngine();
    app = open(join(dir, 'data'));
    lead = app.agents.lead()!;
    await expect(fence()).resolves.toContain('Shown to the person in "Issue 8"');
  });

  it('keeps an issue’s thread, its asks still open, in the room its work was in once it’s released', async () => {
    const merge = await ask(1, MERGE);
    await replyEnds();
    const thread = () => app.threads.summaries().find((s) => s.asks.some((a) => a.id === merge))!;
    expect(thread().thread.roomId).toBe(garden);
    app.repos.issueTime.release(issue(1), Date.now());
    expect(app.repos.delegations.issuesInFlight().map((f) => f.issue?.id)).not.toContain('QQ-1');
    expect(thread().thread.roomId).toBe(garden);
    expect(roomsWaiting(app.threads.summaries())).toContain(garden);
  });

  it('answers the majordomo’s own prompt on the prompt, not with a message its waiting turn would never take', async () => {
    await app.agents.send(lead.id, FAKE_PROMPTS.question);
    await until(() => app.threads.openAsks({ agentId: lead.id }).some((a) => a.kind === 'permission'));
    const prompt = app.threads.openAsks({ agentId: lead.id }).find((a) => a.kind === 'permission')!;
    expect(prompt.waitsOn).toBe('papa');
    await app.threads.answer(prompt.id, ['Pine', 'Tall']);
    await settled();
    expect(isOpen(prompt.id)).toBe(false);
    expect(app.agents.queued(lead.id)).toEqual([]);
    expect(app.agents.isBusy(lead.id)).toBe(false);
  });

  it.each([FAKE_PROMPTS.connector, FAKE_PROMPTS.planApproval])(
    'closes the majordomo’s tool prompt gone before the sweep saw it, and sends no answer to it (%s)',
    async (asks) => {
      void app.agents.send(lead.id, asks);
      await until(() => app.threads.openAsks({ agentId: lead.id }).some((a) => a.kind === 'permission'));
      const prompt = app.threads.openAsks({ agentId: lead.id }).find((a) => a.kind === 'permission')!;
      // Its turn ended, and nothing has swept since.
      vi.spyOn(app.agents, 'openPermissions').mockReturnValue([]);
      const send = vi.spyOn(app.agents, 'send');
      try {
        await expect(app.threads.answer(prompt.id, 'Leave it for now')).rejects.toThrow('has closed');
        expect(send).not.toHaveBeenCalled();
        expect(isOpen(prompt.id)).toBe(false);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  describe('an answer while the majordomo is busy', () => {
    const busy = async () => {
      await app.agents.send(lead.id, PROMPTS.long, { from: 'Bramble' });
      await until(() => app.agents.isBusy(lead.id));
    };
    const rests = async () => {
      await app.agents.interrupt(lead.id);
      await settled();
    };

    it('leaves Needs-you at once, while its answer is still on its way, and only it', async () => {
      const merge = await ask(1, MERGE);
      await ask(2, COLOUR);
      await replyEnds();
      await busy();
      const sent = app.threads.answer(merge, 'Merge it after lunch');
      await until(() => app.agents.queued(lead.id).length === 1);
      expect(lists()).toEqual([COLOUR]);
      await rests();
      await sent;
      expect(lists()).toEqual([COLOUR]);
    });

    it('may be answered again once its answer is taken out of the queue', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      await busy();
      void app.threads.answer(merge, 'Merge it').catch(() => undefined);
      await until(() => app.agents.queued(lead.id).length === 1);
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      await tick();
      expect(lists()).toEqual([MERGE]);
      await rests();
      await app.threads.answer(merge, 'Merge it after lunch');
      expect(isOpen(merge)).toBe(false);
    });

    it('isn’t changed by tell_papa meanwhile, and the refused call shows nothing', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      await busy();
      const sent = app.threads.answer(merge, 'Merge it after lunch');
      await until(() => app.agents.queued(lead.id).length === 1);
      await expect(
        tool('tell_papa', {
          text: 'Merge it now?',
          thread: { issueId: 'QQ-1' },
          asks: [{ question: 'Merge it now?', updates: merge }],
        }),
      ).rejects.toThrow('on its way');
      expect(
        app.repos.messages
          .list(lead.id)
          .filter((m) => m.body.type === 'assistant' && m.body.text === 'Merge it now?'),
      ).toEqual([]);
      await rests();
      await sent;
    });

    it('isn’t settled by other words of theirs meanwhile, and the refused call notes nothing', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      await says('Merge the footer after lunch');
      const said = app.repos.messages.latest(lead.id, 'fromPerson')!;
      await busy();
      const sent = app.threads.answer(merge, 'Merge it now');
      await until(() => app.agents.queued(lead.id).length === 1);
      await expect(
        tool('place_message', {
          message: said.id,
          settles: [{ ask: merge, quote: 'Merge the footer after lunch' }],
        }),
      ).rejects.toThrow(/answer to ask .* is on its way to you already.*Nothing was noted/);
      expect(app.threads.messageThreads([said.id])).toEqual([]);
      await rests();
      await sent;
      expect(app.threads.history(app.threads.resolve({ issueId: 'QQ-1' }).id).asks).toEqual([
        expect.objectContaining({ id: merge, answer: 'Merge it now' }),
      ]);
    });

    it('isn’t notified of again when its answer is taken back', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      const told = () => notices.filter((n) => n.body === MERGE).length;
      expect(told()).toBe(1);
      await busy();
      void app.threads.answer(merge, 'Merge it').catch(() => undefined);
      await until(() => app.agents.queued(lead.id).length === 1);
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      await tick();
      expect(lists()).toEqual([MERGE]);
      expect(told()).toBe(1);
      await rests();
    });

    it('is open again with nothing failed when its answer is taken out of the queue to edit', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      await busy();
      const sent = app.threads.answer(merge, 'Merge it');
      await until(() => app.agents.queued(lead.id).length === 1);
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      await expect(sent).resolves.toBeUndefined();
      const back = app.threads.openAsks().find((a) => a.id === merge);
      expect(back).toBeDefined();
      expect(back?.inHand).toBeUndefined();
      await rests();
    });

    it('keeps the majordomo’s prompt from before a restart open when its answer is taken back', async () => {
      await app.agents.send(lead.id, FAKE_PROMPTS.question);
      await until(() => app.threads.openAsks({ agentId: lead.id }).some((a) => a.kind === 'permission'));
      await app.close();
      engine = new FakeEngine();
      app = open(join(dir, 'data'));
      lead = app.agents.lead()!;
      await app.refreshLogins();
      const prompt = app.threads.openAsks({ agentId: lead.id }).find((a) => a.kind === 'permission')!;
      expect(prompt.late).toBe(true);
      await busy();
      const sent = app.threads.answer(prompt.id, ['Pine', 'Tall']);
      await until(() => app.agents.queued(lead.id).length === 1);
      expect(app.agents.queued(lead.id)[0]).toMatchObject({ answering: prompt.id });
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      await expect(sent).resolves.toBeUndefined();
      expect(isOpen(prompt.id)).toBe(true);
      await rests();
    });

    const said = (threadId: string, text: string) =>
      app.threads
        .history(threadId)
        .entries.some((e) => e.message.body.type === 'user' && e.message.body.text === text);

    it('takes a reply in a thread as sent once it’s queued, as the thread’s, and puts it there once it went', async () => {
      const t = app.threads.resolve({ issueId: 'QQ-1' });
      await busy();
      await app.threads.reply(t.id, 'Plant the beans first');
      expect(app.agents.queued(lead.id)).toEqual([
        expect.objectContaining({ text: 'Plant the beans first', inThread: t.id }),
      ]);
      expect(said(t.id, 'Plant the beans first')).toBe(false);
      await rests();
      await until(() => said(t.id, 'Plant the beans first'));
    });

    it('lets a reply in a thread be taken back from the queue with nothing failing, and it never goes in', async () => {
      const t = app.threads.resolve({ issueId: 'QQ-1' });
      await busy();
      await app.threads.reply(t.id, 'Plant the beans first');
      app.agents.unqueue(lead.id, app.agents.queued(lead.id)[0]!.id);
      await rests();
      expect(said(t.id, 'Plant the beans first')).toBe(false);
      expect(
        app.repos.messages.list(lead.id).some((m) => m.body.type === 'user' && m.body.text.includes('beans')),
      ).toBe(false);
    });

    it('puts a reply in the thread its own was merged into while it waited', async () => {
      const plan = app.threads.resolve({ new: 'Bean rows' });
      const issued = app.threads.resolve({ issueId: 'QQ-1' });
      await busy();
      await app.threads.reply(plan.id, 'Plant the beans first');
      // Its thread's queue shows it in the one it went into, told as the merge happens.
      let shown: string[] = [];
      app.hub.subscribe((e) => {
        if (e.type === 'queue-changed') shown = e.queued.flatMap((q) => (q.inThread ? [q.inThread] : []));
      });
      app.threads.setIssue(plan.id, issue(1));
      expect(shown).toEqual([issued.id]);
      expect(app.agents.queued(lead.id)).toEqual([expect.objectContaining({ inThread: issued.id })]);
      await rests();
      await until(() => said(issued.id, 'Plant the beans first'));
    });

    it('is asked again, its words put back, when the app quits before it went', async () => {
      const merge = await ask(1, MERGE);
      await replyEnds();
      await busy();
      void app.threads.answer(merge, 'Merge it after lunch').catch(() => undefined);
      await until(() => app.agents.queued(lead.id).length === 1);
      await app.close();
      engine = new FakeEngine();
      app = open(join(dir, 'data'));
      const back = app.threads.openAsks().find((a) => a.id === merge);
      expect(back?.unsent?.text).toBe('Merge it after lunch');
      expect(lists()).toEqual([MERGE]);
    });
  });

  it('shows the majordomo’s failed turn as one error row as it fails, told once, and takes it away as it next replies', async () => {
    const rows: string[][] = [];
    app.hub.subscribe((e) => {
      if (e.type === 'threads-changed')
        rows.push(e.waiting.flatMap((r) => (r.kind === 'error' ? [r.error.message] : [])));
    });
    await app.agents.send(lead.id, FAKE_PROMPTS.fail);
    await settled();
    // Changes are told together once the tick they were made in is over.
    await tick();
    // Its ending is the turn's row: no error came before it.
    expect(rows.at(-1)).toEqual(['API Error: overloaded']);
    expect(app.threads.waiting()[0]).toMatchObject({ kind: 'error' });
    expect(notices.filter((n) => n.title === `${lead.name} hit an error`)).toHaveLength(1);
    await replyEnds();
    expect(rows.at(-1)).toEqual([]);
    expect(notices.filter((n) => n.title === `${lead.name} hit an error`)).toHaveLength(1);
  });

  it('asks an agent’s question again, its words put back, when its answer waited for a turn and the agent was stopped', async () => {
    app.settings.set('engines.claude.concurrency', 1);
    void app.agents.send(moss.id, PROMPTS.long);
    await until(() => app.agents.isBusy(moss.id));
    const thread = app.repos.threads.forIssue(issue(1));
    const which = app.threads.raise(pip.id, thread.id, { kind: 'question', question: 'Which gate?' });
    await app.threads.answer(which.id, 'The north one');
    // Waiting for a slot, it counts as answered: Needs-you lets it go.
    expect(isOpen(which.id)).toBe(false);
    await app.agents.interrupt(pip.id);
    const back = app.threads.openAsks().find((a) => a.id === which.id);
    expect(back?.unsent).toMatchObject({ text: 'The north one', reason: 'it was stopped before it went' });
    expect(back && 'answer' in back ? back.answer : undefined).toBeUndefined();
    await app.agents.interrupt(moss.id);
    await settled();
  });
});

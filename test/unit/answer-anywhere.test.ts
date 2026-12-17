// An ask answered in its thread or on its Needs-you card (ME-224): both views
// answer through the same channels, and read one store, so an answer given in
// either closes the ask in both, and in the chat it came from.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Notice } from '../../src/core/notify/needs-you';
import { createApp, type App } from '../../src/main/app';
import type { Agent } from '../../src/shared/models';
import type { Channel, IpcResult } from '../../src/shared/ipc';
import { papaAsks, type Ask } from '../../src/shared/threads';
import { FAKE_PROMPTS, FakeEngine } from '../fakes/fake-engine';
import { fakeNameModel } from '../fakes/fake-names';
import { noProcesses } from '../fakes/fake-processes';
import { PROMPTS } from '../fakes/scripts';

const main = vi.hoisted(() => ({
  invoke: undefined as unknown as (event: null, channel: string, input: unknown) => Promise<unknown>,
}));
vi.mock('electron', () => ({
  app: { relaunch: vi.fn(), quit: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
  ipcMain: { handle: (_channel: string, f: typeof main.invoke) => (main.invoke = f) },
}));
vi.mock('../../src/main/notifier', () => ({ setBadge: vi.fn() }));
vi.mock('../../src/main/updates', () => ({
  updateStatus: () => ({ current: '1.0.0', state: 'off' }),
  checkForUpdate: vi.fn(),
  restartToUpdate: vi.fn(),
}));
vi.mock('../../src/main/open-room', () => ({
  editorsFound: () => [],
  openInEditor: vi.fn(),
  openInExplorer: vi.fn(),
}));
const { registerIpc } = await import('../../src/main/ipc');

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
let pip: Agent;
/** What the person was notified of. */
let notices: Notice[];

beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-answer-anywhere-')));
  engine = new FakeEngine();
  notices = [];
  app = createApp({
    notify: (n) => void notices.push(n),
    dataDir: join(dir, 'data'),
    engines: { claude: engine },
    processes: noProcesses,
    askModel: fakeNameModel().ask,
  });
  await app.refreshLogins();
  mkdirSync(join(dir, 'Garden'));
  const garden = app.rooms.createWorkspaceRoom({ path: join(dir, 'Garden'), name: 'Garden' }).id;
  lead = app.agents.lead()!;
  pip = await app.agents.create({ roomId: garden, name: 'Pip' });
  registerIpc(app);
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const call = async (channel: Channel, input: unknown) => {
  const r = (await main.invoke(null, channel, input)) as IpcResult<unknown>;
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.value;
};

/** What Needs-you lists: each waiting thread's asks that wait on the person. */
const needsYou = async () =>
  ((await call('threads.waiting', {})) as Awaited<ReturnType<App['threads']['waiting']>>).flatMap((row) =>
    row.kind === 'thread' ? papaAsks(row.summary).map((a) => a.id) : [],
  );
/** The ask as the thread's history shows it. */
const inThread = async (ask: Ask) =>
  (
    (await call('threads.history', { id: ask.threadId })) as Awaited<ReturnType<App['threads']['history']>>
  ).asks.find((a) => a.id === ask.id)!;
/** The one ask waiting on the person, once raised. */
const raised = async () => {
  await until(() => app.threads.openAsks({ waitsOn: 'papa' }).length === 1);
  const [ask] = app.threads.openAsks({ waitsOn: 'papa' });
  // Both views show it open, before it's answered in either.
  expect(await needsYou()).toEqual([ask!.id]);
  expect((await inThread(ask!)).resolvedAt).toBeNull();
  return ask!;
};
/** An agent's questions wait on the majordomo until it puts them to the person (tell_papa forAsk). */
const putToPapa = async () => {
  await until(() => app.threads.openAsks({ agentId: pip.id }).length === 1);
  const [ask] = app.threads.openAsks({ agentId: pip.id });
  const tell = { text: 'Pip asks about the gate.', thread: ask!.threadId, asks: [{ forAsk: ask!.id }] };
  await app.agents.send(
    lead.id,
    `${FAKE_PROMPTS.script}${JSON.stringify({ tools: [{ name: 'tell_papa', args: tell }] })}`,
  );
  return raised();
};
const closedEverywhere = async (ask: Ask) => {
  expect(await needsYou()).toEqual([]);
  expect((await inThread(ask)).resolvedAt).not.toBeNull();
};

describe('an ask answered in its thread or on its card', () => {
  it('a majordomo’s question with options: closed in both, the answer in the thread', async () => {
    const t = app.threads.resolve({ new: 'Paint the gate', room: pip.roomId! });
    app.threads.raise(lead.id, t.id, {
      kind: 'question',
      question: 'Blue or green?',
      options: ['Blue', 'Green'],
    });
    const ask = await raised();
    await call('asks.answer', { id: ask.id, answer: 'Green' });
    await closedEverywhere(ask);
    expect(await inThread(ask)).toMatchObject({ answer: 'Green' });
  });

  it('an agent’s tool prompt, allowed: closed in both, and the agent goes on', async () => {
    void app.agents.send(pip.id, PROMPTS.toolAllow);
    const ask = await raised();
    expect(ask).toMatchObject({ kind: 'permission', agentId: pip.id, tool: 'Bash' });
    await call('permissions.respond', {
      requestId: (ask as Ask & { kind: 'permission' }).requestId,
      decision: { behavior: 'allow' },
    });
    await until(() => !app.agents.openPermissions(pip.id).length);
    await closedEverywhere(ask);
    // One notice for the prompt: the thread's, not another for the agent's prompt as well.
    expect(notices.filter((n) => /Bash/.test(n.body))).toEqual([
      expect.objectContaining({ threadId: ask.threadId }),
    ]);
  });

  it('an agent’s questions on work the person started: theirs at once, the majordomo never told of them', async () => {
    void app.agents.send(pip.id, FAKE_PROMPTS.question);
    await until(() => app.threads.openAsks({ agentId: pip.id }).length === 1);
    const [ask] = app.threads.openAsks({ agentId: pip.id });
    expect(ask).toMatchObject({
      waitsOn: 'papa',
      personOnly: expect.stringContaining("isn't on a task you handed out"),
    });
    expect(await needsYou()).toEqual([ask!.id]);
    const told = app.repos.messages.list(lead.id).filter((m) => m.body.type === 'user');
    expect(told).toEqual([]);
  });

  it('an agent’s questions (AskUserQuestion): closed in both, its answers given to it', async () => {
    void app.agents.send(pip.id, FAKE_PROMPTS.question);
    const ask = await putToPapa();
    expect(ask).toMatchObject({ kind: 'permission', agentId: pip.id });
    const questions = (ask as Ask & { kind: 'permission' }).questions!;
    const answers = questions.map((q) => q.options[0]!.label);
    await call('asks.answer', { id: ask.id, answer: answers });
    await until(() => !app.agents.isBusy(pip.id));
    await closedEverywhere(ask);
    const said = app.repos.messages
      .list(pip.id)
      .flatMap((m) => (m.body.type === 'assistant' ? [m.body.text] : []));
    expect(said.join('\n')).toContain(answers[0]!);
  });

  it('an agent’s questions whose prompt went: the answer it’s sent closes only that ask', async () => {
    void app.agents.send(pip.id, FAKE_PROMPTS.question);
    const ask = await putToPapa();
    await app.agents.interrupt(pip.id);
    await until(() => !app.agents.isBusy(pip.id));
    const other = app.threads.raise(pip.id, ask.threadId, { kind: 'question', question: 'Which gate?' });
    const questions = (ask as Ask & { kind: 'permission' }).questions!;
    await call('asks.answer', { id: ask.id, answer: questions.map((q) => q.options[0]!.label) });
    await until(() => !app.agents.isBusy(pip.id));
    expect((await inThread(ask)).resolvedAt).not.toBeNull();
    // An answer to one ask isn't the person writing to it, which would close the others.
    expect(app.threads.openAsks({ agentId: pip.id }).map((a) => a.id)).toEqual([other.id]);
  });

  it('the same questions answered in the agent’s chat: closed in both', async () => {
    void app.agents.send(pip.id, FAKE_PROMPTS.question);
    const ask = await putToPapa();
    const questions = (ask as Ask & { kind: 'permission' }).questions!;
    await call('permissions.answer', {
      requestId: (ask as Ask & { kind: 'permission' }).requestId,
      answers: questions.map((q) => q.options[0]!.label),
    });
    await closedEverywhere(ask);
  });
});

describe('a message written in a thread', () => {
  it('goes to the majordomo, placed in that thread', async () => {
    const t = app.threads.resolve({ new: 'Paint the gate', room: pip.roomId! });
    await call('threads.reply', { id: t.id, text: 'Make it green.' });
    await until(() => !app.agents.isBusy(lead.id));
    const sent = app.repos.messages
      .list(lead.id)
      .find((m) => m.body.type === 'user' && m.body.text === 'Make it green.');
    expect(sent).toBeDefined();
    const history = (await call('threads.history', { id: t.id })) as Awaited<
      ReturnType<App['threads']['history']>
    >;
    expect(history.entries.map((e) => e.message.id)).toContain(sent!.id);
  });
});

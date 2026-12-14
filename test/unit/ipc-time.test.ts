// What the person does in the window that responds to an issue tells the time
// keeper so, through the IPC handlers alone: nothing else would notice one lost.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../src/main/app';
import type { IpcResult } from '../../src/shared/ipc';

type Invoke = (event: null, channel: string, input: unknown) => Promise<IpcResult<unknown>>;
const bridge = vi.hoisted(() => ({ invoke: undefined as unknown }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
  ipcMain: { handle: (_channel: string, f: unknown) => (bridge.invoke = f) },
}));
vi.mock('../../src/main/notifier', () => ({ setBadge: vi.fn() }));
vi.mock('../../src/main/updates', () => ({}));
vi.mock('../../src/main/open-room', () => ({}));

const { registerIpc } = await import('../../src/main/ipc');

describe('the person’s responses in the window', () => {
  let did: unknown[][];
  let fail: boolean;
  let late: boolean;

  beforeEach(() => {
    did = [];
    fail = false;
    const notes =
      (name: string) =>
      (...args: unknown[]) =>
        void did.push([name, ...args]);
    const act = () => {
      if (fail) throw new Error('It couldn’t.');
      return { args: { issue: { id: 'GRN-1' } } };
    };
    // Only what these handlers use.
    const queue = new Map([['q1', { args: { issue: { id: 'GRN-1' } } }]]);
    const takeOff = (id: string) => {
      act();
      queue.delete(id); // As the app does: the issue has to be read before.
    };
    const open = [{ requestId: 'r1', agentId: 'pip' }];
    late = false;
    const answered = () => {
      act();
      open.pop();
    };
    registerIpc({
      lead: {
        startQueued: takeOff,
        dropQueued: takeOff,
        moveQueued: act,
        release: act,
        releaseTasks: act,
        resumeTaskOf: act,
      },
      needsYou: {
        dismiss: act,
        answer: act,
        answerQuestions: async () => {
          answered();
          return !late;
        },
      },
      agents: { openPermissions: () => open, respondPermission: answered },
      repos: {
        workQueue: { get: (id: string) => queue.get(id) },
        delegations: { get: (id: string) => (id === 'd1' ? { issue: { id: 'GRN-2' } } : undefined) },
      },
      time: {
        respondTo: notes('to'),
        respondToAgent: notes('agent'),
        respondToCard: notes('card'),
        respondToQuestion: notes('question'),
      },
    } as unknown as App);
  });

  const cases: Array<[channel: string, input: unknown, noted: unknown[]]> = [
    ['queue.start', { id: 'q1' }, ['to', ['GRN-1'], { rework: true }]],
    ['queue.drop', { id: 'q1' }, ['to', ['GRN-1']]],
    ['queue.move', { id: 'q1', by: 1 }, ['to', ['GRN-1']]],
    ['issues.release', { issueId: 'GRN-1' }, ['to', ['GRN-1']]],
    ['issues.release', { delegationId: 'd1' }, ['to', ['GRN-2']]],
    ['issues.release', { delegationId: 'gone' }, ['to', [undefined]]],
    ['agents.releaseTasks', { id: 'pip' }, ['agent', 'pip']],
    ['agents.resumeTask', { id: 'pip' }, ['agent', 'pip']],
    ['needsYou.dismiss', { id: 'n1' }, ['card', 'n1']],
    ['needsYou.answer', { id: 'n1', answer: 'Yes' }, ['question', 'n1']],
    ['permissions.respond', { requestId: 'r1', decision: { behavior: 'allow' } }, ['agent', 'pip']],
    ['permissions.answer', { requestId: 'r1', answers: ['Yes'] }, ['agent', 'pip']],
  ];

  it.each(cases)('%s %j', async (channel, input, noted) => {
    const invoke = bridge.invoke as Invoke;
    expect(await invoke(null, channel, input)).toMatchObject({ ok: true });
    expect(did).toEqual([noted]);
    // One that failed wasn't a response.
    did = [];
    fail = true;
    expect(await invoke(null, channel, input)).toMatchObject({ ok: false });
    expect(did).toEqual([]);
  });
  it('leaves late answers to the message they go as, which the time counts itself', async () => {
    late = true;
    const input = { requestId: 'r1', answers: ['Yes'] };
    expect(await (bridge.invoke as Invoke)(null, 'permissions.answer', input)).toMatchObject({ ok: true });
    expect(did).toEqual([]);
  });
});

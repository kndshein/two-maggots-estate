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
  /** Whether r1's prompt was raised as an ask. */
  let raised: boolean;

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
    raised = true;
    const answered = () => {
      act();
      open.pop();
    };
    const asks = [
      { id: 'a1', kind: 'question', agentId: 'pip' },
      { id: 'a2', kind: 'permission', requestId: 'r1', agentId: 'pip' },
    ];
    registerIpc({
      lead: {
        startQueued: takeOff,
        dropQueued: takeOff,
        moveQueued: act,
        release: act,
        releaseTasks: act,
        resumeTaskOf: act,
      },
      threads: {
        openAsks: () => asks.filter((a) => raised || a.id !== 'a2'),
        answer: async () => void act(),
        dismiss: act,
      },
      agents: { openPermissions: () => open, respondPermission: answered, answerQuestion: answered },
      repos: {
        workQueue: { get: (id: string) => queue.get(id) },
        delegations: { get: (id: string) => (id === 'd1' ? { issue: { id: 'GRN-2' } } : undefined) },
      },
      time: {
        respondTo: notes('to'),
        respondToAgent: notes('agent'),
        respondToAsk: (ask: { id: string }, how: string) => void did.push(['ask', ask.id, how]),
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
    ['asks.dismiss', { id: 'a1' }, ['ask', 'a1', 'dismiss']],
    ['asks.answer', { id: 'a1', answer: 'Yes' }, ['ask', 'a1', 'answer']],
    ['permissions.respond', { requestId: 'r1', decision: { behavior: 'allow' } }, ['agent', 'pip']],
    ['permissions.answer', { requestId: 'r1', answers: ['Yes'] }, ['ask', 'a2', 'answer']],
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
  it('answers a prompt nobody raised as an ask straight, about its agent', async () => {
    raised = false;
    const input = { requestId: 'r1', answers: ['Yes'] };
    expect(await (bridge.invoke as Invoke)(null, 'permissions.answer', input)).toMatchObject({ ok: true });
    expect(did).toEqual([['agent', 'pip']]);
  });
});

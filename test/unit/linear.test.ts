import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LinearService, toIssue } from '../../src/core/linear/linear-service';
import { upNextOrder, type LinearIssue } from '../../src/shared/linear';

const issue = (id: string, over: Partial<LinearIssue> = {}): LinearIssue => ({
  id,
  title: id,
  url: `https://linear.app/x/issue/${id}`,
  branch: null,
  project: null,
  status: 'Todo',
  statusType: 'unstarted',
  priority: 0,
  dueDate: null,
  ...over,
});

describe('upNextOrder', () => {
  it('drops closed issues and orders started, Todo, Backlog, Triage', () => {
    const order = upNextOrder([
      issue('ME-1', { statusType: 'triage' }),
      issue('ME-2', { statusType: 'backlog' }),
      issue('ME-3', { statusType: 'completed' }),
      issue('ME-4', { statusType: 'unstarted' }),
      issue('ME-5', { statusType: 'canceled' }),
      issue('ME-6', { statusType: 'started' }),
    ]).map((i) => i.id);
    expect(order).toEqual(['ME-6', 'ME-4', 'ME-2', 'ME-1']);
  });

  it('orders by priority with none last, then due date with none last, then id', () => {
    const order = upNextOrder([
      issue('ME-10', { priority: 0 }),
      issue('ME-9', { priority: 3 }),
      issue('ME-8', { priority: 1, dueDate: null }),
      issue('ME-7', { priority: 1, dueDate: '2026-12-20' }),
      issue('ME-6', { priority: 1, dueDate: '2026-12-10' }),
      issue('ME-12', { priority: 3 }),
    ]).map((i) => i.id);
    expect(order).toEqual(['ME-6', 'ME-7', 'ME-8', 'ME-9', 'ME-12', 'ME-10']);
  });
});

describe('toIssue', () => {
  it("reads Linear MCP's list_issues shape", () => {
    expect(
      toIssue({
        id: 'ME-101',
        title: 'Room page',
        url: 'https://linear.app/x/issue/ME-101',
        priority: { value: 2, name: 'High' },
        dueDate: '2026-12-31',
        status: 'Todo',
        statusType: 'unstarted',
        project: 'Q4 2026',
        gitBranchName: 'me-101-room-page',
      }),
    ).toEqual({
      id: 'ME-101',
      title: 'Room page',
      url: 'https://linear.app/x/issue/ME-101',
      branch: 'me-101-room-page',
      project: 'Q4 2026',
      status: 'Todo',
      statusType: 'unstarted',
      priority: 2,
      dueDate: '2026-12-31',
    });
  });

  it('falls back when fields are missing or unknown', () => {
    expect(toIssue({ id: 'ME-1', statusType: 'weird' })).toMatchObject({
      branch: null,
      project: null,
      statusType: 'backlog',
      priority: 0,
      dueDate: null,
    });
  });
});

describe('LinearService', () => {
  const service = (saved: string | null) =>
    new LinearService({
      secrets: { read: () => saved, write: () => {} },
      openBrowser: () => Promise.reject(new Error('no browser')),
      changed: () => {},
    });

  it('starts signed in only with saved tokens', () => {
    expect(service(null).status()).toEqual({ state: 'signed-out' });
    expect(service('not json').status()).toEqual({ state: 'signed-out' });
    expect(service(JSON.stringify({ tokens: { access_token: 'a', token_type: 'Bearer' } })).status()).toEqual(
      {
        state: 'signed-in',
      },
    );
  });

  it("answers a room's issues without Linear when it has no source or isn't signed in", async () => {
    const svc = service(null);
    await expect(svc.roomIssues(null)).resolves.toEqual({ state: 'no-source' });
    await expect(svc.roomIssues({ kind: 'project', id: 'P-ME-1' })).resolves.toEqual({ state: 'signed-out' });
  });

  /** A signed-in service whose MCP client is a fake: `tool` answers each call. */
  function withClient(tool: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
    const states: string[] = [];
    /** What it told of issues' projects. */
    const told: Array<{ id: string; project: string | null }> = [];
    const svc = new LinearService({
      projects: (list) => told.push(...list),
      secrets: {
        read: () => JSON.stringify({ tokens: { access_token: 'a', token_type: 'Bearer' } }),
        write: () => {},
      },
      openBrowser: () => Promise.reject(new Error('no browser')),
      changed: (s) => states.push(s.state),
    });
    const client = {
      callTool: ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) =>
        tool(name, args),
      close: async () => {},
    };
    Object.assign(svc, { connect: async () => client });
    return { svc, states, told };
  }
  const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });

  it('sends calls to Linear one at a time', async () => {
    let running = 0;
    let most = 0;
    const { svc } = withClient(async (name) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (name === 'list_projects') return text({ projects: [{ id: 'P-1' }, { id: 'P-2' }, { id: 'P-3' }] });
      if (name === 'list_issues') return text({ issues: [] });
      return text({ initiatives: [] });
    });
    await expect(svc.roomIssues({ kind: 'initiative', id: 'i1' })).resolves.toMatchObject({
      state: 'ok',
      issues: [],
    });
    expect(most).toBe(1);
  });

  it('knows the client of a source it has listed: its initiative, or a project’s only one', async () => {
    const { svc } = withClient(async (name) =>
      name === 'list_initiatives'
        ? text({ initiatives: [{ id: 'i1', name: 'Moonbeam Pickles' }] })
        : text({
            projects: [
              { id: 'P-1', name: 'Q4', initiatives: [{ name: 'Moonbeam Pickles' }] },
              {
                id: 'P-2',
                name: 'Shared',
                initiatives: [{ name: 'Moonbeam Pickles' }, { name: 'Snorkelby' }],
              },
              { id: 'P-3', name: 'Loose' },
            ],
          }),
    );
    expect(svc.knownClient({ kind: 'initiative', id: 'i1' })).toBeNull(); // Not told yet.
    await svc.listSources();
    expect(svc.knownClient({ kind: 'initiative', id: 'i1' })).toBe('Moonbeam Pickles');
    expect(svc.knownClient({ kind: 'project', id: 'P-1' })).toBe('Moonbeam Pickles');
    expect(svc.knownClient({ kind: 'project', id: 'P-2' })).toBeNull();
    expect(svc.knownClient({ kind: 'project', id: 'P-3' })).toBeNull();
    expect(svc.knownClient(null)).toBeNull();
    await svc.signOut();
    expect(svc.knownClient({ kind: 'initiative', id: 'i1' })).toBeNull();
  });

  it('asked for a client Linear never told, asks in the background, now and then', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    let down = true;
    let asked = 0;
    const { svc } = withClient(async (name) => {
      if (name !== 'list_initiatives') return text({ projects: [{ id: 'P-1', name: 'Loose' }] });
      asked++;
      if (down) return { isError: true, content: [{ type: 'text', text: 'Linear is down' }] };
      return text({ initiatives: [{ id: 'i1', name: 'Moonbeam Pickles' }] });
    });
    const room = { kind: 'initiative', id: 'i1' } as const;
    expect(svc.knownClient(room)).toBeNull();
    await vi.waitFor(() => expect(asked).toBe(1));
    down = false;
    expect(svc.knownClient(room)).toBeNull();
    expect(asked).toBe(1); // Not each time.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    svc.knownClient(room);
    await vi.waitFor(() => expect(svc.knownClient(room)).toBe('Moonbeam Pickles'));
    // Told it's under no initiative: nothing more to ask.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect(svc.knownClient({ kind: 'project', id: 'P-1' })).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toBe(2);
  });

  it("tells an issue's priority as told in the last minute, else asks Linear, else as last told", async () => {
    const calls: string[] = [];
    let failing = false;
    const { svc } = withClient(async (name, args) => {
      calls.push(name);
      if (failing) return { isError: true, content: [{ type: 'text', text: 'Linear is down' }] };
      if (name === 'list_issues')
        return text({ issues: [{ id: 'ME-1', title: 'One', priority: { value: 1 } }] });
      if (args.id === 'ME-2') return text({ id: 'ME-2', title: 'Two', priority: { value: 2 } });
      return { isError: true, content: [{ type: 'text', text: 'Issue not found' }] };
    });
    await svc.roomIssues({ kind: 'project', id: 'P-1' });
    calls.length = 0;
    await expect(svc.priority('ME-1')).resolves.toBe(1);
    expect(calls).toEqual([]);
    await expect(svc.priority('ME-2')).resolves.toBe(2);
    await expect(svc.priority('ME-2')).resolves.toBe(2);
    expect(calls).toEqual(['get_issue']);
    await expect(svc.priority('ME-404')).resolves.toBeNull();
    expect(svc.knownPriority('ME-2')).toBe(2);
    expect(svc.knownPriority('ME-404')).toBeNull();
    // A minute on, Linear is asked again; failing, the last told stands.
    failing = true;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    try {
      await expect(svc.priority('ME-2')).resolves.toBe(2);
      expect(calls.at(-1)).toBe('get_issue');
    } finally {
      vi.useRealTimers();
    }
    await expect(service(null).priority('ME-2')).resolves.toBeNull();
  });

  it('keeps the sign-in when a tool fails, and ends it when Linear refuses it', async () => {
    let refuse = false;
    const { svc, states } = withClient(async () => {
      if (refuse) throw new UnauthorizedError('nope');
      return { isError: true, content: [{ type: 'text', text: 'Issue ME-401 not found' }] };
    });
    await expect(svc.prLinks([{ issueId: 'ME-401', branch: null, cwds: [] }])).resolves.toEqual({
      'ME-401': [],
    });
    await expect(svc.roomIssues({ kind: 'project', id: 'P-1' })).resolves.toMatchObject({ state: 'error' });
    expect(svc.status()).toEqual({ state: 'signed-in' });
    refuse = true;
    await expect(svc.roomIssues({ kind: 'project', id: 'P-1' }, true)).resolves.toEqual({
      state: 'signed-out',
    });
    expect(states).toEqual(['expired']);
  });
  it('looks up an issue by its ID, whatever its status, and keeps what it found', async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const { svc, told } = withClient(async (name, args) => {
      asked.push([name, args]);
      if (args.id === 'ZZ-9')
        return { isError: true, content: [{ type: 'text', text: 'Issue ZZ-9 not found' }] };
      return text({
        id: 'ZZ-7',
        title: 'Jar labels',
        status: 'Done',
        statusType: 'completed',
        project: 'MB: 2026-Q4',
      });
    });
    await expect(svc.searchIssues(' zz-7 ')).resolves.toMatchObject({
      state: 'ok',
      issues: [{ id: 'ZZ-7', statusType: 'completed', project: 'MB: 2026-Q4' }],
    });
    expect(asked[0]).toEqual(['get_issue', expect.objectContaining({ id: 'ZZ-7' })]);
    expect(svc.lookedUp('ZZ-7')).toMatchObject({ title: 'Jar labels' });
    expect(told).toEqual([{ id: 'ZZ-7', project: 'MB: 2026-Q4' }]);
    // Linear answered that there's none: not a failure.
    await expect(svc.searchIssues('ZZ-9')).resolves.toEqual({ state: 'ok', issues: [] });
  });

  it('looks up open issues by words, leaving out closed ones', async () => {
    const { svc } = withClient(async (name, args) => {
      expect([name, args.query]).toEqual(['list_issues', 'jar']);
      return text({
        issues: [
          { id: 'ZZ-1', title: 'Jar lids', statusType: 'started' },
          { id: 'ZZ-2', title: 'Jar labels', statusType: 'completed' },
        ],
      });
    });
    const res = await svc.searchIssues('jar');
    expect(res.state === 'ok' && res.issues.map((i) => i.id)).toEqual(['ZZ-1']);
    expect(svc.lookedUp('ZZ-2')).toBeNull();
  });

  it('says why a lookup found nothing: signed out, or Linear failing', async () => {
    await expect(service(null).searchIssues('ZZ-1')).resolves.toEqual({ state: 'signed-out' });
    const { svc } = withClient(async () => {
      throw new Error('offline');
    });
    await expect(svc.searchIssues('jar')).resolves.toEqual({
      state: 'error',
      error: expect.stringContaining('offline'),
    });
    await svc.signOut();
    expect(svc.lookedUp('ZZ-1')).toBeNull();
  });

  it("asks issues' projects one at a time, telling each under the ID asked about", async () => {
    const { svc, told } = withClient(async (_name, args) =>
      args.id === 'ZZ-3'
        ? Promise.reject(new Error('offline'))
        : args.id === 'ZZ-2'
          ? { isError: true, content: [{ type: 'text', text: 'Issue ZZ-2 not found' }] }
          : text({ id: String(args.id), project: `${String(args.id)}: Q4` }),
    );
    await expect(svc.fetchProjects(['ZZ-1', 'ZZ-2', 'ZZ-3', 'ZZ-4'])).rejects.toThrow(/offline/);
    // One Linear has no such issue for is told as having no project, so it can't block the rest.
    expect(told).toEqual([
      { id: 'ZZ-1', project: 'ZZ-1: Q4' },
      { id: 'ZZ-2', project: null },
    ]);
  });
});

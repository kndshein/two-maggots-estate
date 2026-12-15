import { describe, expect, it } from 'vitest';
import { languageOf } from '../../src/renderer/chat/highlight';
import { crewAgents } from '../../src/renderer/needs-you/crew';
import { linearQuery, matches } from '../../src/renderer/palette-match';
import { issueMs } from '../../src/renderer/issue-clock';
import { countAllPrimary, stepLabel } from '../../src/renderer/away-offer';
import { AWAY_STEPS, type Agent, type IssueTime, type UatRun } from '../../src/shared/models';

describe('command palette matching', () => {
  it('matches every typed word anywhere, in any order, ignoring case', () => {
    expect(matches('Add an agent to Garden', 'garden add')).toBe(true);
    expect(matches('Pip Garden', 'pi')).toBe(true);
    expect(matches('Pip Garden', 'moss')).toBe(false);
    expect(matches('Anything', '  ')).toBe(true);
  });

  it('asks Linear only for an issue ID, or words no command matches', () => {
    expect(linearQuery('sett', 1)).toBe(''); // Typing "Settings": no Linear call.
    expect(linearQuery('uat', 4)).toBe('');
    expect(linearQuery(' shed door ', 0)).toBe('shed door');
    expect(linearQuery('zz-41', 2)).toBe('zz-41'); // An ID, even with a "Time UAT on ZZ-41" command.
    expect(linearQuery('zz-', 0)).toBe('zz-'); // Under an ID, still words nothing matches.
    // Opened on "Time UAT" before the issues' commands load: nothing yet, not a search for those words.
    expect(linearQuery('Time UAT', null)).toBe('');
    expect(linearQuery('zz-41', null)).toBe('');
  });
});

describe('syntax colours', () => {
  it("picks the language from a file's extension, on Windows paths too", () => {
    expect(languageOf('C:\\repo\\src\\app.ts')).toBe('ts');
    expect(languageOf('/repo/styles.css')).toBe('css');
    expect(languageOf('/repo/Makefile')).toBeUndefined();
    expect(languageOf('/repo/notes.unknownext')).toBeUndefined();
    expect(languageOf(undefined)).toBeUndefined();
  });
});

describe("the Needs-you card's archive offer", () => {
  const agent = (id: string, status: Agent['status']): Agent => ({
    id,
    roomId: 'r',
    name: id,
    engine: 'claude',
    model: null,
    role: 'worker',
    sessionId: null,
    status,
    worktreePath: null,
    branch: null,
    repoWorktrees: [],
    permissionMode: 'default',
    createdAt: 0,
    archivedAt: null,
    helperFor: null,
  });
  const item = {
    id: 'i',
    agentId: 'pip',
    createdAt: 0,
    resolvedAt: null,
    kind: 'crew' as const,
    room: { id: 'r', name: 'Garden' },
    agentIds: ['moss', 'pip', 'reed', 'gone'],
  };

  it("leaves out agents that are working or archived, in the offer's order", () => {
    const agents = [
      agent('pip', 'idle'),
      agent('moss', 'idle'),
      agent('reed', 'waiting_background'),
      agent('wren', 'idle'),
    ];
    expect(crewAgents(item, agents).map((a) => a.id)).toEqual(['moss', 'pip']);
  });
});

describe("an issue's time between updates from main", () => {
  const MIN = 60_000;
  const ISSUE = { id: 'GRN-42', title: 'Build header', url: 'https://linear.app/x/issue/GRN-42' };
  const time = (over: Partial<IssueTime>): IssueTime => ({
    issue: ISSUE,
    trackedMs: 10 * MIN,
    uatMs: 10 * MIN,
    awayMs: 0,
    adjustMs: 0,
    asOf: 0,
    growing: true,
    working: false,
    waiting: false,
    ...over,
  });
  const uat: UatRun = { issue: ISSUE, startedAt: -10 * MIN, lastSeenAt: 0 };

  it('grows with the UAT timer only as far as it counts: not on past a hang', () => {
    expect(issueMs(time({}), MIN, uat)).toBe(11 * MIN);
    // Main stopped seeing it run (hung): nothing past when it last did will be kept.
    expect(issueMs(time({}), 10 * MIN, uat)).toBe(10 * MIN);
  });

  it('takes off what main counted past when it last saw the timer run, once it turns out hung', () => {
    // Main sent this 50 s after its last save, holding the timer's run up to then.
    const later = time({ trackedMs: 10 * MIN + 50_000, asOf: 50_000 });
    expect(issueMs(later, MIN, uat)).toBe(11 * MIN);
    expect(issueMs(later, 3 * MIN, uat)).toBe(10 * MIN);
  });

  it('grows with an agent at work up to now', () => {
    expect(issueMs(time({ working: true }), 10 * MIN, uat)).toBe(20 * MIN);
  });

  it("doesn't grow with another issue's UAT timer", () => {
    expect(issueMs(time({}), MIN, { ...uat, issue: { ...ISSUE, id: 'GRN-43' } })).toBe(10 * MIN);
  });
});

describe("a time-away offer's buttons", () => {
  const MIN = 60_000;

  it('makes "Count all" the main button only up to an hour, so a misclick can\'t count hours', () => {
    expect(countAllPrimary(25 * MIN)).toBe(true);
    expect(countAllPrimary(60 * MIN)).toBe(true);
    expect(countAllPrimary(60 * MIN + 30_000)).toBe(true); // Shows as "Count 1h 00m", like 60 min.
    expect(countAllPrimary(61 * MIN)).toBe(false);
    expect(countAllPrimary(5 * 60 * MIN)).toBe(false);
  });

  it('labels the steps in minutes under an hour, whole hours from there', () => {
    expect(AWAY_STEPS.map(stepLabel)).toEqual(['5m', '10m', '15m', '30m', '1h', '2h', '3h', '4h']);
  });
});

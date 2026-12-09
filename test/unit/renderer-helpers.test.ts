import { describe, expect, it } from 'vitest';
import { languageOf } from '../../src/renderer/chat/highlight';
import { tidyAgents } from '../../src/renderer/needs-you/tidy';
import { matches } from '../../src/renderer/palette-match';
import type { Agent } from '../../src/shared/models';

describe('command palette matching', () => {
  it('matches every typed word anywhere, in any order, ignoring case', () => {
    expect(matches('Add an agent to Garden', 'garden add')).toBe(true);
    expect(matches('Pip Garden', 'pi')).toBe(true);
    expect(matches('Pip Garden', 'moss')).toBe(false);
    expect(matches('Anything', '  ')).toBe(true);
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
    permissionMode: 'default',
    createdAt: 0,
    archivedAt: null,
  });
  const item = {
    id: 'i',
    agentId: 'pip',
    createdAt: 0,
    resolvedAt: null,
    kind: 'tidy' as const,
    issue: { id: 'GRN-42', title: 'Build header', url: 'https://linear.app/x/issue/GRN-42' },
    agentIds: ['pip', 'moss', 'fern', 'reed', 'gone'],
  };

  it('leaves out agents that are working, on a newer task, archived, or not looked up yet', () => {
    const agents = [
      agent('pip', 'idle'),
      agent('moss', 'thinking'),
      agent('fern', 'idle'),
      agent('reed', 'waiting_background'),
      agent('wren', 'idle'),
    ];
    const issues = { pip: 'GRN-42', moss: 'GRN-42', fern: 'GRN-43', reed: 'GRN-42', wren: 'GRN-42' };
    expect(tidyAgents(item, agents, issues).map((a) => a.id)).toEqual(['pip']);
    expect(tidyAgents(item, agents, {})).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { languageOf } from '../../src/renderer/chat/highlight';
import { crewAgents } from '../../src/renderer/needs-you/crew';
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

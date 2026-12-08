import { describe, expect, it } from 'vitest';
import { senderLabel, senders } from '../../src/shared/senders';

describe('who a message is from', () => {
  it('joins the names of everyone it is from', () => {
    expect(senders(['Pip'])).toBe('Pip');
    expect(senders(['Pip', 'Moss'])).toBe('Pip & Moss');
    expect(senders(['Pip', 'Moss', 'Wren'])).toBe('Pip, Moss & Wren');
    expect(senders(['Pip', 'Pip'])).toBe('Pip');
    expect(senders([])).toBe('An agent');
  });

  const rooms = [
    { id: 'r1', name: 'two-maggots-estate' },
    { id: 'r2', name: 'garden' },
  ];
  const agents = [
    { id: 'a1', name: 'Pip', roomId: 'r1' },
    { id: 'a2', name: 'Moss', roomId: 'r1' },
    { id: 'a3', name: 'Wren', roomId: 'r2' },
  ];

  it('labels an agent with its room', () => {
    expect(senderLabel('Pip', ['a1'], agents, rooms)).toBe('Pip · two-maggots-estate');
  });

  it('gives agents in one room that room once, and agents in different rooms one each', () => {
    expect(senderLabel('Pip & Moss', ['a1', 'a2'], agents, rooms)).toBe('Pip & Moss · two-maggots-estate');
    expect(senderLabel('Pip & Wren', ['a1', 'a3'], agents, rooms)).toBe(
      'Pip · two-maggots-estate & Wren · garden',
    );
  });

  it('uses the room the agent is in now, not when it wrote', () => {
    const moved = agents.map((a) => (a.id === 'a1' ? { ...a, roomId: 'r2' } : a));
    expect(senderLabel('Pip', ['a1'], moved, rooms)).toBe('Pip · garden');
  });

  it('shows the stored name alone without ids (the app, the majordomo, older messages)', () => {
    expect(senderLabel('Two Maggots Estate', undefined, agents, rooms)).toBe('Two Maggots Estate');
    expect(senderLabel('Majordomo', [], agents, rooms)).toBe('Majordomo');
  });

  it('shows the stored name when an agent isn’t known any more (archived)', () => {
    expect(senderLabel('Pip & Gone', ['a1', 'gone'], agents, rooms)).toBe('Pip & Gone');
  });

  it('shows just the name when its room is gone', () => {
    expect(senderLabel('Pip', ['a1'], agents, [])).toBe('Pip');
  });
});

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

  it('uses the room’s name now, not when the agent wrote', () => {
    const renamed = rooms.map((r) => (r.id === 'r1' ? { ...r, name: 'estate' } : r));
    expect(senderLabel('Pip', ['a1'], agents, renamed)).toBe('Pip · estate');
  });

  it('shows the stored name alone without ids (the app, the majordomo, older messages)', () => {
    expect(senderLabel('Two Maggots Estate', undefined, agents, rooms)).toBe('Two Maggots Estate');
    expect(senderLabel('Majordomo', [], agents, rooms)).toBe('Majordomo');
  });

  it('labels the app’s message about a room with that room, as it is now', () => {
    expect(senderLabel('Two Maggots Estate', undefined, agents, rooms, ['r2'])).toBe(
      'Two Maggots Estate · garden',
    );
    expect(senderLabel('Two Maggots Estate', [], agents, rooms, ['r1', 'r2', 'gone'])).toBe(
      'Two Maggots Estate · two-maggots-estate & garden',
    );
    expect(senderLabel('Two Maggots Estate', undefined, agents, rooms, ['gone'])).toBe('Two Maggots Estate');
  });

  it('shows the stored name when an agent isn’t known any more (archived)', () => {
    expect(senderLabel('Pip & Gone', ['a1', 'gone'], agents, rooms)).toBe('Pip & Gone');
  });

  it('shows just the name when its room is gone', () => {
    expect(senderLabel('Pip', ['a1'], agents, [])).toBe('Pip');
  });
});

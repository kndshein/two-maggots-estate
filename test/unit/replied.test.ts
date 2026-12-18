// Which of an agent's own words its chat dims (shared/replied). The majordomo's
// chat, by its threads: threads-view.test.ts.

import { describe, expect, it } from 'vitest';
import type { ChatMessage, MessageBody } from '../../src/shared/models';
import { repliedInWorkersChat } from '../../src/shared/replied';

/** A message at `at`, its id too. */
const at = (createdAt: number, body: MessageBody): ChatMessage => ({
  id: String(createdAt),
  agentId: 'a1',
  role: body.type === 'user' ? 'user' : 'assistant',
  body,
  createdAt,
});
const says = (createdAt: number, roomId?: string) =>
  at(createdAt, { type: 'assistant', text: 'News', ...(roomId ? { roomId } : {}) });
const person = (createdAt: number, queuedAt?: number) =>
  at(createdAt, { type: 'user', text: 'Hi', ...(queuedAt ? { queuedAt } : {}) });
const report = (createdAt: number) => at(createdAt, { type: 'user', text: 'Done', from: 'Pip' });

describe('in a worker’s chat', () => {
  it('dims all it said before the person’s latest message', () => {
    const chat = [says(1), person(2), says(3), report(4), says(5)];
    expect([...repliedInWorkersChat(chat)]).toEqual(['1']);
    expect([...repliedInWorkersChat([...chat, person(6)])]).toEqual(['1', '3', '5']);
    expect([...repliedInWorkersChat([says(1), report(2)])]).toEqual([]);
  });
});

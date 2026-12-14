// Which of an agent's own words its chat dims (shared/replied), and the links it
// works that out from as they reach the window. What makes the links:
// message-links.test.ts.

import { describe, expect, it } from 'vitest';
import type { ChatMessage, LinkRole, MessageBody, MessageLink } from '../../src/shared/models';
import { repliedInMajordomosChat, repliedInWorkersChat } from '../../src/shared/replied';
import { useChat } from '../../src/renderer/store/chat';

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

let seq = 0;
const link = (
  messageId: string,
  role: LinkRole,
  to: { decisionId?: string; roomId?: string } = {},
  when = Number(messageId),
): MessageLink => ({
  seq: ++seq,
  messageId,
  role,
  decisionId: to.decisionId ?? null,
  roomId: to.roomId ?? null,
  at: when,
});

describe('in a worker’s chat', () => {
  it('dims all it said before the person’s latest message', () => {
    const chat = [says(1), person(2), says(3), report(4), says(5)];
    expect([...repliedInWorkersChat(chat)]).toEqual(['1']);
    expect([...repliedInWorkersChat([...chat, person(6)])]).toEqual(['1', '3', '5']);
    expect([...repliedInWorkersChat([says(1), report(2)])]).toEqual([]);
  });
});

describe('in the majordomo’s chat', () => {
  const replied = (messages: ChatMessage[], links: MessageLink[] = [], since = 0, open: string[] = []) => [
    ...repliedInMajordomosChat(messages, { links, since }, new Map(open.map((id) => [id, {}]))),
  ];

  it('dims nothing for a message nobody said the subject of', () => {
    expect(replied([says(1, 'garden'), says(2), person(3)])).toEqual([]);
  });

  it('dims what came before messages from before links were kept, as their subject isn’t known', () => {
    const chat = [says(1, 'garden'), person(2), says(3), person(6)];
    expect(replied(chat, [], 5)).toEqual(['1']);
    // But not one whose subject is: an answer from Needs-you.
    expect(replied(chat, [link('2', 'answers', { decisionId: 'd', roomId: 'shed' })], 5)).toEqual([]);
  });

  it('counts a queued message from when it was written, not when it was read', () => {
    const chat = [says(1, 'garden'), says(5, 'garden'), person(8, 3)];
    expect(replied(chat, [link('8', 'about', { roomId: 'garden' }, 3)])).toEqual(['1']);
  });

  it('keeps one that asks two things bright until both are replied to', () => {
    const chat = [says(1, 'garden'), person(2)];
    const links = [
      link('1', 'asks', { decisionId: 'a', roomId: 'garden' }),
      link('1', 'asks', { decisionId: 'b', roomId: 'garden' }),
      link('2', 'about', { decisionId: 'a', roomId: 'garden' }),
    ];
    expect(replied(chat, links, 0, ['a', 'b'])).toEqual([]);
    // Closed since.
    expect(replied(chat, links, 0, ['a'])).toEqual(['1']);
  });
});

describe('the links the window holds', () => {
  it('replaces one message’s as they change, once the chat is loaded', () => {
    const { setLinks, setTranscript } = useChat.getState();
    const links = () => useChat.getState().links['a1'];
    const [asks, about, again] = [
      link('1', 'asks', { decisionId: 'a' }),
      link('2', 'about', { roomId: 'garden' }),
      link('2', 'about', { roomId: 'shed' }),
    ];
    setLinks('a1', '1', [asks!]);
    expect(links()).toBeUndefined();
    setTranscript('a1', [], { links: [asks!], since: 7 });
    setLinks('a1', '2', [about!]);
    setLinks('a1', '2', [again!]);
    expect(links()).toEqual({ links: [asks, again], since: 7 });
  });
});

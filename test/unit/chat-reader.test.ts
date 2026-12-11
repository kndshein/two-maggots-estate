import { describe, expect, it } from 'vitest';
import {
  chatPage,
  LATEST_MAX,
  MESSAGE_MAX,
  OLDER_MAX,
  READ_MAX,
  readMessage,
  searchChats,
  type Chat,
} from '../../src/core/lead/chat-reader';
import type { ChatMessage, MessageBody } from '../../src/shared/models';

let n = 0;
function msg(body: MessageBody, createdAt = ++n): ChatMessage {
  return { id: `m${++n}`, agentId: 'a', role: 'system', body, createdAt };
}
const said = (text: string, at?: number) => msg({ type: 'assistant', text }, at);
const chatOf = (name: string, messages: ChatMessage[]): Chat => ({
  agent: { id: name.toLowerCase(), name },
  room: 'Garden',
  messages,
  labels: { self: name },
});

describe('reading a chat for the majordomo', () => {
  it('gives the latest entries oldest first, and pages back with the older cursor', () => {
    const messages = Array.from({ length: 25 }, (_, i) => said(`reply ${i}`));
    const chat = chatOf('Pip', messages);
    const first = chatPage(chat, {});
    expect(first.entries.map((e) => e.text)).toEqual(
      messages.slice(5).map((m) => (m.body as { text: string }).text),
    );
    expect(first.older).toBe(messages[5]!.id);
    const second = chatPage(chat, { before: first.older!, limit: 3 });
    expect(second.entries.map((e) => e.text)).toEqual(['reply 2', 'reply 3', 'reply 4']);
    expect(chatPage(chat, { before: messages[2]!.id }).older).toBeNull();
    expect(() => chatPage(chat, { before: 'nope' })).toThrow(/No message nope in Pip's chat/);
  });

  it('cuts the latest message at 6,000 characters and older ones at 2,000, and stops at 16,000 a read', () => {
    const big = (c: string) => c.repeat(LATEST_MAX + 500);
    const chat = chatOf('Pip', [
      said(big('a')),
      said(big('b')),
      msg({ type: 'note', text: 'n' }),
      said(big('c')),
    ]);
    const page = chatPage(chat, {});
    const [, older, latest] = page.entries.filter((e) => e.kind === 'said');
    expect(latest?.text.startsWith(`${'c'.repeat(LATEST_MAX)}… [cut at ${LATEST_MAX} of 6500`)).toBe(true);
    expect(older?.text.startsWith(`${'b'.repeat(OLDER_MAX)}… [cut at ${OLDER_MAX} of 6500`)).toBe(true);
    // The latest is still cut at 6,000 when paging back from the note.
    const back = chatPage(chat, { before: chat.messages[2]!.id });
    expect(back.entries.map((e) => e.text.length < OLDER_MAX + 200)).toEqual([true, true]);
    // Each entry is about 2,100 characters as JSON: twelve don't fit in one read.
    const many = chatOf(
      'Pip',
      Array.from({ length: 12 }, () => said('x'.repeat(OLDER_MAX))),
    );
    const full = chatPage(many, {});
    expect(JSON.stringify(full.entries).length).toBeLessThanOrEqual(READ_MAX);
    expect(full.entries.length).toBeLessThan(12);
    expect(full.older).toBe(full.entries[0]?.id);
  });

  it('folds only the tool calls before the cursor, even one from a page of single calls', () => {
    const tool = () =>
      msg({ type: 'tool', toolUseId: 't', tool: 'Read', input: {}, ok: true, startedAt: 1, endedAt: 2 });
    const calls = [tool(), tool(), tool(), tool()];
    const chat = chatOf('Pip', [said('start'), ...calls, said('done')]);
    const single = chatPage(chat, { tools: true, limit: 3 });
    expect(single.older).toBe(calls[2]!.id);
    const folded = chatPage(chat, { before: single.older! });
    expect(folded.entries.map((e) => e.text)).toEqual(['start', 'Ran 2 tools: Read ×2']);
  });

  it('reads one message whole up to 40,000 characters, and a tool call with its input', () => {
    const long = said('z'.repeat(MESSAGE_MAX + 10));
    const call = msg({
      type: 'tool',
      toolUseId: 't',
      tool: 'Bash',
      input: { command: 'npm test -- --run' },
      ok: true,
      startedAt: 1,
      endedAt: 2,
    });
    const chat = chatOf('Pip', [long, call]);
    expect(readMessage(chat, long.id).text).toHaveLength(MESSAGE_MAX + 1);
    expect(readMessage(chat, call.id).text).toBe(
      'Bash npm test -- --run\nInput: {\n  "command": "npm test -- --run"\n}',
    );
    expect(() => readMessage(chat, 'nope')).toThrow(/No message nope/);
  });

  it('searches chats in any case, newest first, around where the text is, paging back', () => {
    const pip = chatOf('Pip', [
      msg({ type: 'user', text: 'Where is the Teapot?' }, 10),
      msg({ type: 'tool', toolUseId: 't', tool: 'Grep', input: { pattern: 'teapot' }, startedAt: 1 }, 20),
    ]);
    const moss = chatOf('Moss', [said(`${'y'.repeat(5000)} teapot ${'y'.repeat(5000)}`, 15)]);
    const got = searchChats([pip, moss], 'TEAPOT', { every: true });
    expect(got.matches.map((m) => [m.agent, m.kind])).toEqual([
      ['Pip', 'tools'],
      ['Moss', 'said'],
      ['Pip', 'said'],
    ]);
    const around = got.matches[1]!.text;
    expect(around).toContain(' teapot ');
    expect(around.length).toBeLessThanOrEqual(OLDER_MAX + 2);
    const page = searchChats([pip, moss], 'teapot', { every: true, limit: 2 });
    expect(page.older).toBe(page.matches[1]?.id);
    const next = searchChats([pip, moss], 'teapot', { every: true, before: page.older! });
    expect(next).toEqual({ matches: [expect.objectContaining({ agent: 'Pip', kind: 'said' })], older: null });
    expect(() => searchChats([pip], ' ', { every: false })).toThrow(/Give some text/);
    // Not by who said it: Moss's name is in none of its text.
    expect(searchChats([pip, moss], 'moss', { every: true }).matches).toEqual([]);
  });
});

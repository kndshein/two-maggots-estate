import { beforeEach, describe, expect, it } from 'vitest';
import {
  BATCH,
  chatPage,
  LATEST_MAX,
  MESSAGE_MAX,
  OLDER_MAX,
  READ_MAX,
  readMessage,
  searchChats,
  type Chat,
} from '../../src/core/lead/chat-reader';
import { createRepos, openDatabase, type Repos } from '../../src/core/db';
import { roleForBody, type ChatMessage, type MessageBody } from '../../src/shared/models';

let db: ReturnType<typeof openDatabase>;
let repos: Repos;
let n = 0;

/** Stores a message at a set time (several may share one, as they can in the app). */
function put(chat: Chat, body: MessageBody, createdAt = ++n): ChatMessage {
  const id = `m${++n}`;
  db.prepare('INSERT INTO messages (id, agent_id, role, body_json, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    chat.agent.id,
    roleForBody(body),
    JSON.stringify(body),
    createdAt,
  );
  return repos.messages.get(id) as ChatMessage;
}
const said = (chat: Chat, text: string, at?: number) => put(chat, { type: 'assistant', text }, at);
const tool = (chat: Chat, input: Record<string, unknown> = {}, name = 'Read', at?: number) =>
  put(chat, { type: 'tool', toolUseId: 't', tool: name, input, ok: true, startedAt: 1, endedAt: 2 }, at);

function chatOf(name: string): Chat {
  const a = repos.agents.create({ roomId: null, name, engine: 'claude' });
  return { agent: { id: a.id, name }, room: 'Garden', labels: { self: name } };
}

beforeEach(() => {
  db = openDatabase(':memory:');
  repos = createRepos(db);
});

describe('reading a chat for the majordomo', () => {
  it('gives the latest entries oldest first, and pages back with the older cursor, ties and all', () => {
    const chat = chatOf('Pip');
    // All at one time: the cursor still pages in the order they were stored.
    const messages = Array.from({ length: 25 }, (_, i) => said(chat, `reply ${i}`, 7));
    const first = chatPage(repos.messages, chat, {});
    expect(first.entries.map((e) => e.text)).toEqual(
      messages.slice(5).map((m) => (m.body as { text: string }).text),
    );
    expect(first.older).toBe(messages[5]!.id);
    const second = chatPage(repos.messages, chat, { before: first.older!, limit: 3 });
    expect(second.entries.map((e) => e.text)).toEqual(['reply 2', 'reply 3', 'reply 4']);
    expect(chatPage(repos.messages, chat, { before: messages[2]!.id }).older).toBeNull();
    expect(() => chatPage(repos.messages, chat, { before: 'nope' })).toThrow(/No message nope in Pip's chat/);
    const other = said(chatOf('Moss'), 'not yours');
    expect(() => chatPage(repos.messages, chat, { before: other.id })).toThrow(/No message .* in Pip's chat/);
  });

  it('cuts the latest message at 6,000 characters and older ones at 2,000, and stops at 16,000 a read', () => {
    const big = (c: string) => c.repeat(LATEST_MAX + 500);
    const chat = chatOf('Pip');
    said(chat, big('a'));
    said(chat, big('b'));
    const note = put(chat, { type: 'note', text: 'n' });
    said(chat, big('c'));
    const page = chatPage(repos.messages, chat, {});
    const [, older, latest] = page.entries.filter((e) => e.kind === 'said');
    expect(latest?.text.startsWith(`${'c'.repeat(LATEST_MAX)}… [cut at ${LATEST_MAX} of 6500`)).toBe(true);
    expect(older?.text.startsWith(`${'b'.repeat(OLDER_MAX)}… [cut at ${OLDER_MAX} of 6500`)).toBe(true);
    // The chat's latest is the one cut at 6,000, so paging back cuts both at 2,000.
    const back = chatPage(repos.messages, chat, { before: note.id });
    expect(back.entries.map((e) => e.text.length < OLDER_MAX + 200)).toEqual([true, true]);
    // Each entry is about 2,100 characters as JSON: twelve don't fit in one read.
    const many = chatOf('Moss');
    for (let i = 0; i < 12; i++) said(many, 'x'.repeat(OLDER_MAX));
    const full = chatPage(repos.messages, many, {});
    expect(JSON.stringify(full.entries).length).toBeLessThanOrEqual(READ_MAX);
    expect(full.entries.length).toBeLessThan(12);
    expect(full.older).toBe(full.entries[0]?.id);
  });

  it('folds only the tool calls before the cursor, even one from a page of single calls', () => {
    const chat = chatOf('Pip');
    said(chat, 'start');
    const calls = [tool(chat), tool(chat), tool(chat), tool(chat)];
    said(chat, 'done');
    const single = chatPage(repos.messages, chat, { tools: true, limit: 3 });
    expect(single.older).toBe(calls[2]!.id);
    const folded = chatPage(repos.messages, chat, { before: single.older! });
    expect(folded.entries.map((e) => e.text)).toEqual(['start', 'Ran 2 tools: Read ×2']);
  });

  it('loads a batch at a time, folding a run of tool calls that spans batches whole', () => {
    const chat = chatOf('Pip');
    const before = Array.from({ length: 30 }, (_, i) => said(chat, `said ${i}`));
    for (let i = 0; i < BATCH + 100; i++) tool(chat);
    said(chat, 'done');
    const page = chatPage(repos.messages, chat, {});
    expect(page.entries.map((e) => e.text)).toEqual([
      ...before.slice(12).map((m) => (m.body as { text: string }).text),
      `Ran ${BATCH + 100} tools: Read ×${BATCH + 100}`,
      'done',
    ]);
    expect(page.older).toBe(before[12]!.id);
  });

  it('reads one message whole up to 40,000 characters, and a tool call with its input', () => {
    const chat = chatOf('Pip');
    const long = said(chat, 'z'.repeat(MESSAGE_MAX + 10));
    const call = tool(chat, { command: 'npm test -- --run' }, 'Bash');
    expect(readMessage(repos.messages, chat, long.id).text).toHaveLength(MESSAGE_MAX + 1);
    expect(readMessage(repos.messages, chat, call.id).text).toBe(
      'Bash npm test -- --run\nInput: {\n  "command": "npm test -- --run"\n}',
    );
    expect(() => readMessage(repos.messages, chat, 'nope')).toThrow(/No message nope/);
    const other = said(chatOf('Moss'), 'not yours');
    expect(() => readMessage(repos.messages, chat, other.id)).toThrow(/in Pip's chat/);
  });

  it('searches chats in any case, newest first, around where the text is, paging back', () => {
    const pip = chatOf('Pip');
    const moss = chatOf('Moss');
    put(pip, { type: 'user', text: 'Where is the Teapot?' }, 10);
    put(pip, { type: 'tool', toolUseId: 't', tool: 'Grep', input: { pattern: 'teapot' }, startedAt: 1 }, 20);
    said(moss, `${'y'.repeat(5000)} teapot ${'y'.repeat(5000)}`, 15);
    const got = searchChats(repos.messages, [pip, moss], 'TEAPOT', { every: true });
    expect(got.matches.map((m) => [m.agent, m.kind])).toEqual([
      ['Pip', 'tools'],
      ['Moss', 'said'],
      ['Pip', 'said'],
    ]);
    const around = got.matches[1]!.text;
    expect(around).toContain(' teapot ');
    expect(around.length).toBeLessThanOrEqual(OLDER_MAX + 2);
    const page = searchChats(repos.messages, [pip, moss], 'teapot', { every: true, limit: 2 });
    expect(page.older).toBe(page.matches[1]?.id);
    const next = searchChats(repos.messages, [pip, moss], 'teapot', { every: true, before: page.older! });
    expect(next).toEqual({ matches: [expect.objectContaining({ agent: 'Pip', kind: 'said' })], older: null });
    // One chat's search doesn't reach another's, nor take its cursor.
    expect(searchChats(repos.messages, [moss], 'teapot', { every: false }).matches).toHaveLength(1);
    expect(() =>
      searchChats(repos.messages, [moss], 'teapot', { every: false, before: got.matches[0]!.id }),
    ).toThrow(/older cursor/);
    expect(() => searchChats(repos.messages, [pip], ' ', { every: false })).toThrow(/Give some text/);
    // Not by who said it: Moss's name is in none of its text.
    expect(searchChats(repos.messages, [pip, moss], 'moss', { every: true }).matches).toEqual([]);
  });

  it('finds % and _ and other characters as they are, not as wildcards or JSON escapes', () => {
    const pip = chatOf('Pip');
    said(pip, 'It is 100% done');
    said(pip, 'It is 100 done');
    said(pip, 'Saved in a_b.ts');
    said(pip, 'Saved in axb.ts');
    said(pip, 'Run C:\\tools\\go.exe and say "hi"\nthen stop');
    const texts = (q: string) =>
      searchChats(repos.messages, [pip], q, { every: false }).matches.map((m) => m.text);
    expect(texts('100%')).toEqual(['It is 100% done']);
    expect(texts('a_b')).toEqual(['Saved in a_b.ts']);
    expect(texts('C:\\tools\\go')).toHaveLength(1);
    expect(texts('say "hi"\nthen')).toHaveLength(1);
    // The SQL itself treats them literally, before the text shown is checked.
    expect(repos.messages.newest({ text: ['100%'], limit: 10 })).toHaveLength(1);
    expect(repos.messages.newest({ text: ['a_b'], limit: 10 })).toHaveLength(1);
  });

  it('finds words a tool line joins, paths shown with forward slashes, and other cases beyond ASCII', () => {
    const pip = chatOf('Pip');
    tool(pip, { command: 'npm   test' }, 'Bash');
    tool(pip, { file_path: 'C:\\repo\\src\\core\\lead\\chat-reader.ts' }, 'Edit');
    said(pip, 'Le CAFÉ est fermé');
    const texts = (q: string) =>
      searchChats(repos.messages, [pip], q, { every: false }).matches.map((m) => m.text);
    expect(texts('Bash npm test')).toEqual(['Bash npm test']);
    expect(texts('core/lead/chat-reader.ts')).toHaveLength(1);
    expect(texts('café')).toEqual(['Le CAFÉ est fermé']);
    expect(texts('EST FERMÉ')).toEqual(['Le CAFÉ est fermé']);
  });

  it("doesn't count a match only inside a tool's input or a JSON key, even past the first batch", () => {
    const pip = chatOf('Pip');
    said(pip, 'The zebra is in the shed.');
    // Stored JSON holds "zebra", but what's shown ("Write a.ts") doesn't.
    for (let i = 0; i < BATCH + 5; i++) tool(pip, { file_path: 'a.ts', content: 'zebra' }, 'Write');
    expect(repos.messages.newest({ text: ['zebra'], limit: 1000 })).toHaveLength(BATCH + 6);
    const got = searchChats(repos.messages, [pip], 'zebra', { every: false });
    expect(got).toEqual({
      matches: [expect.objectContaining({ text: 'The zebra is in the shed.' })],
      older: null,
    });
    expect(searchChats(repos.messages, [pip], 'assistant', { every: false }).matches).toEqual([]);
  });
});

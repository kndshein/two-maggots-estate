import { describe, expect, it } from 'vitest';
import { chatEntries, toolLine } from '../../src/core/agents/chat-text';
import type { ChatMessage, MessageBody } from '../../src/shared/models';

let n = 0;
function msg(body: MessageBody): ChatMessage {
  n++;
  return { id: `m${n}`, agentId: 'a', role: 'system', body, createdAt: n };
}
const tool = (name: string, input: unknown, end: { ok?: boolean; summary?: string; blocked?: string } = {}) =>
  msg({
    type: 'tool',
    toolUseId: `t${n}`,
    tool: name,
    input,
    startedAt: 1,
    ...('ok' in end || 'blocked' in end ? { endedAt: 2 } : {}),
    ...end,
  });

describe('an agent’s chat as text', () => {
  const chat = [
    msg({ type: 'user', text: 'Fix the header.' }),
    msg({ type: 'user', text: 'Pip is done.', from: 'Pip', fromAgentIds: ['p'] }),
    tool('Bash', { command: 'npm test' }, { ok: false, summary: '2 failed' }),
    tool('Bash', { command: 'npm run lint' }, { ok: true }),
    tool('Read', { file_path: 'C:\\repo\\src\\core\\app.ts' }, { ok: true }),
    tool('Write', { file_path: '/x.ts' }, { blocked: 'outside the task' }),
    msg({ type: 'turn_end', result: 'success' }),
    tool('Grep', { pattern: 'header' }, { ok: true, summary: '3 files' }),
    msg({ type: 'assistant', text: 'Done.' }),
    msg({ type: 'note', text: 'Handed to Pip.' }),
    msg({
      type: 'note',
      text: 'Ship it.',
      unsent: { reason: 'the app closed while it was queued', answering: 'd1' },
    }),
    msg({ type: 'error', message: 'Session lost.' }),
    msg({ type: 'turn_end', result: 'interrupted' }),
    msg({ type: 'turn_end', result: 'error', text: 'Out of tokens.' }),
  ];

  it('labels who said what, folds runs of tool calls, and leaves out turns that ended as they should', () => {
    const got = chatEntries(chat, { self: 'Wren', tools: 'fold', sender: (b) => `${b.from} · Garden` });
    expect(got.map((e) => [e.kind, e.who, e.text])).toEqual([
      ['said', 'The person', 'Fix the header.'],
      ['said', 'Pip · Garden', 'Pip is done.'],
      ['tools', undefined, 'Ran 4 tools: Bash ×2 (1 failed), Read ×1, Write ×1 (1 blocked)'],
      // A turn's end splits the runs, though it isn't shown; one call alone gets its own line.
      ['tools', undefined, 'Grep header: 3 files'],
      ['said', 'Wren', 'Done.'],
      ['note', undefined, 'Handed to Pip.'],
      ['note', undefined, 'Not sent (the app closed while it was queued): Ship it.'],
      ['error', undefined, 'Session lost.'],
      ['turn', undefined, 'The turn was interrupted.'],
      ['turn', undefined, 'The turn failed: Out of tokens.'],
    ]);
    // A folded run goes by its first call: paging back from it starts before the run.
    expect(got[2]).toMatchObject({ id: chat[2]!.id });
  });

  it('labels the majordomo’s messages with their room, and the person’s answers with the decision they answer', () => {
    const msgs = [
      msg({ type: 'assistant', text: 'Pip is done.', roomId: 'r1' }),
      msg({ type: 'assistant', text: 'Old news.', roomId: 'gone' }),
      msg({ type: 'user', text: 'Ship it.', answering: 'd1' }),
      msg({ type: 'user', text: 'Hm.', answering: 'closed-long-ago' }),
    ];
    const got = chatEntries(msgs, {
      self: 'Majordomo',
      tools: 'none',
      roomName: (id) => ({ r1: 'Garden' })[id],
      question: (id) => ({ d1: 'Ship the footer?' })[id],
    });
    expect(got.map((e) => e.who)).toEqual([
      'Majordomo (about Garden)',
      'Majordomo',
      'The person (answering "Ship the footer?" from Needs-you)',
      'The person',
    ]);
  });

  it('lists tool calls one by one, or leaves them out', () => {
    const each = chatEntries(chat, { self: 'Wren', tools: 'each' }).filter((e) => e.kind === 'tools');
    expect(each.map((e) => e.text)).toEqual([
      'Bash npm test (failed): 2 failed',
      'Bash npm run lint',
      'Read …/src/core/app.ts',
      'Write x.ts (blocked: outside the task)',
      'Grep header: 3 files',
    ]);
    expect(chatEntries(chat, { self: 'Wren', tools: 'none' }).some((e) => e.kind === 'tools')).toBe(false);
    // Without a sender label, the stored `from` is shown.
    expect(chatEntries(chat, { self: 'Wren', tools: 'none' })[1]?.who).toBe('Pip');
  });

  it('labels Antigravity’s tool calls the way the chat does, and calls still running', () => {
    const run = tool('run_command', { CommandLine: 'npm   test' });
    const edit = tool('write_file', { Path: 'C:\\a\\b\\c\\d.ts' }, { ok: true });
    if (run.body.type !== 'tool' || edit.body.type !== 'tool') throw new Error('not tools');
    expect(toolLine(run.body)).toBe('run_command npm test (not finished)');
    expect(toolLine(edit.body)).toBe('write_file …/b/c/d.ts');
  });
});

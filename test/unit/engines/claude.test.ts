import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { ClaudeEngine } from '../../../src/core/engines/claude/engine';
import { parseAuthStatus } from '../../../src/core/engines/claude/login';
import { ClaudeEventMapper } from '../../../src/core/engines/claude/mapper';
import type { AgentEvent } from '../../../src/core/engines/types';
import { statusForTool } from '../../../src/core/engines/types';
import { fakeClaudeQuery } from '../../fakes/fake-claude-query';
import { PROMPTS } from '../../fakes/scripts';

const m = (x: Record<string, unknown>) => x as unknown as SDKMessage;
const base = { uuid: 'u', session_id: 's1', parent_tool_use_id: null };

describe('ClaudeEventMapper', () => {
  it('maps init to a session event once', () => {
    const mapper = new ClaudeEventMapper();
    const init = m({ type: 'system', subtype: 'init', ...base, apiKeySource: 'none' });
    expect(mapper.map(init)).toEqual([{ kind: 'session', sessionId: 's1' }]);
    expect(mapper.map(init)).toEqual([]);
  });

  it.each(['ANTHROPIC_API_KEY', 'apiKeyHelper', 'user'])('refuses an API-key login (%s)', (apiKeySource) => {
    const mapper = new ClaudeEventMapper();
    const out = mapper.map(m({ type: 'system', subtype: 'init', ...base, apiKeySource }));
    expect(mapper.apiKeyDetected).toBe(true);
    expect(out[0]?.kind).toBe('error');
    expect(out.some((e) => e.kind === 'session')).toBe(false);
  });

  it('accepts an oauth (subscription) login', () => {
    const mapper = new ClaudeEventMapper();
    mapper.map(m({ type: 'system', subtype: 'init', ...base, apiKeySource: 'oauth' }));
    expect(mapper.apiKeyDetected).toBe(false);
  });

  it('maps text deltas to partial text and sets thinking', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('idle');
    const out = mapper.map(
      m({
        type: 'stream_event',
        ...base,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'po' } },
      }),
    );
    expect(out).toEqual([
      { kind: 'status', status: 'thinking' },
      { kind: 'assistant_text', text: 'po', partial: true },
    ]);
  });

  it('maps assistant blocks to text and tool_start with a derived status', () => {
    const mapper = new ClaudeEventMapper();
    const out = mapper.map(
      m({
        type: 'assistant',
        ...base,
        message: {
          content: [
            { type: 'text', text: 'Let me look.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
          ],
        },
      }),
    );
    expect(out).toEqual<AgentEvent[]>([
      { kind: 'assistant_text', text: 'Let me look.' },
      { kind: 'status', status: 'reading' },
      { kind: 'tool_start', toolUseId: 't1', tool: 'Read', input: { file_path: 'a.ts' } },
    ]);
  });

  it('maps tool results to tool_end with a summary', () => {
    const mapper = new ClaudeEventMapper();
    const out = mapper.map(
      m({
        type: 'user',
        ...base,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [{ type: 'text', text: 'boom' }],
              is_error: true,
            },
          ],
        },
      }),
    );
    expect(out[0]).toEqual({ kind: 'tool_end', toolUseId: 't1', ok: false, summary: 'boom' });
  });

  it('ignores subagent messages', () => {
    const mapper = new ClaudeEventMapper();
    const sub = { ...base, parent_tool_use_id: 'task1' };
    expect(
      mapper.map(m({ type: 'assistant', ...sub, message: { content: [{ type: 'text', text: 'x' }] } })),
    ).toEqual([]);
  });

  it('maps results to turn_end, and to interrupted after an interrupt', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('thinking');
    expect(
      mapper.map(m({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'done' })),
    ).toEqual([
      { kind: 'session', sessionId: 's1' },
      { kind: 'turn_end', result: 'success', text: 'done' },
      { kind: 'status', status: 'idle' },
    ]);
    mapper.markInterrupting();
    const out = mapper.map(m({ type: 'result', ...base, subtype: 'error_during_execution', is_error: true }));
    expect(out).toContainEqual({ kind: 'turn_end', result: 'interrupted' });
    // The flag clears after one turn.
    const next = mapper.map(m({ type: 'result', ...base, subtype: 'error_max_turns', is_error: true }));
    expect(next.find((e) => e.kind === 'turn_end')).toMatchObject({ result: 'error' });
  });
});

describe('statusForTool', () => {
  it.each([
    ['Read', 'reading'],
    ['Grep', 'reading'],
    ['WebSearch', 'reading'],
    ['Edit', 'editing'],
    ['MultiEdit', 'editing'],
    ['Bash', 'running_command'],
    ['Task', 'thinking'],
  ])('%s → %s', (tool, status) => {
    expect(statusForTool(tool)).toBe(status);
  });
});

describe('ClaudeEngine options', () => {
  it('starts in default permission mode, with API keys stripped, and the person’s settings', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-pass';
    try {
      const query = fakeClaudeQuery();
      const engine = new ClaudeEngine({ query });
      const session = await engine.start({
        agentId: 'a1',
        cwd: process.cwd(),
        model: 'haiku',
        systemPromptAppend: 'You are Pip.',
        onPermission: async () => ({ behavior: 'allow' }),
      });
      const opts = query.calls[0]!;
      expect(opts.permissionMode).toBe('default');
      expect(opts.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(opts.env?.PATH ?? opts.env?.Path).toBeTruthy();
      expect(opts.settingSources).toEqual(['user', 'project', 'local']);
      expect(opts.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'You are Pip.' });
      expect(opts.includePartialMessages).toBe(true);
      expect(opts.model).toBe('haiku');
      expect(opts.cwd).toBe(process.cwd());
      expect(opts.abortController).toBeInstanceOf(AbortController);
      expect(opts.resume).toBeUndefined();
      await session.stop();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('serves app tools from an in-process MCP server, allowing only those', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      appTools: [{ name: 'list_rooms', description: 'Lists rooms.', input: {}, run: async () => '[]' }],
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const opts = query.calls[0]!;
    expect(Object.keys(opts.mcpServers ?? {})).toEqual(['estate']);
    expect(opts.mcpServers?.estate).toMatchObject({ type: 'sdk', name: 'estate' });
    expect(opts.allowedTools).toEqual(['mcp__estate__list_rooms']);
    expect(opts.permissionMode).toBe('default');
    await session.stop();
  });

  it('gives workers no app tools', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    expect(query.calls[0]?.mcpServers).toBeUndefined();
    expect(query.calls[0]?.allowedTools).toBeUndefined();
    await session.stop();
  });

  it('passes the session id when resuming', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      resumeSessionId: 'abc',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    expect(query.calls[0]?.resume).toBe('abc');
    await session.stop();
  });

  it('stops the session if the CLI reports an API-key login', async () => {
    const session = await new ClaudeEngine({
      query: fakeClaudeQuery({ apiKeySource: 'ANTHROPIC_API_KEY' }),
    }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    await session.send(PROMPTS.hello);
    const events: AgentEvent[] = [];
    for await (const e of session.events) events.push(e);
    expect(events.some((e) => e.kind === 'error' && e.message.includes('API-key'))).toBe(true);
    expect(events.some((e) => e.kind === 'assistant_text')).toBe(false);
    await expect(session.sessionId).rejects.toThrow();
  });

  it('denies a permission request when the SDK aborts it', async () => {
    let seen: unknown;
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: () => new Promise(() => undefined), // never answered
    });
    const canUseTool = query.calls[0]!.canUseTool!;
    const ac = new AbortController();
    const pending = canUseTool('Bash', { command: 'ls' }, {
      signal: ac.signal,
      toolUseID: 't',
    } as never).then((r) => (seen = r));
    ac.abort();
    await pending;
    expect(seen).toEqual({ behavior: 'deny', message: 'Cancelled' });
    await session.stop();
  });

  it('opens the real TUI with --resume', () => {
    const engine = new ClaudeEngine();
    expect(engine.terminalCommand({ cwd: '.', sessionId: 's1' })).toEqual({
      file: 'claude',
      args: ['--resume', 's1'],
    });
    expect(engine.terminalCommand({ cwd: '.' })).toEqual({ file: 'claude', args: [] });
  });
});

describe('Claude login check', () => {
  it('accepts a claude.ai login', () => {
    expect(
      parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })),
    ).toEqual({
      ok: true,
      detail: 'Claude subscription (max)',
    });
  });

  it('refuses an API-key login', () => {
    const s = parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key' }));
    expect(s.ok).toBe(false);
    expect(s.detail).toContain('api_key');
  });

  it('reports logged out', () => {
    expect(parseAuthStatus(JSON.stringify({ loggedIn: false })).ok).toBe(false);
  });

  it('handles junk output', () => {
    expect(parseAuthStatus('not json').ok).toBe(false);
  });

  it('refuses to start without the CLI', async () => {
    const engine = new ClaudeEngine({ resolveExecutable: async () => null });
    expect((await engine.checkLogin()).ok).toBe(false);
  });

  it('runs auth status through the resolved CLI', async () => {
    const engine = new ClaudeEngine({
      resolveExecutable: async () => 'C:/claude.exe',
      authStatus: async (exe) => {
        expect(exe).toBe('C:/claude.exe');
        return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' });
      },
    });
    expect((await engine.checkLogin()).ok).toBe(true);
  });
});

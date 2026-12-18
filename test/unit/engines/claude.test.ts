import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ClaudeEngine,
  connectorSettings,
  HEADS_UP,
  HeadsUpLog,
  personOnly,
  QUICK_MODEL,
  type QueryFn,
  type QueryLike,
  WORKER_LINEAR_WRITE,
  workerLinearWrite,
} from '../../../src/core/engines/claude/engine';
import { parseAuthStatus } from '../../../src/core/engines/claude/login';
import { ClaudeEventMapper } from '../../../src/core/engines/claude/mapper';
import type { AgentEvent, PermissionRequest } from '../../../src/core/engines/types';
import { statusForTool } from '../../../src/core/engines/types';
import { fakeClaudeQuery } from '../../fakes/fake-claude-query';
import {
  harvestEntry,
  harvestText,
  listedEntries,
  SAMPLE_NOTES,
  updatedEntry,
} from '../../fakes/fake-harvest';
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

  it('marks a call auto mode’s classifier blocked, with its reason, and only those', () => {
    const mapper = new ClaudeEventMapper();
    const denied = (id: string, type: string) =>
      m({
        type: 'system',
        subtype: 'permission_denied',
        ...base,
        tool_name: 'Bash',
        tool_use_id: id,
        decision_reason_type: type,
        decision_reason: 'Force-pushes to main',
        message: 'Permission denied',
      });
    const result = (id: string) =>
      m({
        type: 'user',
        ...base,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: 'Permission denied', is_error: true }],
        },
      });
    expect(mapper.map(denied('t1', 'classifier'))).toEqual([]);
    expect(mapper.map(denied('t2', 'rule'))).toEqual([]);
    expect(mapper.map(result('t1'))[0]).toEqual({
      kind: 'tool_end',
      toolUseId: 't1',
      ok: false,
      summary: 'Permission denied',
      blocked: 'Force-pushes to main',
    });
    expect(mapper.map(result('t2'))[0]).not.toHaveProperty('blocked');
  });

  it('takes the mode Claude moves to after an approved plan as wanted, not as a fallback', () => {
    const mapper = new ClaudeEventMapper();
    mapper.wantMode = 'plan';
    const status = (mode: string) =>
      m({ type: 'system', subtype: 'status', ...base, status: null, permissionMode: mode });
    expect(mapper.map(status('plan'))).toEqual([]);
    mapper.expectModeChange();
    // Saved as the agent's mode.
    expect(mapper.map(status('default'))).toEqual([{ kind: 'mode', mode: 'default' }]);
    expect(mapper.wantMode).toBe('default');
    // Only that once.
    expect(mapper.map(status('acceptEdits'))).toEqual([
      { kind: 'notice', text: expect.stringMatching(/"acceptEdits" mode, not the "default"/) },
    ]);
  });

  it('checks the mode Claude reports in status messages too', () => {
    const mapper = new ClaudeEventMapper();
    mapper.wantMode = 'auto';
    expect(
      mapper.map(m({ type: 'system', subtype: 'status', ...base, status: null, permissionMode: 'auto' })),
    ).toEqual([]);
    expect(
      mapper.map(m({ type: 'system', subtype: 'status', ...base, status: null, permissionMode: 'default' })),
    ).toEqual([{ kind: 'notice', text: expect.stringMatching(/"default" mode, not the "auto"/) }]);
  });

  it('ignores subagent messages', () => {
    const mapper = new ClaudeEventMapper();
    const sub = { ...base, parent_tool_use_id: 'task1' };
    expect(
      mapper.map(m({ type: 'assistant', ...sub, message: { content: [{ type: 'text', text: 'x' }] } })),
    ).toEqual([]);
  });

  it('marks a turn Claude starts by itself as working when it opens with an error', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('idle');
    const out = mapper.map(m({ type: 'assistant', ...base, error: 'rate_limit', message: { content: [] } }));
    expect(out).toEqual<AgentEvent[]>([
      { kind: 'status', status: 'thinking' },
      { kind: 'error', message: 'Hit a usage limit on your Claude plan. Try again later.' },
    ]);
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

  it('ends a turn that hit the usage limit as limited, and only that turn', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('thinking');
    mapper.map(m({ type: 'assistant', ...base, error: 'rate_limit', message: { content: [] } }));
    const out = mapper.map(
      m({ type: 'result', ...base, subtype: 'success', is_error: true, result: 'Limit reached' }),
    );
    expect(out).toContainEqual({ kind: 'turn_end', result: 'limited', text: 'Limit reached' });
    const next = mapper.map(m({ type: 'result', ...base, subtype: 'error_max_turns', is_error: true }));
    expect(next.find((e) => e.kind === 'turn_end')).toMatchObject({ result: 'error' });
  });

  it('tracks background work: the whole list each time, without ambient tasks, on the turn that leaves it running', () => {
    const mapper = new ClaudeEventMapper();
    const tasks = (list: Array<Record<string, unknown>>) =>
      mapper.map(m({ type: 'system', subtype: 'background_tasks_changed', ...base, tasks: list }));
    expect(
      tasks([
        { task_id: 't1', task_type: 'local_agent', description: 'Review the change' },
        { task_id: 'w1', task_type: 'monitor', description: 'Watch files', ambient: true },
      ]),
    ).toEqual([{ kind: 'background', tasks: [{ id: 't1', description: 'Review the change' }] }]);
    mapper.setStatus('thinking');
    const end = mapper.map(
      m({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'Waiting' }),
    );
    expect(end).toContainEqual({
      kind: 'turn_end',
      result: 'success',
      text: 'Waiting',
      background: [{ id: 't1', description: 'Review the change' }],
    });
    expect(
      mapper.map(
        m({
          type: 'system',
          subtype: 'task_notification',
          ...base,
          task_id: 't1',
          status: 'completed',
          summary: 'pong',
          output_file: '',
        }),
      ),
    ).toEqual([{ kind: 'background_done', taskId: 't1', status: 'completed', summary: 'pong' }]);
    expect(tasks([])).toEqual([{ kind: 'background', tasks: [] }]);
    mapper.setStatus('thinking');
    const later = mapper.map(
      m({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'Done' }),
    );
    expect(later.find((e) => e.kind === 'turn_end')).not.toHaveProperty('background');
  });

  it('tells what each background shell command runs, whichever of its task and its start comes first', () => {
    const mapper = new ClaudeEventMapper();
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      mapper.map(
        m({ type: 'assistant', ...base, message: { content: [{ type: 'tool_use', id, name, input }] } }),
      );
    const started = (taskId: string, toolUseId: string) =>
      mapper.map(
        m({
          type: 'system',
          subtype: 'task_started',
          ...base,
          task_id: taskId,
          tool_use_id: toolUseId,
          description: '',
        }),
      );
    const tasks = (ids: string[]) =>
      mapper.map(
        m({
          type: 'system',
          subtype: 'background_tasks_changed',
          ...base,
          tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: id })),
        }),
      );
    call('c1', 'Bash', { command: 'npm run dev', run_in_background: true });
    call('c2', 'PowerShell', { command: 'npm run build', run_in_background: true });
    // Listed first, as usual: its start fills in the command.
    tasks(['t1']);
    expect(started('t1', 'c1')).toEqual([
      { kind: 'background', tasks: [{ id: 't1', description: 't1', command: 'npm run dev' }] },
    ]);
    // Started first: listed with it.
    expect(started('t2', 'c2')).toEqual([]);
    expect(tasks(['t1', 't2'])).toEqual([
      {
        kind: 'background',
        tasks: [
          { id: 't1', description: 't1', command: 'npm run dev' },
          { id: 't2', description: 't2', command: 'npm run build' },
        ],
      },
    ]);
    // A subagent's start: no command, no event.
    expect(started('t4', 'unknown')).toEqual([]);
    // Gone from the list: forgotten, so it isn't listed with it again.
    tasks(['t2']);
    expect(tasks(['t1', 't2'])).toEqual([
      {
        kind: 'background',
        tasks: [
          { id: 't1', description: 't1' },
          { id: 't2', description: 't2', command: 'npm run build' },
        ],
      },
    ]);
  });

  // As recorded from Claude Code (ME-186).
  describe('commands the turn waits on', () => {
    const call = (id: string, name: string, input: Record<string, unknown>, parent: string | null = null) =>
      m({
        type: 'assistant',
        ...base,
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_use', id, name, input }] },
      });
    const result = (id: string, parent: string | null = null) =>
      m({
        type: 'user',
        ...base,
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
      });
    const started = (taskId: string, toolUseId: string) =>
      m({
        type: 'system',
        subtype: 'task_started',
        ...base,
        task_id: taskId,
        tool_use_id: toolUseId,
        description: '',
      });
    const tasks = (...ids: string[]) =>
      m({
        type: 'system',
        subtype: 'background_tasks_changed',
        ...base,
        tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: id })),
      });
    const held = (mapper: ClaudeEventMapper) => mapper.holding.map((t) => t.id);

    it('says so when commands are all it waits on, its own or a subagent’s', () => {
      const mapper = new ClaudeEventMapper();
      expect(mapper.map(call('c1', 'Bash', { command: 'npm run dev' }))).toContainEqual({
        kind: 'holding',
        commands: [{ id: 'c1', description: 'npm run dev', command: 'npm run dev' }],
      });
      mapper.map(call('r1', 'Read', { file_path: 'a' }));
      expect(held(mapper)).toEqual([]);
      mapper.map(result('r1'));
      expect(held(mapper)).toEqual(['c1']);
      expect(mapper.map(result('c1'))).toContainEqual({ kind: 'holding', commands: [] });

      mapper.map(call('a1', 'Agent', { prompt: 'Review' }));
      expect(held(mapper)).toEqual([]); // The subagent is thinking.
      expect(mapper.map(call('s1', 'PowerShell', { command: 'npm start' }, 'a1'))).toEqual([
        { kind: 'holding', commands: [{ id: 's1', description: 'npm start', command: 'npm start' }] },
      ]);
      mapper.map(result('s1', 'a1'));
      expect(held(mapper)).toEqual([]);
    });

    it('says what a background subagent waits on with the subagent, not as the turn’s', () => {
      const mapper = new ClaudeEventMapper();
      const agent = { id: 't1', description: 't1' };
      const listed = (...waitsOn: Array<{ id: string; command: string }>) => ({
        kind: 'background',
        tasks: [
          waitsOn.length
            ? { ...agent, waitsOn: waitsOn.map((c) => ({ ...c, description: c.command })) }
            : agent,
        ],
      });
      mapper.map(call('a1', 'Agent', { prompt: 'Review', run_in_background: true }));
      expect(mapper.map(tasks('t1'))).toEqual([listed()]);
      expect(mapper.map(started('t1', 'a1'))).toEqual([]);
      mapper.map(result('a1'));
      const server = { id: 's1', command: 'npm start' };
      expect(mapper.map(call('s1', 'Bash', { command: 'npm start' }, 'a1'))).toEqual([listed(server)]);
      expect(held(mapper)).toEqual([]);
      // The turn's own command is the turn's alone.
      mapper.map(call('c1', 'Bash', { command: 'npm test' }));
      expect(held(mapper)).toEqual(['c1']);
      // Doing something else beside it, it's working.
      expect(mapper.map(call('s2', 'Read', { file_path: 'a' }, 'a1'))).toEqual([listed()]);
      expect(mapper.map(result('s2', 'a1'))).toEqual([listed(server)]);
      // The turn ending cuts off its own calls only.
      const end = mapper.map(
        m({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'Started' }),
      );
      expect(end).toContainEqual({
        kind: 'turn_end',
        result: 'success',
        text: 'Started',
        background: listed(server).tasks,
      });
      // Run long, its command goes to the background, beside it.
      mapper.map(started('t2', 's1'));
      expect(mapper.map(tasks('t1', 't2'))).toEqual([
        {
          kind: 'background',
          tasks: [agent, { id: 't2', description: 't2', command: 'npm start', heldAs: 's1' }],
        },
      ]);
    });

    it('follows a subagent moved to the background with the command it waits on', () => {
      const mapper = new ClaudeEventMapper();
      mapper.map(call('a1', 'Agent', { prompt: 'Review' }));
      mapper.map(started('t1', 'a1'));
      mapper.map(call('s1', 'Bash', { command: 'npm start' }, 'a1'));
      expect(held(mapper)).toEqual(['s1']);
      const s1 = { id: 's1', description: 'npm start', command: 'npm start' };
      expect(mapper.map(tasks('t1'))).toEqual([
        { kind: 'background', tasks: [{ id: 't1', description: 't1', waitsOn: [s1] }] },
        { kind: 'holding', commands: [] },
      ]);
      // Stopped, its calls get no results; started again (under the same call), it's working.
      mapper.map(tasks());
      mapper.map(tasks('t1'));
      mapper.map(started('t1', 'a1'));
      expect(mapper.background).toEqual([{ id: 't1', description: 't1' }]);
    });

    it('is over with the turn, after the turn is said to be idle', () => {
      const mapper = new ClaudeEventMapper();
      mapper.map(call('c1', 'Bash', { command: 'npm run dev' }));
      const end = mapper.map(
        m({ type: 'result', ...base, subtype: 'error_during_execution', is_error: true }),
      );
      expect(end.slice(-2)).toEqual([
        { kind: 'status', status: 'idle' },
        { kind: 'holding', commands: [] },
      ]);
    });

    it('follows a command moved to the background, as one that runs long is', () => {
      const mapper = new ClaudeEventMapper();
      mapper.map(call('c1', 'Bash', { command: 'npm run dev' }));
      expect(mapper.map(started('t1', 'c1'))).toEqual([]);
      mapper.map(tasks('t0')); // Other work coming and going doesn't lose it.
      mapper.map(tasks());
      expect(mapper.map(tasks('t1'))).toEqual([
        {
          kind: 'background',
          tasks: [{ id: 't1', description: 't1', command: 'npm run dev', heldAs: 'c1' }],
        },
        { kind: 'holding', commands: [] },
      ]);
      mapper.map(result('c1'));
      mapper.map(tasks('t1', 't2'));
      expect(mapper.background[0]).toMatchObject({ id: 't1', command: 'npm run dev' });
    });

    it('tells what a subagent’s background command runs', () => {
      const mapper = new ClaudeEventMapper();
      mapper.map(call('a1', 'Agent', { prompt: 'Review' }));
      mapper.map(call('s1', 'Bash', { command: 'npm run dev', run_in_background: true }, 'a1'));
      expect(held(mapper)).toEqual([]);
      mapper.map(tasks('t1'));
      expect(mapper.map(started('t1', 's1'))).toEqual([
        { kind: 'background', tasks: [{ id: 't1', description: 't1', command: 'npm run dev' }] },
      ]);
    });
  });

  it('keeps the background list after an interrupt, which doesn’t stop that work', () => {
    const mapper = new ClaudeEventMapper();
    mapper.map(
      m({
        type: 'system',
        subtype: 'background_tasks_changed',
        ...base,
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'Tests' }],
      }),
    );
    mapper.setStatus('thinking');
    mapper.markInterrupting();
    const out = mapper.map(m({ type: 'result', ...base, subtype: 'error_during_execution', is_error: true }));
    expect(out).toContainEqual({ kind: 'turn_end', result: 'interrupted' });
    expect(mapper.background).toEqual([{ id: 't1', description: 'Tests' }]);
  });

  it('reports a background task ending even when the list dropped it first', () => {
    const mapper = new ClaudeEventMapper();
    const tasks = (list: Array<Record<string, unknown>>) =>
      mapper.map(m({ type: 'system', subtype: 'background_tasks_changed', ...base, tasks: list }));
    const ended = (taskId: string) =>
      mapper.map(
        m({
          type: 'system',
          subtype: 'task_notification',
          ...base,
          task_id: taskId,
          status: 'completed',
          summary: 'Reviewed',
          output_file: '',
        }),
      );
    tasks([{ task_id: 't1', task_type: 'local_agent', description: 'Review the change' }]);
    tasks([]);
    expect(ended('t1')).toEqual([
      { kind: 'background_done', taskId: 't1', status: 'completed', summary: 'Reviewed' },
    ]);
    // Once only.
    expect(ended('t1')).toEqual([]);
  });

  it('counts only background tasks ending, not foreground ones', () => {
    const mapper = new ClaudeEventMapper();
    const ended = mapper.map(
      m({
        type: 'system',
        subtype: 'task_notification',
        ...base,
        task_id: 'fg1',
        status: 'stopped',
        summary: 'node',
        output_file: '',
      }),
    );
    expect(ended).toEqual([]);
  });

  describe('tokens per turn', () => {
    const totals = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      inputTokens: input,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: output,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
    });
    const result = (modelUsage: Record<string, unknown>, usage?: Record<string, number>) =>
      m({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'done', modelUsage, usage });
    const tokensOf = (events: AgentEvent[]) => events.find((e) => e.kind === 'tokens');

    it('counts each turn’s share of the running totals, subagents’ models included, and its compactions', () => {
      const mapper = new ClaudeEventMapper();
      expect(tokensOf(mapper.map(result({ 'claude-opus-5-5': totals(10, 1000, 500, 50) })))).toEqual({
        kind: 'tokens',
        models: [{ model: 'claude-opus-5-5', input: 10, cacheRead: 1000, cacheWrite: 500, output: 50 }],
        compactions: 0,
      });
      mapper.map(
        m({
          type: 'system',
          subtype: 'compact_boundary',
          ...base,
          compact_metadata: { trigger: 'auto', pre_tokens: 200_000 },
        }),
      );
      const second = mapper.map(
        result({ 'claude-opus-5-5': totals(15, 3000, 600, 80), 'claude-haiku-5-5': totals(4, 0, 100, 9) }),
      );
      expect(tokensOf(second)).toEqual({
        kind: 'tokens',
        models: [
          { model: 'claude-opus-5-5', input: 5, cacheRead: 2000, cacheWrite: 100, output: 30 },
          { model: 'claude-haiku-5-5', input: 4, cacheRead: 0, cacheWrite: 100, output: 9 },
        ],
        compactions: 1,
      });
      // The tokens come before the turn ends, so they're kept with it.
      expect(second.findIndex((e) => e.kind === 'tokens')).toBeLessThan(
        second.findIndex((e) => e.kind === 'turn_end'),
      );
      // A model that did nothing this turn, and a turn without compactions, add nothing.
      expect(
        tokensOf(
          mapper.map(
            result({
              'claude-opus-5-5': totals(16, 3500, 600, 90),
              'claude-haiku-5-5': totals(4, 0, 100, 9),
            }),
          ),
        ),
      ).toEqual({
        kind: 'tokens',
        models: [{ model: 'claude-opus-5-5', input: 1, cacheRead: 500, cacheWrite: 0, output: 10 }],
        compactions: 0,
      });
    });

    it('goes by the last real totals after a zeroed result, and from zero after a reset', () => {
      const mapper = new ClaudeEventMapper();
      mapper.map(result({ opus: totals(10, 100, 10, 10) }));
      expect(tokensOf(mapper.map(result({ opus: totals(0, 0, 0, 0) })))).toBeUndefined();
      expect(tokensOf(mapper.map(result({ opus: totals(12, 150, 10, 15) })))).toMatchObject({
        models: [{ model: 'opus', input: 2, cacheRead: 50, cacheWrite: 0, output: 5 }],
      });
      // Lower than before: the running total started again.
      expect(tokensOf(mapper.map(result({ opus: totals(3, 40, 0, 2) })))).toMatchObject({
        models: [{ model: 'opus', input: 3, cacheRead: 40, cacheWrite: 0, output: 2 }],
      });
    });

    it('counts only the main loop on the first turn after a resume, whose totals carry earlier turns', () => {
      const mapper = new ClaudeEventMapper();
      mapper.resumed = true;
      mapper.map(
        m({ type: 'system', subtype: 'init', ...base, apiKeySource: 'oauth', model: 'claude-opus-5-5' }),
      );
      const first = result(
        { 'claude-opus-5-5': totals(900, 90_000, 9000, 900) },
        {
          input_tokens: 3,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 40,
          output_tokens: 20,
        },
      );
      expect(tokensOf(mapper.map(first))).toEqual({
        kind: 'tokens',
        models: [{ model: 'claude-opus-5-5', input: 3, cacheRead: 2000, cacheWrite: 40, output: 20 }],
        compactions: 0,
      });
      // From then on, the change in the running totals.
      expect(
        tokensOf(mapper.map(result({ 'claude-opus-5-5': totals(905, 93_000, 9100, 950) }))),
      ).toMatchObject({
        models: [{ model: 'claude-opus-5-5', input: 5, cacheRead: 3000, cacheWrite: 100, output: 50 }],
      });
    });
  });

  it('lets a compaction pass without ending the turn or adding to the chat', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('thinking');
    const events = [
      m({ type: 'system', subtype: 'status', ...base, status: 'compacting' }),
      m({
        type: 'system',
        subtype: 'compact_boundary',
        ...base,
        compact_metadata: { trigger: 'auto', pre_tokens: 201_000 },
      }),
      m({ type: 'system', subtype: 'status', ...base, status: null }),
      // The summary Claude Code puts in place of the conversation.
      m({
        type: 'user',
        ...base,
        isSynthetic: true,
        message: { role: 'user', content: 'This session is being continued…' },
      }),
    ].flatMap((msg) => mapper.map(msg));
    expect(events).toEqual([]);
    expect(mapper.status).toBe('thinking');
  });

  it('marks a turn Claude starts by itself as working from its first event, before any text', () => {
    const mapper = new ClaudeEventMapper();
    mapper.setStatus('idle');
    expect(mapper.map(m({ type: 'stream_event', ...base, event: { type: 'message_start' } }))).toEqual([
      { kind: 'status', status: 'thinking' },
    ]);
    expect(mapper.map(m({ type: 'stream_event', ...base, event: { type: 'message_start' } }))).toEqual([]);
  });

  it('goes by why Claude says a turn ended, so a stop that came too late marks nothing', () => {
    const mapper = new ClaudeEventMapper();
    const result = (terminal_reason: string, ok: boolean) =>
      mapper.map(
        m({
          type: 'result',
          ...base,
          ...(ok
            ? { subtype: 'success', is_error: false, result: 'done' }
            : { subtype: 'error_during_execution', is_error: true }),
          terminal_reason,
        }),
      );
    // Stopped by the app.
    mapper.markInterrupting();
    expect(result('aborted_streaming', false)).toContainEqual({ kind: 'turn_end', result: 'interrupted' });
    // The stop arrived after the turn had already finished: it finished.
    mapper.markInterrupting();
    expect(result('completed', true)).toContainEqual({ kind: 'turn_end', result: 'success', text: 'done' });
    // ...and the next turn isn't taken for stopped either.
    expect(result('completed', true)).toContainEqual({ kind: 'turn_end', result: 'success', text: 'done' });
    // Stopped while running tools.
    expect(result('aborted_tools', false)).toContainEqual({ kind: 'turn_end', result: 'interrupted' });
  });

  it('reports how much of each usage limit is left (as Claude sends it with each reply)', () => {
    const mapper = new ClaudeEventMapper();
    const rate = (info: unknown) =>
      mapper.map(m({ type: 'rate_limit_event', ...base, rate_limit_info: info }));
    expect(
      rate({
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.03, resetsAt: 1_800_000_000, status: 'allowed' },
          seven_day: { utilization: 0.04, resetsAt: 1_800_500_000, status: 'allowed' },
          seven_day_opus: { utilization: 0.5 },
        },
      }),
    ).toEqual([
      {
        kind: 'usage',
        usage: {
          limits: [
            { window: '5-hour', leftPercent: 97, resetsAt: 1_800_000_000_000 },
            { window: 'weekly', leftPercent: 96, resetsAt: 1_800_500_000_000 },
          ],
        },
      },
    ]);
    // Without the windows (an older CLI), nothing is guessed.
    expect(rate({ status: 'allowed', rateLimitType: 'five_hour' })).toEqual([]);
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
  it('starts in auto mode, with API keys stripped, and the person’s settings', async () => {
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
      expect(opts.permissionMode).toBe('auto');
      expect(opts.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(opts.env?.PATH ?? opts.env?.Path).toBeTruthy();
      expect(opts.settingSources).toEqual(['user', 'project', 'local']);
      expect(opts.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'You are Pip.' });
      expect(opts.includePartialMessages).toBe(true);
      expect(opts.model).toBe('haiku');
      expect(opts.cwd).toBe(process.cwd());
      expect(opts.abortController).toBeInstanceOf(AbortController);
      expect(opts.resume).toBeUndefined();
      // Compacts well before a 1M-token window fills.
      expect((opts.settings as { autoCompactWindow: number }).autoCompactWindow).toBe(200_000);
      // Only listed Linear tools run on their own; anything else (or added later) asks.
      const settings = opts.settings as {
        permissions: { allow: string[] };
        deniedMcpServers?: { serverName: string }[];
      };
      const allow = settings.permissions.allow;
      expect(allow).toContain('mcp__claude_ai_Linear__get_issue');
      for (const asks of [
        'mcp__claude_ai_Linear',
        'mcp__claude_ai_Linear__save_comment',
        'mcp__claude_ai_Linear__merge_diff',
      ]) {
        expect(allow).not.toContain(asks);
      }
      // Only the majordomo has Harvest: an agent doesn't load it.
      expect(allow.filter((t) => t.includes('Harvest'))).toEqual([]);
      expect(settings.deniedMcpServers).toEqual([{ serverName: 'claude.ai Harvest' }]);
      await session.stop();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('leaves to the person prompts from their own ask rules, ones only they can answer, and Linear and Harvest', () => {
    expect(personOnly('Bash', {})).toBeUndefined();
    expect(personOnly('Bash', { decisionReasonType: 'classifier' })).toBeUndefined();
    expect(personOnly('Bash', { decisionReasonType: 'rule' })).toMatch(/your own ask rules/);
    expect(personOnly('Bash', { askRuleSource: 'userSettings' })).toMatch(/your own ask rules/);
    expect(personOnly('Bash', { matchedAskRule: { source: 'userSettings', toolName: 'Bash' } })).toMatch(
      /your own ask rules/,
    );
    expect(personOnly('AskUserQuestion', { requiresUserInteraction: true })).toMatch(/your own answer/);
    expect(personOnly('mcp__claude_ai_Linear__save_comment', {})).toMatch(/Linear and Harvest/);
    expect(personOnly('mcp__estate__list_rooms', {})).toBeUndefined();
  });

  it('gives only the majordomo Harvest, where it reads, logs time and updates entries without asking', () => {
    const majordomo = connectorSettings(true);
    expect(majordomo.deniedMcpServers).toBeUndefined();
    expect(majordomo.permissions?.allow).toEqual(
      expect.arrayContaining([
        'mcp__claude_ai_Harvest__log_time',
        'mcp__claude_ai_Harvest__update_time_entry',
        'mcp__claude_ai_Harvest__list_projects',
        'mcp__claude_ai_Linear__get_issue',
      ]),
    );
    // Harvest can't undo a delete: it asks the person.
    for (const asks of [
      'mcp__claude_ai_Harvest',
      'mcp__claude_ai_Harvest__delete_time_entry',
      'mcp__claude_ai_Harvest__start_timer',
    ]) {
      expect(majordomo.permissions?.allow).not.toContain(asks);
    }
    const agent = connectorSettings(false);
    expect(agent.deniedMcpServers).toEqual([{ serverName: 'claude.ai Harvest' }]);
    expect(agent.permissions?.allow?.filter((t) => t.includes('Harvest'))).toEqual([]);
  });

  it('tells of each of the majordomo’s Linear writes the person hears of, by a hook that sees its subagents’ too', async () => {
    const query = fakeClaudeQuery();
    const worker = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      harvest: true,
      // As the majordomo has them: the hook goes alongside, not in their place.
      shellGuard: () => null,
      onStop: () => undefined,
      onPermission: async () => ({ behavior: 'allow' }),
    });
    expect(query.calls[0]!.hooks!.PreToolUse).toHaveLength(1);
    expect(query.calls[0]!.hooks!.Stop).toHaveLength(1);
    const workerSession = await new ClaudeEngine({ query: worker }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    // An agent's writes are refused: nothing to tell of.
    expect(worker.calls[0]!.hooks?.PostToolUse).toBeUndefined();
    await workerSession.stop();
    const matcher = query.calls[0]!.hooks!.PostToolUse![0]!;
    // Every Harvest call: its results give an entry's hours before an update.
    expect(matcher.matcher!.split('|')).toEqual([
      ...HEADS_UP.filter((t) => t.includes('Linear')),
      'mcp__claude_ai_Harvest__.*',
    ]);
    const after = (tool_name: string, tool_input: unknown, agent_id?: string) =>
      matcher.hooks[0]!(
        { hook_event_name: 'PostToolUse', tool_name, tool_input, tool_response: [], agent_id } as never,
        't1',
        { signal: new AbortController().signal },
      );
    const save = 'mcp__claude_ai_Linear__save_comment';
    // The session's own, then a subagent's (any depth, foreground or background: the hook fires for each).
    expect(await after(save, { issueId: 'QQ-1', body: 'Hi.' })).toEqual({});
    expect(await after(save, { issueId: 'QQ-1', body: 'Deep.' }, 'agent-2')).toEqual({});
    // Not one of those: nothing.
    expect(await after('mcp__claude_ai_Linear__save_issue', { id: 'QQ-1' })).toEqual({});
    await session.stop();
    const events: AgentEvent[] = [];
    for await (const e of session.events) events.push(e);
    expect(events.filter((e) => e.kind === 'heads_up')).toEqual([
      { kind: 'heads_up', tool: save, input: { issueId: 'QQ-1', body: 'Hi.' } },
      { kind: 'heads_up', tool: save, input: { issueId: 'QQ-1', body: 'Deep.' } },
    ]);
  });

  it('tells of each Harvest entry update, with its hours before from the session’s last Harvest read of it', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      harvest: true,
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const matcher = query.calls[0]!.hooks!.PostToolUse![0]!;
    // As Claude Code reads it: a regex that has every Harvest tool and the Linear heads-up ones.
    const matches = new RegExp(`^(?:${matcher.matcher})$`);
    for (const t of [...HEADS_UP, 'mcp__claude_ai_Harvest__list_time_entries'])
      expect(matches.test(t)).toBe(true);
    expect(matches.test('mcp__claude_ai_Linear__save_issue')).toBe(false);
    const H = 'mcp__claude_ai_Harvest__';
    const after = (tool: string, tool_input: unknown, tool_response: unknown, agent_id?: string) =>
      matcher.hooks[0]!(
        {
          hook_event_name: 'PostToolUse',
          tool_name: `${H}${tool}`,
          tool_input,
          tool_response,
          agent_id,
        } as never,
        't1',
        { signal: new AbortController().signal },
      );
    // A read, by a subagent: no heads-up, but its entries are noted.
    await after(
      'list_time_entries',
      { from: '2026-01-01' },
      listedEntries([harvestEntry(101, 1.5, '2026-01-09'), harvestEntry(102, 2, '2026-01-10')]),
      'agent-2',
    );
    await after('update_time_entry', { id: 101, hours: 2 }, updatedEntry(harvestEntry(101, 2, '2026-01-09')));
    // Its own result is now what the entry was: a second update goes from there.
    await after(
      'update_time_entry',
      { id: 101, spent_at: '2026-01-12' },
      updatedEntry(harvestEntry(101, 2, '2026-01-12')),
      'agent-2',
    );
    // A result that can't be made out: what the call set (hours as a string too) goes on from before.
    await after('update_time_entry', { id: '102', hours: '2.5', spent_at: '2026-01-10' }, 'Updated.');
    await after('update_time_entry', { id: 102, hours: 3 }, 'Updated.');
    // That one's date is now unknown: it's forgotten, not taken as unchanged.
    await after('update_time_entry', { id: 102, hours: 4 }, 'Updated.');
    // Never read in this session: no hours before.
    await after('update_time_entry', { id: 103, hours: 1 }, updatedEntry(harvestEntry(103, 1, '2026-01-11')));
    // Hours set by a start and end time: the result gives them, and the times are named.
    await after(
      'update_time_entry',
      { id: 101, started_time: '9:00am', ended_time: '10:30am' },
      updatedEntry({
        ...harvestEntry(101, 1.5, '2026-01-12'),
        started_time: '9:00am',
        ended_time: '10:30am',
      }),
    );
    // Not one of HEADS_UP: no heads-up (a delete asks the person instead).
    await after('delete_time_entry', { id: 101 }, harvestText({}));
    await after('log_time', { hours: 1 }, updatedEntry(harvestEntry(104, 1, '2026-01-11')));
    await session.stop();
    const events: AgentEvent[] = [];
    for await (const e of session.events) events.push(e);
    const at = (id: string, hours: number, date: string) => ({ id, hours, date, notes: SAMPLE_NOTES });
    expect(
      events.flatMap((e) =>
        e.kind === 'heads_up' ? [{ tool: e.tool.slice(H.length), entry: e.entry }] : [],
      ),
    ).toEqual([
      {
        tool: 'update_time_entry',
        entry: {
          id: '101',
          before: at('101', 1.5, '2026-01-09'),
          after: at('101', 2, '2026-01-09'),
          others: [],
        },
      },
      {
        tool: 'update_time_entry',
        entry: {
          id: '101',
          before: at('101', 2, '2026-01-09'),
          after: at('101', 2, '2026-01-12'),
          others: [],
        },
      },
      {
        tool: 'update_time_entry',
        entry: {
          id: '102',
          before: at('102', 2, '2026-01-10'),
          after: { hours: 2.5, date: '2026-01-10' },
          others: [],
        },
      },
      {
        tool: 'update_time_entry',
        entry: { id: '102', before: at('102', 2.5, '2026-01-10'), after: { hours: 3 }, others: [] },
      },
      { tool: 'update_time_entry', entry: { id: '102', after: { hours: 4 }, others: [] } },
      { tool: 'update_time_entry', entry: { id: '103', after: at('103', 1, '2026-01-11'), others: [] } },
      {
        tool: 'update_time_entry',
        entry: {
          id: '101',
          before: at('101', 2, '2026-01-12'),
          after: at('101', 1.5, '2026-01-12'),
          others: ['started_time', 'ended_time'],
        },
      },
    ]);
  });

  it('reads Harvest entries from a result of any shape, and none from text that isn’t JSON', () => {
    const log = new HeadsUpLog();
    const H = 'mcp__claude_ai_Harvest__';
    // Plain JSON, not in content blocks, and the entry id only in the result.
    log.after(`${H}list_time_entries`, {}, { time_entries: [harvestEntry(7, 0.25, '2026-02-02')] });
    expect(
      log.after(`${H}update_time_entry`, { hours: 0.5 }, { time_entry: harvestEntry(7, 0.5, '2026-02-02') }),
    ).toMatchObject({
      entry: {
        id: '7',
        before: { id: '7', hours: 0.25, date: '2026-02-02' },
        after: { id: '7', hours: 0.5, date: '2026-02-02' },
        others: [],
      },
    });
    // Prose, and fields it doesn't know: nothing read, and they're named, not taken as unchanged.
    expect(
      log.after(`${H}update_time_entry`, { id: 8, duration: 1, project_id: 3 }, [
        { type: 'text', text: 'Updated.' },
      ]),
    ).toMatchObject({ entry: { id: '8', after: {}, others: ['duration', 'project_id'] } });
    // A Linear result is never read for entries.
    expect(
      log.after('mcp__claude_ai_Linear__list_issues', {}, { time_entry: harvestEntry(9, 1, '2026-02-02') }),
    ).toBeUndefined();
    expect(log.after(`${H}update_time_entry`, { id: 9 }, [])).toMatchObject({
      entry: { id: '9', after: {}, others: [] },
    });
  });

  it('lets agents read Linear but refuses them every write, without a prompt; the majordomo keeps save_issue', async () => {
    const agent = connectorSettings(false);
    expect(agent.permissions?.allow).toEqual(
      expect.arrayContaining(['mcp__claude_ai_Linear__get_issue', 'mcp__claude_ai_Linear__list_comments']),
    );
    expect(agent.permissions?.allow).not.toContain('mcp__claude_ai_Linear__save_issue');
    expect(agent.permissions?.deny).toEqual(
      expect.arrayContaining([
        'mcp__claude_ai_Linear__save_issue',
        'mcp__claude_ai_Linear__save_comment',
        'mcp__claude_ai_Linear__delete_attachment',
      ]),
    );
    // A deny rule wins over an allow: none may name a read.
    expect(agent.permissions?.deny?.filter((t) => agent.permissions?.allow?.includes(t))).toEqual([]);
    const majordomo = connectorSettings(true);
    expect(majordomo.permissions?.allow).toContain('mcp__claude_ai_Linear__save_issue');
    expect(majordomo.permissions?.deny).toBeUndefined();

    // A write the connector adds later is refused too, for agents only.
    expect(workerLinearWrite('mcp__claude_ai_Linear__save_sample_widget', false)).toBe(true);
    expect(workerLinearWrite('mcp__claude_ai_Linear__save_sample_widget', true)).toBe(false);
    expect(workerLinearWrite('mcp__claude_ai_Linear__get_issue', false)).toBe(false);
    expect(workerLinearWrite('Bash', false)).toBe(false);

    const asked: PermissionRequest[] = [];
    const ctx = { signal: new AbortController().signal, toolUseID: 't' } as never;
    for (const harvest of [false, true]) {
      const query = fakeClaudeQuery();
      await new ClaudeEngine({ query }).start({
        agentId: harvest ? 'lead' : 'a1',
        cwd: process.cwd(),
        harvest,
        onPermission: async (req) => {
          asked.push(req);
          return { behavior: 'deny', message: 'No' };
        },
      });
      const result = await query.calls[0]!.canUseTool!('mcp__claude_ai_Linear__delete_comment', {}, ctx);
      if (!harvest) expect(result).toEqual({ behavior: 'deny', message: WORKER_LINEAR_WRITE });
    }
    // Only the majordomo's went on to a prompt.
    expect(asked.map((r) => r.agentId)).toEqual(['lead']);
  });

  it('lets the majordomo comment and attach in Linear without asking, each named, while deletes and the rest still ask', () => {
    const L = 'mcp__claude_ai_Linear__';
    const allow = connectorSettings(true).permissions?.allow ?? [];
    for (const t of [
      'save_issue',
      'save_comment',
      'create_attachment',
      'create_attachment_from_upload',
      'prepare_attachment_upload',
      'prepare_file_upload',
    ])
      expect(allow).toContain(`${L}${t}`);
    for (const t of [
      'delete_comment',
      'delete_attachment',
      'delete_status_update',
      'unshare_issue',
      'unshare_document',
      'share_issue',
      'retire_issue_label',
      'merge_diff',
      'save_project',
      'save_document',
    ])
      expect(allow).not.toContain(`${L}${t}`);
    // Each by its full name: no server-wide rule or wildcard that could let a delete through.
    expect(
      allow.filter(
        (t) => t.startsWith('mcp__claude_ai_Linear') && !/^mcp__claude_ai_Linear__[a-z_]+$/.test(t),
      ),
    ).toEqual([]);
    expect(HEADS_UP).toEqual([
      `${L}save_comment`,
      `${L}create_attachment`,
      `${L}create_attachment_from_upload`,
      'mcp__claude_ai_Harvest__update_time_entry',
    ]);
    // Agents are still refused every Linear one, and have no Harvest.
    const agent = connectorSettings(false);
    for (const t of HEADS_UP.filter((t) => t.startsWith(L))) {
      expect(agent.permissions?.deny).toContain(t);
      expect(agent.permissions?.allow).not.toContain(t);
      expect(workerLinearWrite(t, false)).toBe(true);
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
    expect(opts.permissionMode).toBe('auto');
    await session.stop();
  });

  it('puts what an app tool call noted on its tool_end, by its tool_use id', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      appTools: [
        {
          name: 'delegate',
          description: 'Hands out a task.',
          input: {},
          run: async (_args, call) => {
            call.about({ agentIds: ['a1', 'a1'], roomIds: ['r1'] });
            call.about({ agentIds: ['a2'], roomIds: [] });
            return 'ok';
          },
        },
      ],
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const e of session.events) events.push(e);
    })();
    const server = query.calls[0]!.mcpServers?.estate as { instance: McpServer };
    const [client, served] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(served);
    const mcp = new Client({ name: 'test', version: '1' });
    await mcp.connect(client);
    await mcp.callTool({ name: 'delegate', arguments: {}, _meta: { 'claudecode/toolUseId': 't1' } });
    const result = (id: string) => ({
      type: 'user',
      ...base,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    });
    const q = query.queries[0]!;
    q.push(result('t1'));
    q.push(result('t2'));
    // Taken once: the same id again carries nothing.
    q.push(result('t1'));
    await new Promise((r) => setTimeout(r, 10));
    expect(events.filter((e) => e.kind === 'tool_end')).toEqual([
      {
        kind: 'tool_end',
        toolUseId: 't1',
        ok: true,
        summary: 'ok',
        about: { agentIds: ['a1', 'a2'], roomIds: ['r1'] },
      },
      { kind: 'tool_end', toolUseId: 't2', ok: true, summary: 'ok' },
      { kind: 'tool_end', toolUseId: 't1', ok: true, summary: 'ok' },
    ]);
    await mcp.close();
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

  it('gives the session the attached repos’ worktrees as extra folders and reads their CLAUDE.md; none: neither', async () => {
    const query = fakeClaudeQuery();
    const allow = async () => ({ behavior: 'allow' as const });
    await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      addDirs: ['C:\\wt\\api'],
      onPermission: allow,
    });
    await new ClaudeEngine({ query }).start({ agentId: 'a2', cwd: process.cwd(), onPermission: allow });
    expect(query.calls[0]?.additionalDirectories).toEqual(['C:\\wt\\api']);
    expect(query.calls[0]?.env?.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('1');
    expect(query.calls[1]?.additionalDirectories).toBeUndefined();
    expect(query.calls[1]?.env?.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBeUndefined();
  });

  it('lets a session that tells the person by a tool end a turn after it with no text, unnudged; others keep the nudges', async () => {
    // As if the app itself ran without them, whatever the shell running the tests has.
    vi.stubEnv('CLAUDE_CODE_TERMINAL_MCP_TOOLS', undefined);
    vi.stubEnv('CLAUDE_CODE_SILENT_TURN_REMINDER', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const query = fakeClaudeQuery();
    const allow = async () => ({ behavior: 'allow' as const });
    const tool = (name: string, tellsPerson?: boolean) => ({
      name,
      description: name,
      input: {},
      run: async () => 'ok',
      ...(tellsPerson ? { tellsPerson } : {}),
    });
    await new ClaudeEngine({ query }).start({
      agentId: 'lead',
      cwd: process.cwd(),
      appTools: [tool('list_rooms'), tool('tell_papa', true), tool('tell_room', true)],
      onPermission: allow,
    });
    await new ClaudeEngine({ query }).start({
      agentId: 'a2',
      cwd: process.cwd(),
      appTools: [tool('dev_server')],
      onPermission: allow,
    });
    expect(query.calls[0]?.env).toMatchObject({
      CLAUDE_CODE_TERMINAL_MCP_TOOLS: 'mcp__estate__tell_papa,mcp__estate__tell_room',
      CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
    });
    expect(query.calls[1]?.env?.CLAUDE_CODE_TERMINAL_MCP_TOOLS).toBeUndefined();
    expect(query.calls[1]?.env?.CLAUDE_CODE_SILENT_TURN_REMINDER).toBeUndefined();
  });

  it('starts on the model and effort given, and switches them mid-session (unset: the defaults)', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      model: 'sonnet',
      effort: 'high',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    expect(query.calls[0]).toMatchObject({ model: 'sonnet', effort: 'high' });
    await session.configure?.({ model: 'opus', effort: 'max' });
    await session.configure?.({});
    expect(query.queries[0]!.configured).toEqual([
      { model: 'opus' },
      { effortLevel: 'max' },
      { model: undefined },
      { effortLevel: null },
    ]);
    await session.stop();
  });

  it('stops background work task by task, since an interrupt between turns leaves it running', async () => {
    const query = fakeClaudeQuery();
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const e of session.events) events.push(e);
    })();
    const q = query.queries[0]!;
    q.push({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'sleep 120' }],
    });
    await new Promise((r) => setTimeout(r, 10));
    await session.stopBackground?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(q.stoppedTasks).toEqual(['b1']);
    expect(events).toContainEqual({ kind: 'background', tasks: [] });
    expect(events).toContainEqual({
      kind: 'background_done',
      taskId: 'b1',
      status: 'stopped',
      summary: 'Stopped',
    });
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
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const e of session.events) events.push(e);
    })();
    ac.abort();
    await pending;
    expect(seen).toEqual({ behavior: 'deny', message: 'Cancelled' });
    await session.stop();
    // The app drops the prompt it can no longer answer.
    const asked = events.find((e) => e.kind === 'permission_request');
    expect(events).toContainEqual({
      kind: 'permission_cancelled',
      requestId: (asked as { requestId: string }).requestId,
    });
  });

  it('marks an AskUserQuestion prompt with its questions, and sends the answers back', async () => {
    const query = fakeClaudeQuery();
    const asked: PermissionRequest[] = [];
    await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async (req) => {
        asked.push(req);
        return { behavior: 'allow', updatedInput: { ...(req.input as object), answers: { 'Which?': 'A' } } };
      },
    });
    const canUseTool = query.calls[0]!.canUseTool!;
    const input = { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] };
    const ctx = {
      signal: new AbortController().signal,
      toolUseID: 't',
      requiresUserInteraction: true,
    } as never;
    await expect(canUseTool('AskUserQuestion', input, ctx)).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { ...input, answers: { 'Which?': 'A' } },
    });
    expect(asked[0]).toMatchObject({
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      personOnly: 'it needs your own answer',
    });
    await canUseTool('Bash', { command: 'ls' }, ctx);
    expect(asked[1]).not.toHaveProperty('questions');
  });

  it('keeps Linear and Harvest out of auto mode’s classifier, before anything is sent', async () => {
    const query = fakeClaudeQuery();
    const engine = new ClaudeEngine({ query });
    const start = (harvest: boolean) =>
      engine.start({
        agentId: 'a1',
        cwd: process.cwd(),
        harvest,
        onPermission: async () => ({ behavior: 'allow' }),
      });
    const agent = await start(false);
    await agent.send(PROMPTS.hello);
    // An agent has no Harvest to set.
    expect(query.queries[0]!.serverOverrides).toEqual([['claude.ai Linear', 'default']]);
    await agent.stop();
    const majordomo = await start(true);
    await majordomo.send(PROMPTS.hello);
    expect(query.queries[1]!.serverOverrides).toEqual([
      ['claude.ai Linear', 'default'],
      ['claude.ai Harvest', 'default'],
    ]);
    await majordomo.stop();
  });

  it('sends nothing if Claude can’t keep its connectors asking first', async () => {
    const session = await new ClaudeEngine({ query: fakeClaudeQuery({ noServerOverrides: true }) }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const events: AgentEvent[] = [];
    const reading = (async () => {
      for await (const e of session.events) events.push(e);
    })();
    await expect(session.send(PROMPTS.hello)).rejects.toThrow(/session has ended/);
    await session.stop();
    await reading;
    // Stopped, saying why.
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringMatching(/couldn't be set to ask before Linear actions/),
      }),
    );
  });

  it('opens the real TUI with --resume, in the agent’s permission mode', () => {
    const engine = new ClaudeEngine();
    expect(engine.terminalCommand({ cwd: '.', sessionId: 's1', permissionMode: 'plan' })).toEqual({
      file: 'claude',
      args: ['--permission-mode', 'plan', '--resume', 's1'],
      env: {},
    });
    expect(engine.terminalCommand({ cwd: '.' })).toEqual({
      file: 'claude',
      args: ['--permission-mode', 'auto'],
      env: {},
    });
  });

  it('opens the TUI with the attached repos’ worktrees as extra folders, reading their CLAUDE.md', () => {
    const engine = new ClaudeEngine();
    expect(
      engine.terminalCommand({ cwd: '.', addDirs: ['C:\\wt\\r1\\pip\\my app', 'C:\\wt\\r1\\pip\\api'] }),
    ).toEqual({
      file: 'claude',
      args: [
        '--permission-mode',
        'auto',
        '--add-dir',
        'C:\\wt\\r1\\pip\\my app',
        '--add-dir',
        'C:\\wt\\r1\\pip\\api',
      ],
      env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' },
    });
  });

  it('passes the classifier’s reason and the title to the permission prompt, and marks a plan’s approval', async () => {
    const query = fakeClaudeQuery();
    const asked: PermissionRequest[] = [];
    const events: AgentEvent[] = [];
    const session = await new ClaudeEngine({ query }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async (req) => {
        asked.push(req);
        return { behavior: 'allow' };
      },
    });
    const canUseTool = query.calls[0]!.canUseTool!;
    const ask = (tool: string, extra: Record<string, unknown>) =>
      canUseTool(tool, {}, { signal: new AbortController().signal, toolUseID: 't', ...extra } as never);
    await ask('Bash', { title: 'Claude wants to run rm -rf build', decisionReason: 'Deletes files' });
    await ask('ExitPlanMode', {});
    await ask('mcp__claude_ai_Harvest__delete_time_entry', { decisionReason: 'Asks first' });
    await ask('Bash', {
      matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'git push:*' },
    });
    expect(asked[0]).toMatchObject({
      tool: 'Bash',
      title: 'Claude wants to run rm -rf build',
      reason: 'Deletes files',
    });
    expect(asked[0]!.plan).toBeUndefined();
    expect(asked[1]).toMatchObject({ tool: 'ExitPlanMode', plan: true });
    expect(asked[0]!.personOnly).toBeUndefined();
    expect(asked[2]!.personOnly).toMatch(/Linear and Harvest/);
    expect(asked[3]!.personOnly).toMatch(/your own ask rules/);
    void (async () => {
      for await (const e of session.events) events.push(e);
    })();
    await session.stop();
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'permission_request', reason: 'Deletes files' }),
    );
  });

  it('notes when Claude runs in another mode than the one set (auto mode unavailable)', async () => {
    const session = await new ClaudeEngine({ query: fakeClaudeQuery({ initMode: 'default' }) }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      onPermission: async () => ({ behavior: 'allow' }),
    });
    await session.send(PROMPTS.hello);
    await session.send(PROMPTS.hello);
    const events: AgentEvent[] = [];
    for await (const e of session.events) {
      events.push(e);
      if (events.filter((x) => x.kind === 'turn_end').length === 2) break;
    }
    const notices = events.filter((e) => e.kind === 'notice');
    // Once, not every turn.
    expect(notices).toEqual([
      {
        kind: 'notice',
        text: expect.stringMatching(/"default" mode, not the "auto" mode.*may not be available/),
      },
    ]);
    await session.stop();
  });

  it('stops the session if Claude reports a mode that approves everything', async () => {
    const session = await new ClaudeEngine({
      query: fakeClaudeQuery({ initMode: 'bypassPermissions' }),
    }).start({ agentId: 'a1', cwd: process.cwd(), onPermission: async () => ({ behavior: 'allow' }) });
    await session.send(PROMPTS.hello);
    const events: AgentEvent[] = [];
    for await (const e of session.events) events.push(e);
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'error', message: expect.stringMatching(/"bypassPermissions" mode/) }),
    );
    expect(events.some((e) => e.kind === 'assistant_text')).toBe(false);
  });

  it('says so when Claude refuses a mode, or ends up in another one', async () => {
    const refusing = await new ClaudeEngine({ query: fakeClaudeQuery({ refuseModes: ['auto'] }) }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      permissionMode: 'default',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    await expect(refusing.setPermissionMode('auto')).rejects.toThrow(/refused the "auto" mode/);
    await refusing.stop();

    const other = await new ClaudeEngine({ query: fakeClaudeQuery({ switchesTo: 'default' }) }).start({
      agentId: 'a1',
      cwd: process.cwd(),
      permissionMode: 'plan',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    await expect(other.setPermissionMode('auto')).rejects.toThrow(/stayed in the "default" mode/);
    await other.stop();
  });
});

describe('ClaudeEngine.quickReply', () => {
  /** A query that reads the one message sent, then gives these messages. */
  const replying = (...out: Record<string, unknown>[]) => {
    const seen: { options?: Options; prompt?: string } = {};
    const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): QueryLike => {
      seen.options = params.options;
      async function* run(): AsyncGenerator<SDKMessage> {
        for await (const u of params.prompt) {
          seen.prompt = typeof u.message.content === 'string' ? u.message.content : '';
          break;
        }
        for (const x of out) yield m(x);
      }
      return run() as unknown as QueryLike;
    }) as QueryFn;
    return { seen, engine: new ClaudeEngine({ query }) };
  };

  it('asks the small model once, with no tools, settings files or saved session, on the person’s login', async () => {
    const was = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-pass';
    try {
      const { seen, engine } = replying(
        { type: 'system', subtype: 'init', ...base },
        { type: 'result', subtype: 'success', is_error: false, result: 'Sprig\nThistle', ...base },
      );
      expect(await engine.quickReply('Make up 2 names', 'Only names.')).toBe('Sprig\nThistle');
      expect(seen.prompt).toBe('Make up 2 names');
      expect(seen.options).toMatchObject({
        model: QUICK_MODEL,
        systemPrompt: 'Only names.',
        tools: [],
        maxTurns: 1,
        persistSession: false,
        settingSources: [],
      });
      expect(QUICK_MODEL).toBe('haiku');
      expect(seen.options?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      if (was === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = was;
    }
  });

  it('fails with why when the model can’t answer', async () => {
    await expect(
      replying({
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'Not logged in',
        ...base,
      }).engine.quickReply('p', 's'),
    ).rejects.toThrow('the model couldn’t answer (Not logged in)');
    await expect(
      replying({ type: 'result', subtype: 'error_max_turns', is_error: true, ...base }).engine.quickReply(
        'p',
        's',
      ),
    ).rejects.toThrow('the model couldn’t answer (error_max_turns)');
    await expect(replying().engine.quickReply('p', 's')).rejects.toThrow('the model ended without answering');
  });

  /** A query that never answers, ending only when aborted. */
  const silent = () => {
    const seen: { aborted?: boolean } = {};
    const query = ((params: { options: Options }): QueryLike => {
      const signal = params.options.abortController!.signal;
      async function* run(): AsyncGenerator<SDKMessage> {
        yield await new Promise<SDKMessage>((_resolve, reject) =>
          signal.addEventListener('abort', () => {
            seen.aborted = true;
            reject(new Error('aborted'));
          }),
        );
      }
      return run() as unknown as QueryLike;
    }) as QueryFn;
    return { seen, engine: new ClaudeEngine({ query }) };
  };

  it('gives up on a model that takes over a minute, ending it', async () => {
    vi.useFakeTimers();
    try {
      const { seen, engine } = silent();
      const reply = engine.quickReply('p', 's');
      const failed = expect(reply).rejects.toThrow('the model took over 60 seconds');
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(seen.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops when told to (the app is closing)', async () => {
    const { seen, engine } = silent();
    const stop = new AbortController();
    const reply = engine.quickReply('p', 's', stop.signal);
    stop.abort();
    await expect(reply).rejects.toThrow('aborted');
    expect(seen.aborted).toBe(true);
  });

  it('fails when the Claude Code CLI isn’t installed', async () => {
    const engine = new ClaudeEngine({ resolveExecutable: async () => null });
    await expect(engine.quickReply('p', 's')).rejects.toThrow('the Claude Code CLI isn’t installed');
  });
});

describe('Claude login check', () => {
  it('accepts a claude.ai login', () => {
    expect(
      parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })),
    ).toEqual({
      ok: true,
      detail: 'Signed in',
      plan: 'Max',
    });
    // Accounts are told apart without keeping who they are.
    const a = parseAuthStatus(
      JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@x.test', orgId: 'o1' }),
    );
    const b = parseAuthStatus(
      JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'b@x.test', orgId: 'o1' }),
    );
    expect(a.account).toMatch(/^[0-9a-f]{16}$/);
    expect(a.account).not.toBe(b.account);
    expect(JSON.stringify(a)).not.toContain('a@x.test');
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

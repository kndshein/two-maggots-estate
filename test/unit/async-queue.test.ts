import { describe, expect, it } from 'vitest';
import { AsyncQueue } from '../../src/core/util/async-queue';
import { editDiff, formatDuration, toolTarget } from '../../src/renderer/chat/tool-format';

describe('AsyncQueue', () => {
  it('delivers queued and later items, then ends on close', async () => {
    const q = new AsyncQueue<number>();
    q.push(1);
    const got: number[] = [];
    const done = (async () => {
      for await (const n of q) got.push(n);
    })();
    q.push(2);
    q.close();
    q.push(3); // ignored after close
    await done;
    expect(got).toEqual([1, 2]);
  });

  it('delivers falsy items', async () => {
    const q = new AsyncQueue<number>();
    q.push(0);
    q.close();
    const got: number[] = [];
    for await (const n of q) got.push(n);
    expect(got).toEqual([0]);
  });
});

describe('tool card formatting', () => {
  it('shows the target of common tools', () => {
    expect(toolTarget('Read', { file_path: 'C:\\repo\\src\\core\\db\\index.ts' })).toBe('…/core/db/index.ts');
    expect(toolTarget('Bash', { command: 'npm   test' })).toBe('npm test');
    expect(toolTarget('Grep', { pattern: 'TODO' })).toBe('TODO');
    expect(toolTarget('Mystery', 42)).toBe('');
  });

  it('formats durations', () => {
    expect(formatDuration(250)).toBe('250ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(125_000)).toBe('2m 5s');
  });

  it('builds diffs for edit tools only', () => {
    expect(editDiff('Edit', { old_string: 'a', new_string: 'b' })).toEqual([{ old: 'a', new: 'b' }]);
    expect(editDiff('Write', { content: 'x' })).toEqual([{ old: '', new: 'x' }]);
    expect(editDiff('Bash', { command: 'ls' })).toBeNull();
  });
});

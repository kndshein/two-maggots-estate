// Standby names as the app wires them: made with the real Claude engine (its
// SDK call faked), and only on a subscription login, as agents are.

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeEngine, type QueryFn, type QueryLike } from '../../src/core/engines/claude/engine';
import { createApp, type App } from '../../src/main/app';
import { madeUpName } from '../fakes/fake-names';
import { noProcesses } from '../fakes/fake-processes';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const status = (authMethod: string) =>
  JSON.stringify({ loggedIn: true, authMethod, subscriptionType: 'max' });

describe('standby names in the app', () => {
  let dir: string;
  let app: App | undefined;
  let asks: Options[];
  let login: string;

  const start = () => {
    let next = 0;
    const query = ((params: { options: Options }): QueryLike => {
      asks.push(params.options);
      const count = 50;
      async function* run(): AsyncGenerator<SDKMessage> {
        const names = Array.from({ length: count }, () => madeUpName(next++)).join('\n');
        yield { type: 'result', subtype: 'success', is_error: false, result: names } as unknown as SDKMessage;
      }
      return run() as unknown as QueryLike;
    }) as QueryFn;
    app = createApp({
      dataDir: join(dir, 'data'),
      engines: {
        claude: new ClaudeEngine({
          query,
          resolveExecutable: async () => 'claude',
          authStatus: async () => login,
          processes: noProcesses,
        }),
      },
      processes: noProcesses,
    });
    return app;
  };

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-standby-')));
    asks = [];
  });

  afterEach(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fills 100 once Claude’s subscription login is checked, with the small model', async () => {
    login = status('claude.ai');
    const a = start();
    // Not before the login is known.
    expect(asks).toEqual([]);
    await a.refreshLogins();
    await until(() => a.repos.namePool.list('plants').length === 100);
    expect(asks.map((o) => o.model)).toEqual(['haiku', 'haiku']);
  });

  it('makes none on a login that isn’t a subscription', async () => {
    login = status('console');
    const a = start();
    await a.refreshLogins();
    await new Promise((r) => setTimeout(r, 50));
    expect(asks).toEqual([]);
    expect(a.repos.namePool.list('plants')).toEqual([]);
  });
});

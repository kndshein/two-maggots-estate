// The settings as the app wires them: a change in Settings reaches the agents.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/main/app';
import { FakeEngine } from '../fakes/fake-engine';
import { noProcesses } from '../fakes/fake-processes';
import { PROMPTS } from '../fakes/scripts';

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('Settings in the app', () => {
  let dir: string;
  let app: App;
  let engine: FakeEngine;
  let roomId: string;

  beforeEach(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'estate-app-settings-')));
    mkdirSync(join(dir, 'garden'));
    engine = new FakeEngine();
    app = createApp({ dataDir: join(dir, 'data'), engines: { claude: engine }, processes: noProcesses });
    await app.refreshLogins();
    roomId = app.rooms.createWorkspaceRoom({ path: join(dir, 'garden'), name: 'Garden' }).id;
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts a queued turn as soon as the engine’s cap is raised', async () => {
    app.settings.set('engines.claude.concurrency', 1);
    const pip = await app.agents.create({ roomId, name: 'Pip' });
    const moss = await app.agents.create({ roomId, name: 'Moss' });
    await app.agents.send(pip.id, PROMPTS.long);
    await app.agents.send(moss.id, PROMPTS.long);
    expect(app.repos.agents.get(moss.id)?.status).toBe('queued');
    app.settings.set('engines.claude.concurrency', 2);
    await until(() => engine.started.length === 2);
    await app.agents.interrupt(pip.id);
    await app.agents.interrupt(moss.id);
  });

  it('starts new agents in the mode set for them', async () => {
    app.settings.set('agents.permissionMode', 'plan');
    expect((await app.agents.create({ roomId, name: 'Pip' })).permissionMode).toBe('plan');
    // The majordomo was made at startup, in the app's own default.
    expect(app.agents.lead()?.permissionMode).toBe('auto');
  });
});

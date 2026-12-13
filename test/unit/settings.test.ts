import { describe, expect, it } from 'vitest';
import { createRepos, openDatabase } from '../../src/core/db';
import { EventHub } from '../../src/core/events/event-hub';
import { SettingsService } from '../../src/core/settings/settings-service';
import { schemas, type AppEvent } from '../../src/shared/ipc';
import { crewSize, DEFAULT_DND, DEFAULT_ENGINE_CAP, SETTING_KEYS } from '../../src/shared/settings';

function setup() {
  const repos = createRepos(openDatabase(':memory:'));
  const hub = new EventHub();
  const events: AppEvent[] = [];
  hub.subscribe((e) => events.push(e));
  return { repos, events, settings: new SettingsService({ store: repos.settings, hub }) };
}

describe('SettingsService', () => {
  it('gives the defaults when nothing is stored', () => {
    const { settings } = setup();
    expect(settings.all()).toEqual({
      'engines.claude.concurrency': DEFAULT_ENGINE_CAP,
      'engines.antigravity.concurrency': DEFAULT_ENGINE_CAP,
      'rooms.autoStartQueued': false,
      'rooms.issueLimit': 2,
      'rooms.urgentHelpers': true,
      'rooms.editor': 'code',
      'agents.permissionMode': 'auto',
      'majordomo.model': 'default',
      'majordomo.effort': 'default',
      'notify.dnd': DEFAULT_DND,
      'appearance.dark': false,
    });
  });

  it('reads values stored before the Settings page, and the default for ones that no longer fit', () => {
    const { repos, settings } = setup();
    repos.settings.set('engines.claude.concurrency', 3);
    repos.settings.set('engines.antigravity.concurrency', 0);
    repos.settings.set('notify.dnd', { enabled: true, start: '22:00', end: '08:00' });
    repos.settings.set('agents.permissionMode', 'bypassPermissions');
    expect(settings.get('engines.claude.concurrency')).toBe(3);
    expect(settings.get('engines.antigravity.concurrency')).toBe(DEFAULT_ENGINE_CAP);
    expect(settings.get('notify.dnd')).toEqual({ enabled: true, start: '22:00', end: '08:00' });
    expect(settings.get('agents.permissionMode')).toBe('auto');
  });

  it('saves a valid value and tells everyone, with all the settings', () => {
    const { repos, settings, events } = setup();
    settings.set('engines.claude.concurrency', 8);
    expect(repos.settings.get('engines.claude.concurrency')).toBe(8);
    expect(events).toEqual([
      { type: 'settings-changed', key: 'engines.claude.concurrency', settings: settings.all() },
    ]);
    expect(settings.engineCap('claude')).toBe(8);
    expect(settings.engineCap('codex')).toBe(DEFAULT_ENGINE_CAP);
    settings.set('majordomo.model', 'sonnet');
    settings.set('majordomo.effort', 'xhigh');
    settings.set('rooms.editor', 'C:\\Program Files\\Zed\\zed.exe');
    expect(settings.get('rooms.editor')).toBe('C:\\Program Files\\Zed\\zed.exe');
    expect(settings.all()).toMatchObject({ 'majordomo.model': 'sonnet', 'majordomo.effort': 'xhigh' });
  });

  it('refuses values that break the rules, and keys that aren’t settings', () => {
    const { repos, settings, events } = setup();
    for (const bad of [0, 21, 2.5, '5']) {
      expect(() => settings.set('engines.claude.concurrency', bad)).toThrow(/^Claude: /);
    }
    expect(() => settings.set('agents.permissionMode', 'bypassPermissions')).toThrow(
      /^Permission mode for new agents/,
    );
    expect(() => settings.set('notify.dnd', { enabled: true, start: '25:00', end: '08:00' })).toThrow(
      /Use a time like 22:00/,
    );
    expect(() => settings.set('majordomo.model', 'claude-opus-5-5')).toThrow(/^Majordomo model: /);
    expect(() => settings.set('majordomo.effort', 'ultra')).toThrow(/^Majordomo effort: /);
    for (const bad of ['', 'code & calc', 'code | more', '"C:\\Program Files\\code.exe"', 'code; calc']) {
      expect(() => settings.set('rooms.editor', bad)).toThrow(/^Code editor: /);
    }
    expect(() => settings.set('engines.claude.usage', {})).toThrow(/no setting called/);
    expect(repos.settings.get('engines.claude.concurrency')).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('keeps main’s own keys (like usage) out of reach of the window', () => {
    expect(schemas['settings.set'].safeParse({ key: 'engines.claude.usage', value: {} }).success).toBe(false);
    for (const key of SETTING_KEYS) {
      expect(schemas['settings.set'].safeParse({ key, value: 1 }).success).toBe(true);
    }
  });

  it("sizes a room's crew from its limit: a Claude agent per issue, one of any other engine, none without a limit", () => {
    expect(crewSize({ issueLimit: null }, 'claude', 3)).toBe(3);
    expect(crewSize({ issueLimit: 1 }, 'claude', 3)).toBe(1);
    expect(crewSize({ issueLimit: 4 }, 'antigravity', 3)).toBe(1);
    expect(crewSize({ issueLimit: 0 }, 'claude', 3)).toBeNull();
  });
});

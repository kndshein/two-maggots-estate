// The only reader and writer of the person's settings (src/shared/settings.ts).
// Values are checked on the way in and on the way out: one stored by an older
// version, or edited by hand, that no longer fits reads as the default.

import type { SettingsRepo } from '../db';
import type { EventHub } from '../events/event-hub';
import { AVAILABLE_ENGINES, type EngineId } from '../../shared/agent-events';
import {
  DEFAULT_ENGINE_CAP,
  SETTING_KEYS,
  engineCapKey,
  type AvailableEngine,
  SETTINGS,
  isSettingKey,
  type SettingKey,
  type SettingValue,
  type Settings,
} from '../../shared/settings';

export class SettingsService {
  constructor(
    private readonly deps: {
      store: Pick<SettingsRepo, 'get' | 'set'>;
      hub: EventHub;
    },
  ) {}

  get<K extends SettingKey>(key: K): SettingValue<K> {
    const def = SETTINGS[key];
    const parsed = def.schema.safeParse(this.deps.store.get(key));
    return (parsed.success ? parsed.data : def.default) as SettingValue<K>;
  }

  /** The engine's cap: turns at once, and the majordomo's tasks out on it. */
  engineCap(engine: EngineId): number {
    return (AVAILABLE_ENGINES as readonly string[]).includes(engine)
      ? this.get(engineCapKey(engine as AvailableEngine))
      : DEFAULT_ENGINE_CAP;
  }

  all(): Settings {
    return Object.fromEntries(SETTING_KEYS.map((k) => [k, this.get(k)])) as Settings;
  }

  /** Checks and saves a value, then tells everyone (main's services and the window). */
  set(key: string, value: unknown): void {
    if (!isSettingKey(key)) throw new Error(`There's no setting called "${key}".`);
    const def = SETTINGS[key];
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`${def.label}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    this.deps.store.set(key, parsed.data);
    this.deps.hub.publish({ type: 'settings-changed', key, settings: this.all() });
  }
}

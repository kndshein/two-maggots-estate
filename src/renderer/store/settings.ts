import { create } from 'zustand';
import type { SettingKey, SettingValue, Settings } from '../../shared/settings';
import { estate } from '../estate';
import { attempt } from './app';

interface SettingsState {
  /** The person's settings, once loaded. Main sends them again whenever one changes. */
  settings: Settings | null;
  setSettings(settings: Settings): void;
}

export const useSettings = create<SettingsState>((set) => ({
  settings: null,
  setSettings: (settings) => set({ settings }),
}));

/**
 * Saves a setting. Main checks it and sends every setting back; an error shows
 * in the toast. Resolves to whether it was saved.
 */
export async function saveSetting<K extends SettingKey>(key: K, value: SettingValue<K>): Promise<boolean> {
  const saved = await attempt(async () => {
    await estate.invoke('settings.set', { key, value });
    return true;
  });
  return saved ?? false;
}

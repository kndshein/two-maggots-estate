import { useState, type ReactNode } from 'react';
import { AVAILABLE_ENGINES, PERMISSION_MODES, type PermissionMode } from '../../shared/agent-events';
import type { DoNotDisturb } from '../../shared/models';
import {
  ENGINE_CAP_MAX,
  ENGINE_CAP_MIN,
  SETTINGS,
  engineCapKey,
  type AvailableEngine,
  type Settings,
} from '../../shared/settings';
import { PERMISSION_LABEL } from '../status';
import { saveSetting, useSettings } from '../store/settings';

// One section per area. Later ones (theme, Lobby retention, room limits) go in the same list.
function Section({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h3>{title}</h3>
      {intro && <p className="settings-intro">{intro}</p>}
      {children}
    </section>
  );
}

/**
 * A cap is saved when you leave the box or press Enter, so typing "12" doesn't
 * save 1 on the way. Keyed by its value, so a change from elsewhere starts a fresh draft.
 */
function EngineCap({ engine, value }: { engine: AvailableEngine; value: number }) {
  const key = engineCapKey(engine);
  const def = SETTINGS[key];
  const [draft, setDraft] = useState(String(value));
  const [error, setError] = useState<string | null>(null);

  const commit = () => {
    const parsed = def.schema.safeParse(draft.trim() === '' ? NaN : Number(draft));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Not a valid number.');
      return;
    }
    setError(null);
    // Not saved (the toast says why): show the cap that's in force again.
    if (parsed.data !== value)
      void saveSetting(key, parsed.data).then((saved) => saved || setDraft(String(value)));
  };

  return (
    <div className="settings-row">
      <label htmlFor={key}>{def.label}</label>
      <input
        id={key}
        className="settings-number"
        type="number"
        min={ENGINE_CAP_MIN}
        max={ENGINE_CAP_MAX}
        step={1}
        value={draft}
        aria-invalid={error ? true : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
      <span className={`settings-note ${error ? 'error' : ''}`} role={error ? 'alert' : undefined}>
        {error ?? `${ENGINE_CAP_MIN}–${ENGINE_CAP_MAX}, default ${def.default}`}
      </span>
    </div>
  );
}

function NewAgentMode({ value }: { value: PermissionMode }) {
  const def = SETTINGS['agents.permissionMode'];
  return (
    <div className="settings-row">
      <label htmlFor="agents.permissionMode">{def.label}</label>
      <select
        id="agents.permissionMode"
        className="mode-select"
        value={value}
        onChange={(e) => void saveSetting('agents.permissionMode', e.target.value as PermissionMode)}
      >
        {PERMISSION_MODES.map((m) => (
          <option key={m} value={m}>
            {PERMISSION_LABEL[m]}
          </option>
        ))}
      </select>
    </div>
  );
}

function DoNotDisturbHours({ value }: { value: DoNotDisturb }) {
  const save = (next: DoNotDisturb) => void saveSetting('notify.dnd', next);
  return (
    <div className="settings-row dnd">
      <input
        id="notify.dnd"
        type="checkbox"
        checked={value.enabled}
        onChange={(e) => save({ ...value, enabled: e.target.checked })}
      />
      <label htmlFor="notify.dnd">{SETTINGS['notify.dnd'].label} from</label>
      <input
        type="time"
        value={value.start}
        aria-label="Do not disturb from"
        onChange={(e) => e.target.value && save({ ...value, start: e.target.value })}
      />
      to
      <input
        type="time"
        value={value.end}
        aria-label="Do not disturb until"
        onChange={(e) => e.target.value && save({ ...value, end: e.target.value })}
      />
    </div>
  );
}

function Sections({ settings }: { settings: Settings }) {
  return (
    <>
      <Section
        title="Engines"
        intro="How many turns each engine runs at once, and how many tasks the Majordomo can have out on it. More wait in a queue. Raising a cap starts queued turns straight away; lowering it doesn't stop work under way."
      >
        {AVAILABLE_ENGINES.map((e) => (
          <EngineCap key={`${e}:${settings[engineCapKey(e)]}`} engine={e} value={settings[engineCapKey(e)]} />
        ))}
      </Section>
      <Section
        title="New agents"
        intro="The mode agents start in when they're added, by you or by the Majordomo. Each agent's own mode is in its chat header. With Plan only, the Majordomo's workers can't do work; with Ask before every tool, all their prompts come to you."
      >
        <NewAgentMode value={settings['agents.permissionMode']} />
      </Section>
      <Section
        title="Notifications"
        intro="During these hours, Needs you collects items without notifications, then sends one summary when they end."
      >
        <DoNotDisturbHours value={settings['notify.dnd']} />
      </Section>
    </>
  );
}

export function SettingsView() {
  const settings = useSettings((s) => s.settings);
  return (
    <section className="settings-view">
      <header className="settings-head">
        <h2>Settings</h2>
        <span className="settings-note">Changes save as you make them.</span>
      </header>
      {settings ? <Sections settings={settings} /> : <p className="settings-note">Loading…</p>}
    </section>
  );
}

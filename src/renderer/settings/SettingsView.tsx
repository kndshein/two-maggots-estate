import { useState, type ReactNode } from 'react';
import { AVAILABLE_ENGINES, PERMISSION_MODES, type PermissionMode } from '../../shared/agent-events';
import type { z } from 'zod';
import type { DoNotDisturb, Room } from '../../shared/models';
import {
  EFFORT_LEVELS,
  ENGINE_CAP_MAX,
  ENGINE_CAP_MIN,
  MAJORDOMO_MODELS,
  ROOM_LIMIT_MAX,
  ROOM_LIMIT_MIN,
  SETTINGS,
  engineCapKey,
  roomLimitOverride,
  type AvailableEngine,
  type EffortLevel,
  type MajordomoModel,
  type Settings,
} from '../../shared/settings';
import { estate } from '../estate';
import { PERMISSION_LABEL } from '../status';
import { attempt } from '../store/app';
import { useRooms } from '../store/rooms';
import { saveSetting, useSettings } from '../store/settings';

// One section per area. Later ones (theme, Lobby retention) go in the same list.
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
 * A number saved when you leave the box or press Enter, so typing "12" doesn't
 * save 1 on the way. Key it by its value, so a change from elsewhere starts a
 * fresh draft. With `blank`, an empty box saves that (a room's "use the default").
 */
function NumberField<T extends number | null>({
  id,
  label,
  value,
  min,
  max,
  schema,
  blank,
  note,
  save,
}: {
  id: string;
  label: string;
  value: T;
  min: number;
  max: number;
  schema: z.ZodType<T>;
  blank?: { value: T; placeholder: string };
  note: string;
  /** Resolves to whether it was saved (the toast says why not). */
  save: (value: T) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(value === null ? '' : String(value));
  const [error, setError] = useState<string | null>(null);

  const commit = () => {
    const empty = draft.trim() === '';
    const parsed =
      empty && blank
        ? { success: true as const, data: blank.value }
        : schema.safeParse(empty ? NaN : Number(draft));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Not a valid number.');
      return;
    }
    setError(null);
    // Not saved: show the value that's in force again.
    if (parsed.data !== value)
      void save(parsed.data).then((saved) => saved || setDraft(value === null ? '' : String(value)));
  };

  return (
    <div className="settings-row">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="settings-number"
        type="number"
        min={min}
        max={max}
        step={1}
        value={draft}
        placeholder={blank?.placeholder}
        aria-invalid={error ? true : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
      <span className={`settings-note ${error ? 'error' : ''}`} role={error ? 'alert' : undefined}>
        {error ?? note}
      </span>
    </div>
  );
}

function EngineCap({ engine, value }: { engine: AvailableEngine; value: number }) {
  const key = engineCapKey(engine);
  const def = SETTINGS[key];
  return (
    <NumberField
      id={key}
      label={def.label}
      value={value}
      min={ENGINE_CAP_MIN}
      max={ENGINE_CAP_MAX}
      schema={def.schema}
      note={`${ENGINE_CAP_MIN}–${ENGINE_CAP_MAX}, default ${def.default}`}
      save={(v) => saveSetting(key, v)}
    />
  );
}

function DefaultRoomLimit({ value }: { value: number }) {
  const def = SETTINGS['rooms.issueLimit'];
  return (
    <NumberField
      id="rooms.issueLimit"
      label="Every room"
      value={value}
      min={ROOM_LIMIT_MIN}
      max={ROOM_LIMIT_MAX}
      schema={def.schema}
      note={`${ROOM_LIMIT_MIN}–${ROOM_LIMIT_MAX}, default ${def.default}`}
      save={(v) => saveSetting('rooms.issueLimit', v)}
    />
  );
}

function RoomLimit({ room, fallback }: { room: Room; fallback: number }) {
  return (
    <NumberField<number | null>
      id={`room-limit-${room.id}`}
      label={room.name}
      value={room.issueLimit}
      min={0}
      max={ROOM_LIMIT_MAX}
      schema={roomLimitOverride}
      blank={{ value: null, placeholder: String(fallback) }}
      note={
        room.issueLimit === null ? 'Uses the default' : room.issueLimit === 0 ? 'No limit' : 'Its own limit'
      }
      save={async (issueLimit) =>
        Boolean(
          await attempt(async () => {
            await estate.invoke('rooms.update', { id: room.id, issueLimit });
            return true;
          }),
        )
      }
    />
  );
}

function RoomLimits({ fallback }: { fallback: number }) {
  const rooms = useRooms((s) => s.rooms);
  return (
    <>
      <DefaultRoomLimit key={fallback} value={fallback} />
      {rooms.map((r) => (
        <RoomLimit key={`${r.id}:${r.issueLimit}`} room={r} fallback={fallback} />
      ))}
    </>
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

const MODEL_LABEL: Record<MajordomoModel, string> = {
  default: "Default (Claude Code's)",
  opus: 'Opus',
  fable: 'Fable',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
};

const EFFORT_LABEL: Record<'default' | EffortLevel, string> = {
  default: "Default (the model's)",
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** Under the Majordomo heading, so the labels leave out its name (errors keep it, from SETTINGS). */
function MajordomoModelAndEffort({ settings }: { settings: Settings }) {
  return (
    <>
      <div className="settings-row">
        <label htmlFor="majordomo.model">Model</label>
        <select
          id="majordomo.model"
          className="mode-select"
          value={settings['majordomo.model']}
          onChange={(e) => void saveSetting('majordomo.model', e.target.value as MajordomoModel)}
        >
          {MAJORDOMO_MODELS.map((m) => (
            <option key={m} value={m}>
              {MODEL_LABEL[m]}
            </option>
          ))}
        </select>
      </div>
      <div className="settings-row">
        <label htmlFor="majordomo.effort">Effort</label>
        <select
          id="majordomo.effort"
          className="mode-select"
          value={settings['majordomo.effort']}
          onChange={(e) => void saveSetting('majordomo.effort', e.target.value as 'default' | EffortLevel)}
        >
          {(['default', ...EFFORT_LEVELS] as const).map((l) => (
            <option key={l} value={l}>
              {EFFORT_LABEL[l]}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

function AutoStartQueued({ value }: { value: boolean }) {
  return (
    <div className="settings-row">
      <input
        id="rooms.autoStartQueued"
        type="checkbox"
        checked={value}
        onChange={(e) => void saveSetting('rooms.autoStartQueued', e.target.checked)}
      />
      <label htmlFor="rooms.autoStartQueued">{SETTINGS['rooms.autoStartQueued'].label}</label>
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
        title="Rooms"
        intro="How many issues can be in flight in each room: planned or worked on by the Majordomo's agents and not yet done (a plan with no issue counts too). When a room is full, new plans and work wait in its queue (the badge on the room in the sidebar counts it); once there's space, the Majordomo asks you in chat whether to start it, or with Start queued work automatically, the app starts it and the Majordomo tells you. Each room keeps a crew of agents for this: a Claude agent per issue it may have in flight, and one Antigravity agent; Needs you offers to archive any others once they're idle. Leave a room blank to use the default, or put 0 for no limit. Lowering a limit doesn't stop work under way."
      >
        <RoomLimits fallback={settings['rooms.issueLimit']} />
        <AutoStartQueued value={settings['rooms.autoStartQueued']} />
      </Section>
      <Section
        title="Majordomo"
        intro="The model it runs on (each family's latest) and how hard it thinks. A change applies from its next reply, without a fresh session; a reply under way finishes as it started. If Claude Code can't switch, its chat says so, and the change applies from its next fresh session (New session in its chat header)."
      >
        <MajordomoModelAndEffort settings={settings} />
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

import { useEffect, useState, type ReactNode } from 'react';
import { AVAILABLE_ENGINES, PERMISSION_MODES, type PermissionMode } from '../../shared/agent-events';
import type { z } from 'zod';
import { devPort, nodePin, type DevSetupInfo } from '../../shared/dev-servers';
import type { DoNotDisturb, Room, RoomDevConfig } from '../../shared/models';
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
import { attempt, useAppState } from '../store/app';
import { useRooms } from '../store/rooms';
import { saveSetting, useSettings } from '../store/settings';
import { canCheck, checkForUpdate, useRestartToUpdate } from '../update-actions';
import type { UpdateStatus } from '../../shared/ipc';
import { EDITORS, editorName } from '../../shared/editors';

/** The first sentence, with the rest a click away, so a section opens on its point. */
function SectionIntro({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  // The first sentence ends at a stop before a capital, so "e.g. this" doesn't cut it short.
  const cut = text.search(/[.:;] (?=[A-Z])/);
  if (cut < 0) return <p className="settings-intro">{text}</p>;
  return (
    <p className="settings-intro">
      {open ? `${text} ` : `${text.slice(0, cut + 1)} `}
      <button className="link more-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Less' : 'More'}
      </button>
    </p>
  );
}

// One section per area. Later ones (Lobby retention) go in the same list.
function Section({ title, intro, children }: { title: string; intro?: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <h3>{title}</h3>
      {intro && <SectionIntro text={intro} />}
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

/** Saves a room's dev-server change; resolves to whether it was saved (the toast says why not). */
async function saveDev(room: Room, dev: Partial<RoomDevConfig>): Promise<boolean> {
  return Boolean(
    await attempt(async () => {
      await estate.invoke('rooms.update', { id: room.id, dev });
      return true;
    }),
  );
}

/** Text saved when you leave the box or press Enter; empty saves null (work it out). */
function TextField({
  id,
  label,
  value,
  placeholder,
  schema,
  note,
  save,
  wide,
}: {
  id: string;
  label: string;
  value: string | null;
  placeholder: string;
  /** What the text must pass to save; its first issue shows in place of the note. */
  schema?: z.ZodType;
  note: string;
  save: (value: string | null) => Promise<boolean>;
  wide?: boolean;
}) {
  const [draft, setDraft] = useState(value ?? '');
  const [error, setError] = useState<string | null>(null);

  const commit = () => {
    const next = draft.trim() || null;
    const parsed = next === null ? undefined : schema?.safeParse(next);
    const problem = parsed && !parsed.success ? (parsed.error.issues[0]?.message ?? 'Not valid.') : null;
    setError(problem);
    if (problem || next === value) return;
    void save(next).then((saved) => saved || setDraft(value ?? ''));
  };

  return (
    <div className="settings-row">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className={wide ? 'settings-text wide' : 'settings-text'}
        value={draft}
        placeholder={placeholder}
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

function RoomDevServer({ room }: { room: Room }) {
  const [setup, setSetup] = useState<DevSetupInfo | null>(null);
  const { command, node, port } = room.dev;
  // Worked out again whenever its settings change: the command shows the port, and Node may follow it.
  useEffect(() => {
    let live = true;
    void attempt(() => estate.invoke('devServers.setup', { roomId: room.id })).then(
      (s) => live && s && setSetup(s),
    );
    return () => {
      live = false;
    };
  }, [room.id, command, node, port]);

  // Per field: unset fields share a value (null), and siblings' keys must differ.
  const key = (field: string, v: unknown) => `${room.id}:${field}:${String(v)}`;
  return (
    <div className="settings-dev-room">
      <h4>{room.name}</h4>
      {setup?.reason && <p className="settings-note">{setup.reason}</p>}
      <TextField
        key={key('command', command)}
        id={`room-dev-command-${room.id}`}
        label="Command"
        value={command}
        placeholder={setup?.command ?? ''}
        note={command === null ? 'Worked out from its package.json' : 'Its own command'}
        save={(v) => saveDev(room, { command: v })}
        wide
      />
      <NumberField<number | null>
        key={key('port', port)}
        id={`room-dev-port-${room.id}`}
        label="Port"
        value={port}
        min={1024}
        max={65_535}
        schema={devPort}
        blank={{ value: null, placeholder: setup ? String(setup.port) : '' }}
        note={port === null ? 'Its framework’s usual one, kept once used' : 'Its own port'}
        save={(v) => saveDev(room, { port: v })}
      />
      <TextField
        key={key('node', node)}
        id={`room-dev-node-${room.id}`}
        label="Node"
        value={node}
        placeholder={setup?.node ?? ''}
        schema={nodePin}
        note={setup?.nodeWhy ?? ''}
        save={(v) => saveDev(room, { node: v })}
      />
    </div>
  );
}

function RoomDevServers() {
  const rooms = useRooms((s) => s.rooms);
  if (rooms.length === 0) return <p className="settings-note">No rooms yet.</p>;
  return (
    <>
      {rooms.map((r) => (
        <RoomDevServer key={r.id} room={r} />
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

function UrgentHelpers({ value }: { value: boolean }) {
  return (
    <div className="settings-row">
      <input
        id="rooms.urgentHelpers"
        type="checkbox"
        checked={value}
        onChange={(e) => void saveSetting('rooms.urgentHelpers', e.target.checked)}
      />
      <label htmlFor="rooms.urgentHelpers">{SETTINGS['rooms.urgentHelpers'].label}</label>
    </div>
  );
}

function DarkTheme({ value }: { value: boolean }) {
  return (
    <div className="settings-row">
      <input
        id="appearance.dark"
        type="checkbox"
        checked={value}
        onChange={(e) => void saveSetting('appearance.dark', e.target.checked)}
      />
      <label htmlFor="appearance.dark">{SETTINGS['appearance.dark'].label}</label>
      <span className="settings-note">Flexoki’s dark colours; off is its light ones.</span>
    </div>
  );
}

const OTHER_EDITOR = '';

/** One of the editors the app knows, or any command, with which of the known ones are installed. */
function CodeEditor({ value }: { value: string }) {
  const [found, setFound] = useState<string[] | null>(null);
  const isKnown = (command: string) => EDITORS.some((e) => e.command === command);
  const known = isKnown(value);
  // Chosen "Another" before typing one: the box shows though the setting is still a known editor.
  const [other, setOther] = useState(!known);
  // A new value set elsewhere decides it again. Typing a known one in the box selects it (in save
  // below, as typing the editor already set doesn't change the value).
  const [shown, setShown] = useState(value);
  if (value !== shown) {
    setShown(value);
    setOther(!known);
  }
  useEffect(() => {
    void attempt(() => estate.invoke('system.editors', {})).then((f) => setFound(f ?? []));
  }, []);

  const foundNote =
    found === null
      ? 'Looking for editors on this computer…'
      : found.length > 0
        ? `Found on this computer: ${found.map(editorName).join(', ')}.`
        : 'None of these found on this computer.';
  return (
    <>
      <div className="settings-row">
        <label htmlFor="rooms.editor">{SETTINGS['rooms.editor'].label}</label>
        <select
          id="rooms.editor"
          value={other ? OTHER_EDITOR : value}
          onChange={(e) => {
            const next = e.target.value;
            setOther(next === OTHER_EDITOR);
            if (next !== OTHER_EDITOR) void saveSetting('rooms.editor', next);
          }}
        >
          {EDITORS.map((e) => (
            <option key={e.command} value={e.command}>
              {e.name}
            </option>
          ))}
          <option value={OTHER_EDITOR}>Another (a command)</option>
        </select>
        <span className="settings-note">{foundNote}</span>
      </div>
      {other && (
        <TextField
          key={value}
          id="rooms.editor.command"
          label="Command"
          value={known ? null : value}
          placeholder="e.g. subl, or the editor’s full path"
          schema={SETTINGS['rooms.editor'].schema}
          note="Run with the room’s folder after it."
          save={(v) => {
            if (v === null) return Promise.resolve(false);
            if (isKnown(v)) setOther(false);
            return saveSetting('rooms.editor', v);
          }}
          wide
        />
      )}
    </>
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

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/** The line under the version: what the last check found, or what's happening now. */
function updateLine(u: UpdateStatus): string {
  switch (u.state) {
    case 'off':
      return 'Updates only work in the installed app.';
    case 'idle':
      return 'Not checked yet.';
    case 'checking':
      return 'Checking GitHub for a newer version…';
    case 'up-to-date':
      return `You're on the newest version (checked at ${new Date(u.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}).`;
    case 'downloading':
      return `Downloading v${u.version}…`;
    case 'ready':
      return `v${u.version} is downloaded and ready.`;
    case 'failed':
      return u.error;
  }
}

/** Shows without settings: it doesn't use them. */
function Updates() {
  const update = useAppState((s) => s.update);
  const { restarting, restart } = useRestartToUpdate();
  if (!update) return null;
  return (
    <Section title="Updates">
      <div className="settings-row">
        <span className="update-version">Version {update.current}</span>
        <span className={`settings-note ${update.state === 'failed' ? 'error' : ''}`} role="status">
          {updateLine(update)}
        </span>
      </div>
      {update.state === 'downloading' && (
        <div className="settings-row">
          <progress
            className="update-progress"
            value={update.received}
            max={update.total}
            aria-label={`Downloading v${update.version}`}
          />
          <span className="settings-note">
            {megabytes(update.received)} of {megabytes(update.total)} MB
          </span>
        </div>
      )}
      {canCheck(update) && (
        <div className="settings-row">
          <button className="btn small" onClick={() => void checkForUpdate()}>
            {update.state === 'failed' ? 'Try again' : 'Update now'}
          </button>
        </div>
      )}
      {update.state === 'ready' && (
        <div className="settings-row">
          <button className="btn small primary" disabled={restarting} onClick={restart}>
            {restarting ? 'Restarting…' : 'Restart to update'}
          </button>
          <span className="settings-note">
            Restarting stops any agent mid-task, as quitting does (it asks first if any are). Or quit as
            usual: the next start is the new version.
          </span>
        </div>
      )}
    </Section>
  );
}

function Sections({ settings }: { settings: Settings }) {
  return (
    <>
      <Section title="Appearance">
        <DarkTheme value={settings['appearance.dark']} />
      </Section>
      <Section
        title="Opening rooms"
        intro="The editor a room card’s code button opens the room’s folder in. Explorer’s button always opens File Explorer."
      >
        <CodeEditor value={settings['rooms.editor']} />
      </Section>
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
        intro="How many issues can be in flight in each room: planned or worked on by the Majordomo's agents and not yet done (a plan with no issue counts too). When a room is full, new plans and work wait in its queue (the badge on the room in the sidebar counts it); once there's space, the Majordomo asks you in chat whether to start it, or with Start queued work automatically, the app starts it and the Majordomo tells you. Each room keeps a crew of agents for this: a Claude agent per issue it may have in flight, and one Antigravity agent; Needs you offers to archive any others once they're idle. Leave a room blank to use the default, or put 0 for no limit. Lowering a limit doesn't stop work under way. Work on an issue that's Urgent in Linear starts at once, even in a full room. If the crew is busy then, Bring in a helper agent for urgent work has the app make one more agent for that issue alone, and archive it once the issue is done or released."
      >
        <RoomLimits fallback={settings['rooms.issueLimit']} />
        <AutoStartQueued value={settings['rooms.autoStartQueued']} />
        <UrgentHelpers value={settings['rooms.urgentHelpers']} />
      </Section>
      <Section
        title="Dev servers"
        intro="How each room's dev server runs when you, the Majordomo or one of its workers start one for an agent: from that agent's worktree, listed under Running in the sidebar. Starting it from the sidebar or chat puts it on the room's port, stopping the one there; a worker's own goes beside it on the next free port. Leave a box blank to have it worked out. In a command of your own, {port} becomes the port."
      >
        <RoomDevServers />
      </Section>
      <Section
        title="Majordomo"
        intro="The model it runs on (each family's latest) and how hard it thinks. A change applies from its next reply, without a fresh session; a reply under way finishes as it started. If Claude Code can't switch, its chat says so, and the change applies from its next fresh session (New session in its chat header)."
      >
        <MajordomoModelAndEffort settings={settings} />
      </Section>
      <Section
        title="New agents"
        intro="The mode agents start in when they're added, by you or by the Majordomo. Each agent's own mode is in its chat header. With Plan only, the Majordomo's workers can't do work; with Ask before every tool, all their prompts come to you. Antigravity agents always only read, whatever this says."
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
      <Updates />
      {settings ? <Sections settings={settings} /> : <p className="settings-note">Loading…</p>}
    </section>
  );
}

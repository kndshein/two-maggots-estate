// The person's settings: every one the app has, with its type, default and
// label. Main's SettingsService is the only thing that reads or writes them (in
// the `settings` table, under these keys); the Settings page shows them. The
// table holds main's own caches too (like each engine's usage), under other
// keys, which nothing outside main can reach.

import type { EffortLevel as SdkEffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { AVAILABLE_ENGINES, DEFAULT_PERMISSION_MODE, PERMISSION_MODES, type EngineId } from './agent-events';
import type { DoNotDisturb } from './models';
import { DEFAULT_EDITOR, editorCommand } from './editors';

export type AvailableEngine = (typeof AVAILABLE_ENGINES)[number];

export const ENGINE_CAP_MIN = 1;
export const ENGINE_CAP_MAX = 20;
export const DEFAULT_ENGINE_CAP = 5;

const engineCap = z
  .number()
  .int('Use a whole number.')
  .min(ENGINE_CAP_MIN, `At least ${ENGINE_CAP_MIN}.`)
  .max(ENGINE_CAP_MAX, `At most ${ENGINE_CAP_MAX}.`);

export const ROOM_LIMIT_MIN = 1;
export const ROOM_LIMIT_MAX = 20;
export const DEFAULT_ROOM_LIMIT = 2;

const roomLimit = z
  .number()
  .int('Use a whole number.')
  .min(ROOM_LIMIT_MIN, `At least ${ROOM_LIMIT_MIN}.`)
  .max(ROOM_LIMIT_MAX, `At most ${ROOM_LIMIT_MAX}.`);

/** A room's own limit: null uses the default, 0 is unlimited. */
export const roomLimitOverride = z
  .number()
  .int('Use a whole number.')
  .min(0, 'At least 0 (unlimited).')
  .max(ROOM_LIMIT_MAX, `At most ${ROOM_LIMIT_MAX}.`)
  .nullable();

/** The limit a room works to: its own, else the default. Null when it has none (0). */
export function issueLimitOf(room: { issueLimit: number | null }, defaultLimit: number): number | null {
  const limit = room.issueLimit ?? defaultLimit;
  return limit === 0 ? null : limit;
}

/**
 * How many agents of an engine a room keeps (its crew): a Claude agent for
 * each issue it may have in flight, and one of any other engine (Antigravity
 * only plans). Null when its limit is unlimited: then it keeps whatever it has.
 */
export function crewSize(
  room: { issueLimit: number | null },
  engine: EngineId,
  defaultLimit: number,
): number | null {
  const limit = issueLimitOf(room, defaultLimit);
  return limit === null ? null : engine === 'claude' ? limit : 1;
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 22:00.');

export const DEFAULT_DND: DoNotDisturb = { enabled: false, start: '22:00', end: '08:00' };

/**
 * The models the majordomo can run on: Claude Code's aliases, which follow each
 * family's latest model (as its own /model list does). 'default' leaves the
 * choice to Claude Code.
 */
export const MAJORDOMO_MODELS = ['default', 'opus', 'fable', 'sonnet', 'haiku'] as const;
export type MajordomoModel = (typeof MAJORDOMO_MODELS)[number];

/** How hard Claude thinks: the Agent SDK's levels. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
// The same levels as the installed SDK's, both ways: an SDK update that adds or drops one fails to compile.
EFFORT_LEVELS satisfies readonly SdkEffortLevel[];
({}) as SdkEffortLevel satisfies EffortLevel;

interface Definition<T> {
  schema: z.ZodType<T>;
  default: T;
  label: string;
}

const define = <T>(d: Definition<T>) => d;

/** Each engine's cap: turns it runs at once, and tasks the majordomo has out on it. */
export const engineCapKey = <E extends AvailableEngine>(engine: E) =>
  `engines.${engine}.concurrency` as const;

export const SETTINGS = {
  // Stored under the keys the app used before the Settings page, so earlier values carry over.
  [engineCapKey('claude')]: define({ schema: engineCap, default: DEFAULT_ENGINE_CAP, label: 'Claude' }),
  [engineCapKey('antigravity')]: define({
    schema: engineCap,
    default: DEFAULT_ENGINE_CAP,
    label: 'Antigravity',
  }),
  'rooms.issueLimit': define({
    schema: roomLimit,
    default: DEFAULT_ROOM_LIMIT,
    label: 'Issues in flight per room',
  }),
  'rooms.autoStartQueued': define({
    schema: z.boolean(),
    default: false,
    label: 'Start queued work automatically',
  }),
  'rooms.urgentHelpers': define({
    schema: z.boolean(),
    default: true,
    label: 'Bring in a helper agent for urgent work',
  }),
  'rooms.editor': define<string>({
    schema: z
      .string()
      .trim()
      .min(1, 'Name a command.')
      .max(260, 'Keep it to 260 characters.')
      .regex(editorCommand, 'Use a command or a path, without quotes or symbols like & or |.'),
    default: DEFAULT_EDITOR,
    label: 'Code editor',
  }),
  'agents.permissionMode': define({
    schema: z.enum(PERMISSION_MODES),
    default: DEFAULT_PERMISSION_MODE,
    label: 'Permission mode for new agents',
  }),
  'majordomo.model': define({
    schema: z.enum(MAJORDOMO_MODELS),
    default: 'default' as MajordomoModel,
    label: 'Majordomo model',
  }),
  'majordomo.effort': define({
    schema: z.enum(['default', ...EFFORT_LEVELS]),
    default: 'default' as 'default' | EffortLevel,
    label: 'Majordomo effort',
  }),
  'notify.dnd': define<DoNotDisturb>({
    schema: z.object({ enabled: z.boolean(), start: hhmm, end: hhmm }),
    default: DEFAULT_DND,
    label: 'Do not disturb',
  }),
  'appearance.dark': define({ schema: z.boolean(), default: false, label: 'Dark theme' }),
};

// Every engine the app runs has a cap: adding an engine without one fails to compile.
SETTINGS satisfies Record<ReturnType<typeof engineCapKey<AvailableEngine>>, Definition<number>>;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue<K extends SettingKey> = (typeof SETTINGS)[K]['default'];
export type Settings = { [K in SettingKey]: SettingValue<K> };

export const SETTING_KEYS = Object.keys(SETTINGS) as [SettingKey, ...SettingKey[]];

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTINGS, key);
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Whether `now` falls in the do-not-disturb window (which may cross midnight). */
export function inDoNotDisturb(dnd: DoNotDisturb, now: Date): boolean {
  if (!dnd.enabled) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  const start = minutes(dnd.start);
  const end = minutes(dnd.end);
  if (start === end) return true;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

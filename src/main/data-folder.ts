// Whose data folder this is (ME-166). The database names the folder it belongs
// to. A copy names the folder it was copied from, so the app can tell: it opens
// a copy on hold (app.ts), where nothing runs and nothing changes, because the
// agents, sessions, queued work and dev servers it lists are the original's.
// Only the database's format is brought up to this version's first, as it
// couldn't be read otherwise.

import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Repos } from '../core/db';
import { realFolder, samePath } from '../core/rooms/room-registry';
import type { Hold } from '../shared/models';

/** Where a dev build keeps its data, beside the installed app's folder. */
export const DEV_DIR_NAME = 'Two Maggots Estate Dev';
/** Where it keeps made-up sample data (sample-data.ts). */
export const SAMPLE_DIR_NAME = 'Two Maggots Estate Sample';

/** A key in the settings table that isn't one of the person's settings (shared/settings.ts). */
const MARK_KEY = 'data.folder';

const markSchema = z.union([z.object({ folder: z.string().min(1) }), z.object({ sample: z.literal(true) })]);
export type Mark = z.infer<typeof markSchema>;

/** The folder's identity on disk, or null if it can't be read (it's gone, say). */
function identity(folder: string): { path: string; id: string | null } | null {
  try {
    const s = statSync(folder, { bigint: true });
    // Some drives give no file id: 0 says nothing.
    return { path: realFolder(folder), id: s.ino ? `${s.dev}:${s.ino}` : null };
  } catch {
    return null;
  }
}

/**
 * Whether two paths are the same folder, however they're written: letter case
 * (on Windows), a trailing slash, a short name, a link, a mapped drive.
 */
export function sameFolder(a: string, b: string): boolean {
  if (samePath(resolve(a), resolve(b))) return true;
  const [x, y] = [identity(a), identity(b)];
  if (!x || !y) return false;
  return samePath(x.path, y.path) || (x.id !== null && x.id === y.id);
}

/** Which folder the database says it belongs to; null if it says none (from before ME-166, or new). */
export function readMark(repos: Repos): Mark | null {
  try {
    const parsed = markSchema.safeParse(repos.settings.get(MARK_KEY));
    return parsed.success ? parsed.data : null;
  } catch {
    return null; // Not JSON: as good as none.
  }
}

export function writeMark(repos: Repos, mark: Mark): void {
  repos.settings.set(MARK_KEY, mark);
}

/** Whether the app ever ran on it: the first start makes the majordomo. */
export function isUsed(repos: Repos): boolean {
  return repos.agents.list({ includeArchived: true }).length > 0 || repos.rooms.list().length > 0;
}

/** What the app knows about itself that settles whose folder it is. */
export interface FolderFacts {
  /** The installed app, not a dev build. */
  installed: boolean;
  /** The installed app's usual data folder, whichever folder this run uses. */
  usual: string;
}

/**
 * Why the folder is on hold, or null if it's the app's own: then it's marked
 * so, if it wasn't. An unmarked folder is from before marks (or new): the
 * installed app's usual folder is the person's real data, so it's never on hold
 * for that. Anywhere else, one that's been used could be a copy of it.
 */
export function checkFolder(repos: Repos, folder: string, facts: FolderFacts): Hold | null {
  const mark = readMark(repos);
  if (mark && 'sample' in mark) return { why: 'sample', canUse: false, from: null };
  if (mark) {
    return sameFolder(mark.folder, folder)
      ? null
      : { why: 'copy', canUse: facts.installed, from: mark.folder };
  }
  const own = (facts.installed && sameFolder(folder, facts.usual)) || !isUsed(repos);
  if (!own) return { why: 'copy', canUse: facts.installed, from: null };
  writeMark(repos, { folder });
  return null;
}

/**
 * The person says a copy is their real data from now on (Hold.canUse). Takes
 * effect at the next start. The dev servers it lists are the original's, and
 * the next start would stop them as left by a crash, so it forgets them.
 */
export function useAsOwn(repos: Repos, folder: string): void {
  // The hold keeps the database read-only (app.ts): lifted for these two, all or nothing.
  repos.db.pragma('query_only = OFF');
  try {
    repos.db.transaction(() => {
      writeMark(repos, { folder });
      repos.devServers.clear();
    })();
  } finally {
    repos.db.pragma('query_only = ON');
  }
}

export type FolderChoice =
  | {
      folder: string;
      /** Fill it with made-up data first (sample-data.ts). */
      sample: boolean;
      /** May bring the old app's data over (legacy-data.ts). */
      legacy: boolean;
    }
  | { refused: string };

/**
 * Which data folder this run uses. A dev build has its own, and never the
 * installed app's, whatever ESTATE_USER_DATA says: it would run the person's
 * real agents. Sample data is for dev builds only.
 */
export function chooseFolder(opts: {
  installed: boolean;
  /** The installed app's usual folder. */
  usual: string;
  /** Where apps keep their data folders. */
  appData: string;
  env: { ESTATE_USER_DATA?: string; ESTATE_SAMPLE?: string };
}): FolderChoice {
  const asked = opts.env.ESTATE_USER_DATA ? resolve(opts.env.ESTATE_USER_DATA) : null;
  if (opts.installed) return { folder: asked ?? opts.usual, sample: false, legacy: !asked };
  const sample = opts.env.ESTATE_SAMPLE === '1';
  const folder = asked ?? join(opts.appData, sample ? SAMPLE_DIR_NAME : DEV_DIR_NAME);
  if (sameFolder(folder, opts.usual)) {
    return {
      refused: `This is a dev build, and ${folder} is the installed app's data folder: opening it here would run your real agents. Leave ESTATE_USER_DATA unset for the dev build's own folder, or set it to another one.`,
    };
  }
  return { folder, sample, legacy: false };
}

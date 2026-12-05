// The app used to be called Twerkspace, with its data in %APPDATA%\Twerkspace.
// On first start under the new name, copy the old database over so rooms,
// agents and chats carry on. The old folder is left as it was.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const LEGACY_DIR_NAME = 'Twerkspace';
const LEGACY_DB = 'twerkspace.sqlite';
export const DB_FILE = 'estate.sqlite';

/** Copies the old database into `dataDir` if it has none yet. Returns whether it did. */
export function carryOverLegacyData(legacyDir: string, dataDir: string): boolean {
  const from = join(legacyDir, LEGACY_DB);
  const to = join(dataDir, DB_FILE);
  if (!existsSync(from) || existsSync(to)) return false;
  mkdirSync(dataDir, { recursive: true });
  // SQLite's WAL files hold recent writes; they travel with the database.
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
  }
  return true;
}

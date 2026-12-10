// Keeps the app's Linear sign-in between runs, encrypted with the OS's own
// key (DPAPI on Windows) so only this user on this machine can read it. Where
// the OS can't encrypt, it isn't kept: the person signs in again next run.

import { safeStorage } from 'electron';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SecretStore } from '../core/linear/linear-service';

const FILE = 'linear-sign-in.bin';

export function linearSecrets(dataDir: string): SecretStore {
  const file = path.join(dataDir, FILE);
  let memory: string | null = null;
  return {
    read() {
      if (memory !== null) return memory;
      try {
        if (!safeStorage.isEncryptionAvailable()) return null;
        memory = safeStorage.decryptString(readFileSync(file));
        return memory;
      } catch {
        return null;
      }
    },
    write(value) {
      memory = value;
      try {
        if (value !== null && safeStorage.isEncryptionAvailable())
          writeFileSync(file, safeStorage.encryptString(value));
        // Signed out, or can't encrypt now: an older sign-in mustn't come back next run.
        else rmSync(file, { force: true });
      } catch (err) {
        console.error('[estate] could not keep the Linear sign-in', err);
      }
    },
  };
}

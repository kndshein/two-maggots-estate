import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carryOverLegacyData } from '../../src/main/legacy-data';

describe('carrying data over from the old app name', () => {
  let dir: string;
  let oldDir: string;
  let newDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'estate-legacy-'));
    oldDir = join(dir, 'Twerkspace');
    newDir = join(dir, 'Two Maggots Estate');
    mkdirSync(oldDir);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies the database and its WAL once, leaving the old folder alone', () => {
    writeFileSync(join(oldDir, 'twerkspace.sqlite'), 'db');
    writeFileSync(join(oldDir, 'twerkspace.sqlite-wal'), 'wal');
    expect(carryOverLegacyData(oldDir, newDir)).toBe(true);
    expect(readFileSync(join(newDir, 'estate.sqlite'), 'utf8')).toBe('db');
    expect(readFileSync(join(newDir, 'estate.sqlite-wal'), 'utf8')).toBe('wal');
    expect(readFileSync(join(oldDir, 'twerkspace.sqlite'), 'utf8')).toBe('db');
    writeFileSync(join(oldDir, 'twerkspace.sqlite'), 'changed');
    expect(carryOverLegacyData(oldDir, newDir)).toBe(false);
    expect(readFileSync(join(newDir, 'estate.sqlite'), 'utf8')).toBe('db');
  });

  it('does nothing without an old database', () => {
    expect(carryOverLegacyData(oldDir, newDir)).toBe(false);
  });
});

import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { RoomRepo } from '../db';
import type { LinearSource } from '../../shared/linear';
import type { Room, RoomDevConfig } from '../../shared/models';
import { roomDevPatch } from '../../shared/dev-servers';
import { nameKey } from '../../shared/name-key';
import { roomLimitOverride } from '../../shared/settings';

/** A git repo root has `.git` (a folder, or a file in a worktree). */
export function isRepoRoot(folder: string): boolean {
  return existsSync(resolve(folder, '.git'));
}

/**
 * The folder's full, real path. On Windows this expands short names like
 * C:\Users\AURARO~1: Claude Code compares paths against its working folder,
 * and a short form makes files in the room look like they're outside it.
 */
export function realFolder(folder: string): string {
  return realpathSync.native(resolve(folder));
}

function assertFolder(folder: string): string {
  const full = resolve(folder);
  if (!existsSync(full) || !statSync(full).isDirectory()) {
    throw new Error(`Folder not found: ${full}`);
  }
  return realFolder(full);
}

export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Whether the repo is attached to the room. */
export function isAttached(room: Pick<Room, 'repos'>, repo: string): boolean {
  return room.repos.some((r) => samePath(r, repo));
}

/** Validates rooms before they're stored: their folders, names, repos, limits and dev servers. */
export class RoomRegistry {
  constructor(private readonly repo: RoomRepo) {}

  list(): Room[] {
    return this.repo.list();
  }

  get(id: string): Room | undefined {
    return this.repo.get(id);
  }

  createRepoRoom(input: { path: string; name?: string }): Room {
    const path = assertFolder(input.path);
    if (!isRepoRoot(path)) {
      throw new Error(`${path} isn't a git repo (no .git folder). Pick the repo's root folder.`);
    }
    this.assertNotTaken(path);
    return this.repo.create({ kind: 'repo', path, name: this.newName(input.name, path) });
  }

  createWorkspaceRoom(input: { path: string; name?: string; repos?: string[] }): Room {
    const path = assertFolder(input.path);
    this.assertNotTaken(path);
    const repos = this.validateRepos(input.repos ?? [], path);
    return this.repo.create({ kind: 'workspace', path, name: this.newName(input.name, path), repos });
  }

  update(
    id: string,
    patch: {
      name?: string;
      repos?: string[];
      issueLimit?: number | null;
      dev?: Partial<RoomDevConfig>;
      linear?: LinearSource | null;
    },
  ): Room {
    const room = this.repo.get(id);
    if (!room) throw new Error('That room no longer exists.');
    if (patch.repos && room.kind !== 'workspace') {
      throw new Error('Only workspace rooms have attached repos.');
    }
    if (patch.issueLimit !== undefined) {
      const parsed = roomLimitOverride.safeParse(patch.issueLimit);
      if (!parsed.success) throw new Error(`${room.name}'s limit: ${parsed.error.issues[0]?.message}`);
    }
    const name = patch.name?.trim();
    // Only a new name is checked: a room that shares one from before (ME-136) can keep it.
    if (name !== undefined && nameKey(name) !== nameKey(room.name)) this.assertNameFree(name);
    return this.repo.update(id, {
      name,
      issueLimit: patch.issueLimit,
      repos: patch.repos && this.validateRepos(patch.repos, room.path),
      dev: patch.dev && this.validateDev(room, patch.dev),
      linear: patch.linear,
    });
  }

  /** Gives the room the port its first dev server took, so it keeps it. */
  setDevPort(id: string, port: number): void {
    this.update(id, { dev: { port } });
  }

  private validateDev(room: Room, dev: Partial<RoomDevConfig>): Partial<RoomDevConfig> {
    const parsed = roomDevPatch.safeParse(dev);
    if (!parsed.success) throw new Error(`${room.name}'s dev server: ${parsed.error.issues[0]?.message}`);
    const out = { ...parsed.data };
    // Cleared fields go back to what the room's files say.
    if (out.command === '') out.command = null;
    if (out.node) out.node = out.node.replace(/^v/, '');
    if (out.port != null) {
      const other = this.repo.list().find((r) => r.id !== room.id && r.dev.port === out.port);
      if (other) throw new Error(`"${other.name}" already uses port ${out.port} for its dev server.`);
    }
    return out;
  }

  remove(id: string): void {
    this.repo.remove(id);
  }

  /** Each attached repo once, by its real path: an agent gets one worktree of each (ME-90). */
  private validateRepos(repos: string[], workspace: string): string[] {
    const out: string[] = [];
    for (const r of repos) {
      const full = assertFolder(r);
      if (!isRepoRoot(full)) throw new Error(`${full} isn't a git repo (no .git folder).`);
      if (samePath(full, workspace)) {
        throw new Error(`${full} is the workspace's own folder: agents already work in it.`);
      }
      if (out.some((o) => samePath(o, full))) throw new Error(`${full} is attached twice.`);
      out.push(full);
    }
    return out;
  }

  private assertNotTaken(path: string): void {
    const existing = this.repo.list().find((r) => samePath(r.path, path));
    if (existing) throw new Error(`"${existing.name}" already uses that folder.`);
  }

  /** A new room's name: the one typed, else its folder's; refused if another room has it. */
  private newName(typed: string | undefined, path: string): string {
    const name = typed?.trim();
    if (name) {
      this.assertNameFree(name);
      return name;
    }
    const folderName = basename(path).trim();
    if (this.nameHolder(folderName)) {
      throw new Error(
        `Another room is already called "${folderName}" (this folder's name). Type a different name for this one.`,
      );
    }
    return folderName;
  }

  /** Rooms are found by name (LeadService.findRoom), so no two may share one. */
  private assertNameFree(name: string): void {
    if (this.nameHolder(name))
      throw new Error(`Another room is already called "${name}": pick another name.`);
  }

  private nameHolder(name: string): Room | undefined {
    return this.repo.list().find((r) => nameKey(r.name) === nameKey(name));
  }
}

// Dev servers and other long-running processes the app runs for agents (ME-105,
// ME-159), as the window sees them.

import { z } from 'zod';

export type DevServerStatus = 'starting' | 'running' | 'crashed';

/** The name of an agent's process that runs the room's dev script. */
export const DEV_SCRIPT_NAME = 'dev';

export interface DevServerInfo {
  agentId: string;
  agentName: string;
  /** Its name among the agent's processes; DEV_SCRIPT_NAME for the room's dev script. */
  name: string;
  roomId: string;
  roomName: string;
  /** Null for one that listens on no port (an Electron dev build, a watcher). */
  port: number | null;
  url: string | null;
  /** The folder it runs in: one of the agent's worktrees. */
  dir: string;
  status: DevServerStatus;
  /** What runs, and on which Node. */
  command: string;
  /** The names of the environment variables the app set for it (their values are never shown). */
  env: string[];
  node: string;
  startedAt: number;
  /** Why it crashed, or that nothing answered on its port. */
  error?: string;
}

/** How a room's server would start, for its settings. */
export interface DevSetupInfo {
  roomId: string;
  /** The command it runs, worked out or set; null when it can't run one. */
  command: string | null;
  /** Why the room gets no server. */
  reason?: string;
  /** The room's port: set, or the framework's usual one until first used. */
  port: number;
  node: string | null;
  /** Why that Node, or why none fits. */
  nodeWhy: string;
}

/** Ports a dev server may use: unprivileged, and not 0. */
export const devPort = z.number().int().min(1024).max(65_535);

/** A Node version as a pin: "22", "24.13" or "22.23.5". */
export const nodePin = z
  .string()
  .trim()
  .regex(/^v?\d+(\.\d+){0,2}$/, 'Use a version like 22, 24.13 or 22.23.5.');

export const roomDevPatch = z.object({
  command: z.string().trim().max(500).nullable().optional(),
  node: nodePin.nullable().optional(),
  port: devPort.nullable().optional(),
});

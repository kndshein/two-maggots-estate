// Dev servers the app runs for agents (ME-105), as the window sees them.

import { z } from 'zod';

export type DevServerStatus = 'starting' | 'running' | 'crashed';

export interface DevServerInfo {
  agentId: string;
  agentName: string;
  roomId: string;
  roomName: string;
  port: number;
  url: string;
  status: DevServerStatus;
  /** What runs, and on which Node. */
  command: string;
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

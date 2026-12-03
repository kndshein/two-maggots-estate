// Every IPC payload (BUILD_SPEC section 7). Main validates inputs with these
// schemas; the renderer only imports types from here (plus channels.ts).

import { z } from 'zod';
import { PERMISSION_MODES, type AgentEvent, type PermissionDecision } from './agent-events';
import type { Agent, ChatMessage, Room } from './models';

const id = z.string().min(1).max(100);
const path = z.string().min(1).max(4096);
const name = z.string().trim().min(1).max(80);
const cols = z.number().int().min(2).max(1000);
const rows = z.number().int().min(2).max(500);

export const schemas = {
  'rooms.list': z.object({}),
  'rooms.create': z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('repo'), path, name: name.optional() }),
    z.object({
      kind: z.literal('workspace'),
      path,
      name: name.optional(),
      repos: z.array(path).max(50).default([]),
    }),
  ]),
  'rooms.update': z.object({ id, name: name.optional(), repos: z.array(path).max(50).optional() }),
  'rooms.remove': z.object({ id }),
  'agents.list': z.object({}),
  'agents.create': z.object({ roomId: id, name, model: z.string().trim().max(100).optional() }),
  'agents.messages': z.object({ id }),
  'agents.send': z.object({ id, text: z.string().min(1).max(200_000) }),
  'agents.interrupt': z.object({ id }),
  'agents.stop': z.object({ id }),
  'agents.resume': z.object({ id }),
  'agents.archive': z.object({ id, discardChanges: z.boolean().optional() }),
  'agents.uncommitted': z.object({ id }),
  'agents.move': z.object({ id, roomId: id, discardChanges: z.boolean().optional() }),
  'agents.setPermissionMode': z.object({ id, mode: z.enum(PERMISSION_MODES) }),
  'terminal.open': z.object({ agentId: id, cols, rows }),
  'terminal.write': z.object({ id, data: z.string().max(100_000) }),
  'terminal.resize': z.object({ id, cols, rows }),
  'terminal.close': z.object({ id }),
  'terminal.list': z.object({}),
  'permissions.respond': z.object({
    requestId: id,
    decision: z.discriminatedUnion('behavior', [
      z.object({ behavior: z.literal('allow') }),
      z.object({ behavior: z.literal('deny'), message: z.string().max(2000) }),
    ]),
  }),
  'engines.loginStatus': z.object({ refresh: z.boolean().optional() }),
  'settings.get': z.object({ key: z.string().min(1).max(200) }),
  'settings.set': z.object({ key: z.string().min(1).max(200), value: z.unknown() }),
  'system.pickFolder': z.object({ title: z.string().max(200).optional() }),
} as const;

export type Channel = keyof typeof schemas;
export type Input<C extends Channel> = z.input<(typeof schemas)[C]>;

export interface EngineLogin {
  engine: 'claude';
  displayName: string;
  ok: boolean;
  detail: string;
  checkedAt: number;
}

export interface Outputs {
  'rooms.list': Room[];
  'agents.list': Agent[];
  'rooms.create': Room;
  'rooms.update': Room;
  'rooms.remove': void;
  'agents.create': Agent;
  'agents.messages': ChatMessage[];
  'agents.send': void;
  'agents.interrupt': void;
  'agents.stop': void;
  'agents.resume': void;
  'agents.archive': void;
  'agents.uncommitted': string[];
  'agents.move': Agent;
  'agents.setPermissionMode': void;
  'terminal.open': { id: string; backlog: string };
  'terminal.write': void;
  'terminal.resize': void;
  'terminal.close': void;
  'terminal.list': OpenTerminal[];
  'permissions.respond': void;
  'engines.loginStatus': EngineLogin[];
  'settings.get': unknown;
  'settings.set': void;
  'system.pickFolder': string | null;
}

/** Events main pushes to the renderer on the `estate:event` channel. */
export type AppEvent =
  | { type: 'agent-event'; agentId: string; event: AgentEvent }
  /** A transcript entry was added or changed. Upsert by id. */
  | { type: 'message'; message: ChatMessage }
  | {
      type: 'permission-resolved';
      agentId: string;
      requestId: string;
      outcome: PermissionDecision['behavior'] | 'cancelled';
    }
  | { type: 'rooms-changed'; rooms: Room[] }
  | { type: 'agents-changed'; agents: Agent[] }
  | { type: 'login-changed'; logins: EngineLogin[] }
  /** Which agents have their terminal open. */
  | { type: 'terminals-changed'; terminals: OpenTerminal[] };

/** A terminal running an agent's session. */
export interface OpenTerminal {
  id: string;
  agentId: string;
}

/** Result envelope: main never throws across IPC, so messages stay readable. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The API preload exposes as `window.estate`. */
export interface EstateApi {
  invoke<C extends Channel>(channel: C, input: Input<C>): Promise<Outputs[C]>;
  onEvent(listener: (event: AppEvent) => void): () => void;
  /** Output from one terminal. */
  onTerminalData(terminalId: string, listener: (data: string) => void): () => void;
}

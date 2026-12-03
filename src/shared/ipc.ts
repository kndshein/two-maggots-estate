// Every IPC payload (BUILD_SPEC section 7). Main validates inputs with these
// schemas; the renderer only imports types from here (plus channels.ts).

import { z } from 'zod';
import type { AgentEvent, PermissionDecision } from './agent-events';
import type { Agent, ChatMessage, Room } from './models';

const id = z.string().min(1).max(100);
const path = z.string().min(1).max(4096);
const name = z.string().trim().min(1).max(80);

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
  'agents.archive': z.object({ id }),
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
  'permissions.respond': void;
  'engines.loginStatus': EngineLogin[];
  'settings.get': unknown;
  'settings.set': void;
  'system.pickFolder': string | null;
}

/** Events main pushes to the renderer on the `twerk:event` channel. */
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
  | { type: 'login-changed'; logins: EngineLogin[] };

/** Result envelope: main never throws across IPC, so messages stay readable. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** The API preload exposes as `window.twerk`. */
export interface TwerkApi {
  invoke<C extends Channel>(channel: C, input: Input<C>): Promise<Outputs[C]>;
  onEvent(listener: (event: AppEvent) => void): () => void;
}

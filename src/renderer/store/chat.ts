import { create } from 'zustand';
import type { PermissionRequest } from '../../shared/agent-events';
import type { ChatMessage, QueuedMessage } from '../../shared/models';

/** An open prompt, as the chat and Needs-you show it. */
export type PendingPermission = Pick<
  PermissionRequest,
  'requestId' | 'tool' | 'input' | 'title' | 'reason' | 'plan'
>;

interface ChatState {
  /** Persisted transcript per agent, in order. */
  messages: Record<string, ChatMessage[]>;
  /** Reply being typed right now (partial text deltas), per agent. */
  streaming: Record<string, string>;
  /** Open permission prompts per agent. */
  permissions: Record<string, PendingPermission[]>;
  loaded: Record<string, boolean>;
  /** The majordomo's queue (messages waiting for it to finish its reply). */
  queued: Record<string, QueuedMessage[]>;

  setTranscript(agentId: string, messages: ChatMessage[]): void;
  upsertMessage(message: ChatMessage): void;
  appendStreaming(agentId: string, delta: string): void;
  clearStreaming(agentId: string): void;
  addPermission(agentId: string, p: PendingPermission): void;
  removePermission(agentId: string, requestId: string): void;
  setQueued(agentId: string, queued: QueuedMessage[]): void;
}

export const useChat = create<ChatState>((set) => ({
  messages: {},
  streaming: {},
  permissions: {},
  loaded: {},
  queued: {},
  setQueued: (agentId, queued) => set((s) => ({ queued: { ...s.queued, [agentId]: queued } })),

  setTranscript: (agentId, messages) =>
    set((s) => {
      // Keep anything that arrived live while the transcript was loading.
      const live = (s.messages[agentId] ?? []).filter((m) => !messages.some((x) => x.id === m.id));
      return {
        messages: { ...s.messages, [agentId]: [...messages, ...live] },
        loaded: { ...s.loaded, [agentId]: true },
      };
    }),

  upsertMessage: (message) =>
    set((s) => {
      const list = s.messages[message.agentId] ?? [];
      const i = list.findIndex((m) => m.id === message.id);
      const next = i === -1 ? [...list, message] : list.map((m, j) => (j === i ? message : m));
      const streaming =
        message.role === 'assistant' || message.body.type === 'turn_end'
          ? { ...s.streaming, [message.agentId]: '' }
          : s.streaming;
      return { messages: { ...s.messages, [message.agentId]: next }, streaming };
    }),

  appendStreaming: (agentId, delta) =>
    set((s) => ({ streaming: { ...s.streaming, [agentId]: (s.streaming[agentId] ?? '') + delta } })),

  clearStreaming: (agentId) => set((s) => ({ streaming: { ...s.streaming, [agentId]: '' } })),

  addPermission: (agentId, p) =>
    set((s) => ({
      permissions: { ...s.permissions, [agentId]: [...(s.permissions[agentId] ?? []), p] },
    })),

  removePermission: (agentId, requestId) =>
    set((s) => ({
      permissions: {
        ...s.permissions,
        [agentId]: (s.permissions[agentId] ?? []).filter((p) => p.requestId !== requestId),
      },
    })),
}));

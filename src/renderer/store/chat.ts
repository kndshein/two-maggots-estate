import { create } from 'zustand';
import type { ShownPermission } from '../../shared/agent-events';
import type { ChatLinks, ChatMessage, MessageLink, QueuedMessage } from '../../shared/models';

export type PendingPermission = ShownPermission;

interface ChatState {
  /** Persisted transcript per agent, in order. */
  messages: Record<string, ChatMessage[]>;
  /** What each message is about, per agent: filled in with its transcript. */
  links: Record<string, ChatLinks>;
  /** Reply being typed right now (partial text deltas), per agent. */
  streaming: Record<string, string>;
  /** Open permission prompts per agent. */
  permissions: Record<string, PendingPermission[]>;
  loaded: Record<string, boolean>;
  /** The majordomo's queue (messages waiting for it to finish its reply). */
  queued: Record<string, QueuedMessage[]>;

  setTranscript(agentId: string, messages: ChatMessage[], links: ChatLinks): void;
  /** Replaces one message's links. */
  setLinks(agentId: string, messageId: string, links: MessageLink[]): void;
  upsertMessage(message: ChatMessage): void;
  appendStreaming(agentId: string, delta: string): void;
  clearStreaming(agentId: string): void;
  addPermission(agentId: string, p: PendingPermission): void;
  removePermission(agentId: string, requestId: string): void;
  setQueued(agentId: string, queued: QueuedMessage[]): void;
}

export const useChat = create<ChatState>((set) => ({
  messages: {},
  links: {},
  streaming: {},
  permissions: {},
  loaded: {},
  queued: {},
  setQueued: (agentId, queued) => set((s) => ({ queued: { ...s.queued, [agentId]: queued } })),

  setTranscript: (agentId, messages, links) =>
    set((s) => {
      // Keep anything that arrived live while the transcript was loading.
      const live = (s.messages[agentId] ?? []).filter((m) => !messages.some((x) => x.id === m.id));
      return {
        messages: { ...s.messages, [agentId]: [...messages, ...live] },
        links: { ...s.links, [agentId]: links },
        loaded: { ...s.loaded, [agentId]: true },
      };
    }),

  setLinks: (agentId, messageId, links) =>
    set((s) => {
      const had = s.links[agentId];
      // Not loaded yet: loading brings these too.
      if (!had) return s;
      const others = had.links.filter((l) => l.messageId !== messageId);
      return {
        links: {
          ...s.links,
          [agentId]: { ...had, links: [...others, ...links].sort((a, b) => a.seq - b.seq) },
        },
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

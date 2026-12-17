import { create } from 'zustand';
import type { ShownPermission } from '../../shared/agent-events';
import type { ChatMessage, QueuedMessage } from '../../shared/models';
import type { MessageThreads } from '../../shared/threads';
import { withLinks, type ChatThreading } from '../threads/threading';

export type PendingPermission = ShownPermission;

interface ChatState {
  /** Persisted transcript per agent, in order. */
  messages: Record<string, ChatMessage[]>;
  /** Where the majordomo's messages sit in threads (ME-224), by message id: its tabs, folded details and what's replied to. */
  threading: ChatThreading;
  /** Open permission prompts per agent. */
  permissions: Record<string, PendingPermission[]>;
  loaded: Record<string, boolean>;
  /** The majordomo's queue (messages waiting for it to finish its reply). */
  queued: Record<string, QueuedMessage[]>;

  setTranscript(agentId: string, messages: ChatMessage[]): void;
  /** Adds or replaces these messages' links (threads.links, thread-links-changed). */
  setThreading(links: MessageThreads[]): void;
  upsertMessage(message: ChatMessage): void;
  addPermission(agentId: string, p: PendingPermission): void;
  removePermission(agentId: string, requestId: string): void;
  setQueued(agentId: string, queued: QueuedMessage[]): void;
}

export const useChat = create<ChatState>((set) => ({
  messages: {},
  threading: {},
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

  setThreading: (links) => set((s) => ({ threading: withLinks(s.threading, links) })),

  upsertMessage: (message) =>
    set((s) => {
      const list = s.messages[message.agentId] ?? [];
      const i = list.findIndex((m) => m.id === message.id);
      const next = i === -1 ? [...list, message] : list.map((m, j) => (j === i ? message : m));
      return { messages: { ...s.messages, [message.agentId]: next } };
    }),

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

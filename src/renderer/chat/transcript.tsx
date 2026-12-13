// What a chat transcript draws around each message: its time beside the bubble,
// and whether the person has replied to it, which greys it.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { midnight, onMidnight } from '../../shared/days';
import type { ChatMessage, QueuedMessage } from '../../shared/models';
import { resetClock } from '../usage-format';

const DAY = 24 * 60 * 60_000;

/** "Today", "Yesterday", "Fri 11 Dec", with the year when it isn't this year. */
function dayLabel(at: number, now = Date.now()): string {
  const days = Math.round((midnight(now) - midnight(at)) / DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** The short time, with the day before it when it isn't today: "2:05pm", "Yesterday 4:10pm". */
function whenShort(at: number, now = Date.now()): string {
  const day = dayLabel(at, now);
  return day === 'Today' ? resetClock(at) : `${day} ${resetClock(at)}`;
}

const full = (at: number) => new Date(at).toLocaleString([], { dateStyle: 'full', timeStyle: 'medium' });

interface RowMeta {
  side: 'user' | 'agent' | 'other';
  /** The exact time, on hover: a queued message's writing time too. */
  title: string;
  /** When it arrived, for <time>. */
  iso: string;
  /** Beside the bubble, at its foot. None for notes, tool lines and turn ends. */
  time?: string;
  /** The agent's own words the person has replied to. */
  replied: boolean;
}

type Kind = 'person' | 'answer' | 'report' | 'agent' | 'other';

function kindOf(m: ChatMessage): Kind {
  const b = m.body;
  if (b.type === 'assistant') return 'agent';
  if (b.type !== 'user') return 'other';
  if (b.from) return 'report';
  return b.answering ? 'answer' : 'person';
}

/** When the person wrote it: a queued message counts from when it was written. */
const writtenAt = (m: ChatMessage) => (m.body.type === 'user' && m.body.queuedAt) || m.createdAt;

/**
 * Each message with what's drawn around it. Replied: the agent's own words followed by
 * a later message of the person's (sent, or queued after it), which greys everything
 * before it, or the one that asked a decision they answered (`answeredMessages`),
 * which greys only that one. One still asking an open decision (`asking`) stays
 * bright, and reports aren't replied to here.
 */
export function useTranscriptMeta(
  messages: ChatMessage[],
  queued: QueuedMessage[],
  asking: ReadonlyMap<string, unknown>,
  answeredMessages: ReadonlySet<string>,
): { message: ChatMessage; meta: RowMeta }[] {
  // Day labels count from today, which moves on at midnight while the chat stays open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => onMidnight(() => setNow(Date.now())), []);
  return useMemo(() => {
    const kinds = messages.map(kindOf);
    const lastPerson = kinds.lastIndexOf('person');
    const queuedAt = Math.max(
      -Infinity,
      ...queued.filter((q) => q.from === null && !q.answering).map((q) => q.queuedAt),
    );
    return messages.map((m, i) => {
      const k = kinds[i] ?? 'other';
      const at = m.createdAt;
      const written = writtenAt(m);
      const meta: RowMeta = {
        side: k === 'person' || k === 'answer' ? 'user' : k === 'other' ? 'other' : 'agent',
        title: written !== at ? `Written ${full(written)}, sent ${resetClock(at)}` : full(at),
        iso: new Date(at).toISOString(),
        time: k === 'other' ? undefined : whenShort(at, now),
        replied:
          k === 'agent' &&
          (answeredMessages.has(m.id) || (!asking.has(m.id) && (i < lastPerson || at < queuedAt))),
      };
      return { message: m, meta };
    });
  }, [messages, queued, asking, answeredMessages, now]);
}

/** A message with its time beside it. */
export function TranscriptRow({ meta, children }: { meta: RowMeta; children: ReactNode }) {
  return (
    <div className={`msg-row from-${meta.side}${meta.replied ? ' replied' : ''}`}>
      {meta.time ? (
        <div className="msg-side">
          {children}
          <time className="msg-side-time" dateTime={meta.iso} title={meta.title}>
            {meta.time}
          </time>
        </div>
      ) : (
        children
      )}
    </div>
  );
}

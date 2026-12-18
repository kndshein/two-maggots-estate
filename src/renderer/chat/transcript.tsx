// What a chat transcript draws around each message: its time beside the bubble,
// and whether the person has replied to it, which greys it.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { midnight, onMidnight } from '../../shared/days';
import type { ChatMessage } from '../../shared/models';
import { writtenAt } from '../../shared/replied';
import { dateFormat, currentZone } from '../date-format';
import { resetClock } from '../usage-format';

const DAY = 24 * 60 * 60_000;

/**
 * How many messages a chat shows at first, and how many more each Show earlier adds (ME-218):
 * a long transcript drawn whole held tens of thousands of elements, slowing every redraw.
 */
export const SHOWN_PAGE = 100;

/**
 * While following the latest, the rows drawn move on this many at a time, not one per new message:
 * letting go of rows above moves the scroll, and the chat can't tell that from the person scrolling up
 * in the same frame, so it's rare.
 */
const NEWEST_STEP = 50;

/** The first of the newest messages drawn, of `total`: between SHOWN_PAGE and SHOWN_PAGE + NEWEST_STEP of them. */
export const newestShown = (total: number): number =>
  total <= SHOWN_PAGE ? 0 : Math.floor((total - SHOWN_PAGE) / NEWEST_STEP) * NEWEST_STEP;

/**
 * Whether the chat follows new output, and the first message drawn while it doesn't (`from`;
 * null: the newest). Kept together, so the newest are drawn whenever it follows.
 */
export interface Follow {
  following: boolean;
  from: string | null;
}

export const FOLLOWING: Follow = { following: true, from: null };

export type FollowEvent =
  /** Scrolled to the bottom, or sent there. */
  | { type: 'bottom' }
  /** Scrolled up from the newest, whose first drawn is `first`. */
  | { type: 'up'; first: string | null }
  /** Earlier messages asked for (Show earlier, or one picked on a room's page): drawn from `id`. */
  | { type: 'earlier'; id: string | null };

export function follow(s: Follow, e: FollowEvent): Follow {
  switch (e.type) {
    case 'bottom':
      return s.following && s.from === null ? s : FOLLOWING;
    case 'up':
      return s.following ? { following: false, from: s.from ?? e.first } : s;
    // Not following, though where the newest all fit nothing scrolled: following on, nothing drawn
    // would ever be let go, and the next message would pull the view from what was asked for.
    case 'earlier':
      return { following: false, from: e.id };
  }
}

/**
 * The first message drawn: `drawnFrom`, or the message picked on a room's page (`focusAt`) when it's
 * earlier, so the jump to it finds it. `canJump`: the jump can run now (the history is loaded and
 * the chat is showing). Only then: the jump hands it to `from` and clears the focus, and drawn from it
 * before (the load failed, say), each new message would add a row with none let go.
 * `focusPinned`: it's drawn above the window anyway (it waits on the person), so the jump finds it
 * without every message since being drawn.
 */
export function firstDrawn(
  drawnFrom: number,
  focusAt: number,
  canJump: boolean,
  focusPinned = false,
): number {
  return canJump && !focusPinned && focusAt !== -1 && focusAt < drawnFrom ? focusAt : drawnFrom;
}

const DAY_LABEL: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
const DAY_YEAR_LABEL: Intl.DateTimeFormatOptions = { ...DAY_LABEL, year: 'numeric' };

/** "Today", "Yesterday", "Fri 11 Dec", with the year when it isn't this year. */
function dayLabel(at: number, now: number, zone: string): string {
  const days = Math.round((midnight(now) - midnight(at)) / DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return (
    sameYear
      ? dateFormat('day', DAY_LABEL, undefined, zone)
      : dateFormat('day-year', DAY_YEAR_LABEL, undefined, zone)
  ).format(at);
}

/** The short time, with the day before it when it isn't today: "2:05pm", "Yesterday 4:10pm". */
export function whenShort(at: number, now = Date.now(), zone = currentZone()): string {
  const day = dayLabel(at, now, zone);
  const time = resetClock(at, undefined, zone);
  return day === 'Today' ? time : `${day} ${time}`;
}

const full = (at: number, zone: string) =>
  dateFormat('full', { dateStyle: 'full', timeStyle: 'medium' }, undefined, zone).format(at);

export interface RowMeta {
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

const NONE_REPLIED: ReadonlySet<string> = new Set();

type Kind = 'person' | 'agent' | 'other';

function kindOf(m: ChatMessage): Kind {
  const b = m.body;
  if (b.type === 'assistant') return 'agent';
  if (b.type !== 'user') return 'other';
  return b.from ? 'agent' : 'person';
}

/** Each message with what's drawn around it; `replied`: those the person has replied to, which are greyed. */
export function useTranscriptMeta(
  messages: readonly ChatMessage[],
  replied = NONE_REPLIED,
): { message: ChatMessage; meta: RowMeta }[] {
  // Day labels count from today, which moves on at midnight while the chat stays open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => onMidnight(() => setNow(Date.now())), []);
  // Each message's meta, made once per day label: the list changes with every tool event, and
  // formatting every row's dates again each time was the window's main memory climb (ME-218).
  // Keyed by the message itself, so an entry goes with it, and a message changed is new.
  const [made] = useState(() => new WeakMap<ChatMessage, { now: number; zone: string; meta: RowMeta }>());
  return useMemo(() => {
    const zone = currentZone();
    return messages.map((m) => {
      const isReplied = replied.has(m.id);
      const had = made.get(m);
      if (had && had.now === now && had.zone === zone && had.meta.replied === isReplied)
        return { message: m, meta: had.meta };
      const k = kindOf(m);
      const at = m.createdAt;
      const written = writtenAt(m);
      const meta: RowMeta = {
        side: k === 'person' ? 'user' : k,
        title:
          written !== at
            ? `Written ${full(written, zone)}, sent ${resetClock(at, undefined, zone)}`
            : full(at, zone),
        iso: new Date(at).toISOString(),
        time: k === 'other' ? undefined : whenShort(at, now, zone),
        replied: isReplied,
      };
      made.set(m, { now, zone, meta });
      return { message: m, meta };
    });
  }, [messages, replied, now, made]);
}

/**
 * A message with its time beside it. `row`: its id, for the chat to find the row by.
 * `below`: what goes under the message, past its time, and so stays out of the line it's on.
 */
export function TranscriptRow({
  meta,
  row,
  below,
  children,
}: {
  meta: RowMeta;
  row?: string;
  below?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={`msg-row from-${meta.side}${meta.replied ? ' replied' : ''}`} data-row={row}>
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
      {below}
    </div>
  );
}

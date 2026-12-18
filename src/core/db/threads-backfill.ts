// Carries every card and link over into threads (ME-224), once, inside
// migration 031's transaction (at its step line): after the new tables are
// made, before needs_you narrows and the old message_links goes.
//
// Cards (needs_you rows) keep their ids, so what names them still finds them
// (issue_approvals, lead_news). Each goes into its issue's thread; one with no
// issue goes into "Before threads" in the room it was about (one such thread
// per room, and one about no room).

import type Database from 'better-sqlite3';
import { APP_SENDER, issueKey, type IssueRef } from '../../shared/models';
import type { AskPayload, ThreadLinkRole } from '../../shared/threads';
import { randomUUID } from 'node:crypto';

type Db = Database.Database;

export const BEFORE_THREADS = 'Before threads';

/** A finished turn may be filed a little after its task: its task still counts for it. */
const FINISH_SLACK_MS = 60_000;

/**
 * Where a card or link goes: an issue's thread, a room's crew thread (its crew
 * offers), or the room's "Before threads" (null: about no room).
 */
type Where = { issue: IssueRef } | { crew: string } | { room: string | null };

interface OldCard {
  rowid: number;
  id: string;
  agent_id: string;
  kind: string;
  payload_json: string;
  created_at: number;
  resolved_at: number | null;
}

interface OldLink {
  seq: number;
  message_id: string;
  role: 'asks' | 'updates' | 'answers' | 'about' | 'settles';
  decision_id: string | null;
  room_id: string | null;
  created_at: number;
  at: number | null;
}

interface NewLink {
  messageId: string;
  role: ThreadLinkRole;
  threadId?: string;
  askId?: string;
  under?: string;
  at: number;
}

interface Converted {
  where: Where;
  /** The asks it becomes (the first keeps its id); none: it isn't kept. */
  asks: Array<{ payload: AskPayload; resolvedAt: number | null }>;
}

type Json = Record<string, unknown>;

function parse(json: string): Json {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const roomId = (v: unknown): string | undefined => str((v as Json | null | undefined)?.id);

/** An issue as a card or task kept it, its id as issueKey has it: the form issues are kept in. */
function issueOf(v: unknown): IssueRef | undefined {
  const i = v as Json | null | undefined;
  const id = str(i?.id) && issueKey(str(i?.id)!);
  return id ? { id, title: str(i?.title) ?? id, url: str(i?.url) ?? '' } : undefined;
}

export function backfillThreads(db: Db, now = Date.now()): void {
  const agents = new Map(
    (
      db
        .prepare(
          'SELECT id, room_id, role, name, created_at, archived_at FROM agents ORDER BY created_at, rowid',
        )
        .all() as Array<{
        id: string;
        room_id: string | null;
        role: string;
        name: string;
        created_at: number;
        archived_at: number | null;
      }>
    ).map((a) => [a.id, a]),
  );
  /** A removed room's id lingers in old cards and links: a thread about it would show its bare id. */
  const rooms = new Set((db.prepare('SELECT id FROM rooms').all() as Array<{ id: string }>).map((r) => r.id));
  const agentRoom = (agentId: string): string | null => agents.get(agentId)?.room_id ?? null;

  const taskIssue = db.prepare(
    `SELECT issue_json FROM delegations
     WHERE worker_agent_id = ? AND issue_json IS NOT NULL AND created_at <= ?
       AND (finished_at IS NULL OR finished_at >= ?)
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  /** The issue the agent was on at `at`, as its task says. */
  const agentIssue = (agentId: string, at: number): IssueRef | undefined => {
    const row = taskIssue.get(agentId, at, at - FINISH_SLACK_MS) as { issue_json: string } | undefined;
    return row ? issueOf(parse(row.issue_json)) : undefined;
  };
  const agentWhere = (agentId: string, at: number): Where => {
    const issue = agentIssue(agentId, at);
    return issue ? { issue } : { room: agentRoom(agentId) };
  };

  // Threads, made as they're first needed, dated by the earliest thing in them.
  const threads = new Map<string, { id: string; createdAt: number }>();
  const addIssue = db.prepare(
    'INSERT INTO issues (id, title, url) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING',
  );
  const addThread = db.prepare(
    'INSERT INTO threads (id, issue_id, title, room_id, crew, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const thread = (said: Where, at: number): string => {
    const where: Where =
      'crew' in said && !rooms.has(said.crew)
        ? { room: null }
        : 'room' in said && said.room !== null && !rooms.has(said.room)
          ? { room: null }
          : said;
    const key =
      'issue' in where
        ? `issue:${where.issue.id}`
        : 'crew' in where
          ? `crew:${where.crew}`
          : `room:${where.room ?? ''}`;
    const had = threads.get(key);
    if (had) {
      had.createdAt = Math.min(had.createdAt, at);
      return had.id;
    }
    const id = randomUUID();
    if ('issue' in where) {
      addIssue.run(where.issue.id, where.issue.title, where.issue.url);
      addThread.run(id, where.issue.id, null, null, 0, at);
    } else if ('crew' in where) addThread.run(id, null, null, where.crew, 1, at);
    else addThread.run(id, null, BEFORE_THREADS, where.room, 0, at);
    threads.set(key, { id, createdAt: at });
    return id;
  };

  // Cards.
  const cards = db.prepare('SELECT rowid, * FROM needs_you ORDER BY created_at, rowid').all() as OldCard[];
  /** Each card's asks (none: not kept) and where it was. */
  const asksOf = new Map<string, { askIds: string[]; where: Where; at: number }>();
  const setCard = db.prepare(
    'UPDATE needs_you SET kind = ?, payload_json = ?, thread_id = ?, resolved_at = ? WHERE id = ?',
  );
  const addAsk = db.prepare(
    `INSERT INTO needs_you (id, agent_id, kind, payload_json, created_at, resolved_at, thread_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const dropCard = db.prepare('DELETE FROM needs_you WHERE id = ?');
  const asksLinks: NewLink[] = [];

  for (const card of cards) {
    const p = parse(card.payload_json);
    const { where, asks } = convert(card, p);
    const askIds: string[] = [];
    if (asks.length === 0) dropCard.run(card.id);
    else {
      const threadId = thread(where, card.created_at);
      asks.forEach(({ payload, resolvedAt }, i) => {
        const { kind, ...rest } = payload;
        const json = JSON.stringify(rest);
        if (i === 0) {
          setCard.run(kind, json, threadId, resolvedAt, card.id);
          askIds.push(card.id);
        } else {
          const id = randomUUID();
          addAsk.run(id, card.agent_id, kind, json, card.created_at, resolvedAt, threadId);
          askIds.push(id);
        }
      });
      // An ask_papa question's card in the majordomo's chat asked it.
      const messageId = card.kind === 'question' ? str(p.messageId) : undefined;
      if (messageId) asksLinks.push({ messageId, role: 'asks', askId: card.id, at: card.created_at });
    }
    asksOf.set(card.id, { askIds, where, at: card.created_at });
  }

  function convert(card: OldCard, p: Json): Converted {
    const closedNow = card.resolved_at ?? now;
    const answer = str(p.answer);
    const options = Array.isArray(p.options)
      ? (p.options.filter((o) => typeof o === 'string') as string[])
      : [];
    const question = (
      text: string,
      extra: Partial<Extract<AskPayload, { kind: 'question' }>> = {},
    ): AskPayload => ({
      kind: 'question',
      question: text,
      ...(options.length ? { options } : {}),
      ...extra,
      ...(answer ? { answer } : {}),
    });
    switch (card.kind) {
      case 'decision': {
        const issue = issueOf(p.issue);
        const room = p.room as Json | null | undefined;
        const id = roomId(room);
        const settle =
          id !== undefined
            ? {
                room: { id, name: str(room?.name) ?? id },
                ...(issue ? { issue } : {}),
                ...(str(p.handOut) ? { handOut: str(p.handOut) } : {}),
                ...(str(p.queuedId) ? { queuedId: str(p.queuedId) } : {}),
                ...(p.plan === true ? { plan: true as const } : {}),
              }
            : undefined;
        return {
          where: issue ? { issue } : { room: id ?? null },
          asks: [
            {
              payload: question(str(p.question) ?? '', settle ? { settle } : {}),
              resolvedAt: card.resolved_at,
            },
          ],
        };
      }
      case 'question': {
        const issue = Array.isArray(p.issues) ? issueOf(p.issues[0]) : undefined;
        const room = Array.isArray(p.rooms) ? roomId(p.rooms[0]) : undefined;
        const where: Where = issue ? { issue } : room ? { room } : agentWhere(card.agent_id, card.created_at);
        return { where, asks: [{ payload: question(str(p.question) ?? ''), resolvedAt: card.resolved_at }] };
      }
      case 'permission': {
        const { messageId: _m, ...rest } = p;
        return {
          where: agentWhere(card.agent_id, card.created_at),
          asks: [{ payload: { ...rest, kind: 'permission' } as AskPayload, resolvedAt: card.resolved_at }],
        };
      }
      case 'crew': {
        const agentIds = Array.isArray(p.agentIds)
          ? (p.agentIds.filter((a) => typeof a === 'string') as string[])
          : [];
        // A crew thread needs its room: with none known, or it removed, it's kept
        // before threads, and closed if the room's gone (nobody's left to keep or archive).
        const room = roomId(p.room) ?? agentRoom(card.agent_id);
        const gone = room !== undefined && room !== null && !rooms.has(room);
        return {
          where: room ? { crew: room } : { room: null },
          asks: [
            {
              payload: { kind: 'crew', agentIds, ...(p.kept === true ? { kept: true } : {}) },
              resolvedAt: gone ? closedNow : card.resolved_at,
            },
          ],
        };
      }
      case 'done': {
        // Each line it left to the person is a question of its own, from that agent.
        const lines = (str(p.asks) ?? '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        return {
          where: agentWhere(card.agent_id, card.created_at),
          asks: lines.map((l) => ({
            payload: { kind: 'question', question: l },
            resolvedAt: card.resolved_at,
          })),
        };
      }
      case 'error':
        // Errors are worked out from the chats now: an old one is kept, closed.
        return {
          where: { room: agentRoom(card.agent_id) },
          asks: [{ payload: { kind: 'question', question: str(p.message) ?? '' }, resolvedAt: closedNow }],
        };
      default: {
        // Kinds long gone (tidy, plans): kept, closed, as what they said.
        const text = str(p.question) ?? str(p.task) ?? str(p.message) ?? str(p.summary) ?? card.kind;
        return {
          where: { room: agentRoom(card.agent_id) },
          asks: [{ payload: { kind: 'question', question: text }, resolvedAt: closedNow }],
        };
      }
    }
  }

  // Links, in the order they were made.
  const oldLinks = db
    .prepare(
      `SELECT l.seq, l.message_id, l.role, l.decision_id, l.room_id, l.created_at,
         COALESCE(json_extract(CASE WHEN json_valid(m.body_json) THEN m.body_json END, '$.queuedAt'), m.created_at) AS at
       FROM message_links l LEFT JOIN messages m ON m.id = l.message_id
       ORDER BY l.seq`,
    )
    .all() as OldLink[];
  const links: NewLink[] = [...asksLinks];
  for (const l of oldLinks) {
    // The person's answer to an ask_papa question was that question's row: it's kept on the ask.
    if (asksOf.has(l.message_id)) continue;
    const at = l.at ?? l.created_at;
    const card = l.decision_id ? asksOf.get(l.decision_id) : undefined;
    if (l.role === 'about') {
      const where: Where = card ? card.where : { room: l.room_id };
      links.push({ messageId: l.message_id, role: 'in', threadId: thread(where, at), at });
    } else
      for (const askId of card?.askIds ?? [])
        links.push({ messageId: l.message_id, role: l.role, askId, at });
  }

  // Agents' reports to the majordomo: under the message of the turn that read
  // them, when that message is in a thread (it asked something); else in the
  // thread of what the agent was on.
  const asked = new Set(
    links.filter((l) => l.role === 'asks' || l.role === 'updates').map((l) => l.messageId),
  );
  const working = db.prepare(
    `SELECT 1 FROM delegations WHERE worker_agent_id = ? AND created_at <= ?
       AND (finished_at IS NULL OR finished_at >= ?) LIMIT 1`,
  );
  /**
   * Reports from before their senders' ids were kept (Dec 8) name them only, as
   * the chat joined them ("Pip", "Pip & Moss"): the first. Names came round
   * again, and two agents of one name could be about at once, so it's the one
   * agent of that name there then (as migration 016 matched them), else the one
   * of those with a task under way. Anyone else, or no one: undefined.
   */
  const namedSender = (from: unknown, at: number): string | undefined => {
    const first = str(from)
      ?.split(/, | & /)[0]
      ?.trim()
      .toLowerCase();
    if (!first) return undefined;
    const there = [...agents.values()].filter(
      (a) =>
        a.role !== 'lead' &&
        a.name.toLowerCase() === first &&
        a.created_at <= at &&
        (a.archived_at === null || a.archived_at >= at),
    );
    const on = there.length > 1 ? there.filter((a) => working.get(a.id, at, at - FINISH_SLACK_MS)) : there;
    return on.length === 1 ? on[0]!.id : undefined;
  };
  const reports: NewLink[] = [];
  for (const lead of [...agents.values()].filter((a) => a.role === 'lead')) {
    const chat = db
      .prepare('SELECT id, body_json, created_at FROM messages WHERE agent_id = ? ORDER BY created_at, rowid')
      .all(lead.id) as Array<{ id: string; body_json: string; created_at: number }>;
    const bodies = chat.map((m) => parse(m.body_json));
    chat.forEach((m, i) => {
      const b = bodies[i] as Json;
      if (b.type !== 'user') return;
      const from = Array.isArray(b.fromAgentIds) ? str(b.fromAgentIds[0]) : namedSender(b.from, m.created_at);
      // The person's own words, and the app's (it isn't an agent); an agent's report whose
      // sender can't be told for certain is no room's, not someone's it may not be.
      if (!from && (str(b.from) === undefined || b.from === APP_SENDER)) return;
      const at = typeof b.queuedAt === 'number' ? b.queuedAt : m.created_at;
      let under: string | undefined;
      for (let j = i + 1; j < chat.length; j++) {
        const t = (bodies[j] as Json).type;
        if (t === 'assistant' && asked.has((chat[j] as { id: string }).id)) {
          under = (chat[j] as { id: string }).id;
          break;
        }
        if (t === 'turn_end') break;
      }
      reports.push(
        under
          ? { messageId: m.id, role: 'details', under, at }
          : {
              messageId: m.id,
              role: 'in',
              threadId: thread(from ? agentWhere(from, m.created_at) : { room: null }, at),
              at,
            },
      );
    });
  }
  reports.sort((a, b) => a.at - b.at);

  const addLink = db.prepare(
    `INSERT INTO message_links_new (message_id, role, thread_id, ask_id, under, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  // Old links that come out the same (two cards of one issue, say) are one link, the first:
  // as message_links_once keys it. Anything else the table refuses is a link that would be
  // lost, so it stops the migration, rolled back, and the old links stay as they were.
  const once = new Set<string>();
  for (const l of [...links, ...reports]) {
    const key = JSON.stringify([l.messageId, l.role, l.threadId ?? '', l.askId ?? '', l.under ?? '']);
    if (once.has(key)) continue;
    once.add(key);
    try {
      addLink.run(l.messageId, l.role, l.threadId ?? null, l.askId ?? null, l.under ?? null, l.at);
    } catch (err) {
      throw new Error(
        `Message ${l.messageId}'s ${l.role} link to ${l.threadId ?? l.askId ?? l.under} can't be carried over: ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  const dated = db.prepare('UPDATE threads SET created_at = ? WHERE id = ?');
  for (const t of threads.values()) dated.run(t.createdAt, t.id);
}

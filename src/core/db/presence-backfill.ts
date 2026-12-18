// The person's presence from before the app kept it (person_time), once,
// inside migration 032's transaction (at its step line). Under model D an
// agent's run bills only while the person is present (spans.ts deskTime), so
// without this, runs from before then that weren't logged yet would bill
// nothing. Their messages are what's known of them then: each is a moment
// they were present, which deskTime joins as it does any input (IDLE_MS). The
// December correction worked their time out the same way.

import type Database from 'better-sqlite3';
import type { ChatMessage } from '../../shared/models';
import { isPersons, writtenAt } from '../../shared/replied';

type Db = Database.Database;

export function backfillPresence(db: Db): void {
  const began =
    (db.prepare('SELECT MIN(start_at) FROM person_time').pluck().get() as number | null) ?? Infinity;
  const rows = db
    .prepare("SELECT id, agent_id, role, body_json, created_at FROM messages WHERE role = 'user'")
    .all() as Array<{ id: string; agent_id: string; role: 'user'; body_json: string; created_at: number }>;
  // A moment, as an input is: present on no issue ('loose'), so it claims no minute itself.
  const add = db.prepare("INSERT INTO person_time (start_at, end_at, place) VALUES (?, ?, 'loose')");
  for (const r of rows) {
    let body: ChatMessage['body'];
    try {
      body = JSON.parse(r.body_json) as ChatMessage['body'];
    } catch {
      continue; // A torn row tells nothing.
    }
    const m: ChatMessage = { id: r.id, agentId: r.agent_id, role: r.role, body, createdAt: r.created_at };
    const at = writtenAt(m);
    if (isPersons(m) && at < began) add.run(at, at);
  }
}

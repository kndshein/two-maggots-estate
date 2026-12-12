// How chat names who a message is from, in the app's core (the stored `from`) and
// in the renderer (the label it builds from the senders' agents and rooms).

/** Joins names the way chat shows them: "Pip", "Pip & Moss", "Pip, Moss & Wren". */
export function senders(names: string[]): string {
  const unique = [...new Set(names)];
  if (unique.length <= 1) return unique[0] ?? 'An agent';
  return `${unique.slice(0, -1).join(', ')} & ${unique.at(-1)}`;
}

/**
 * The label for a message from agents: each name with its room, as they are now
 * (so renaming a room renames it here too). Agents in one room share it:
 * "Pip & Moss · garden"; in different rooms each has its own: "Pip · garden & Moss · shed".
 * Falls back to `from`, as stored, when there are no ids (the app, the majordomo,
 * older messages) or an agent isn't known any more (archived). A message from
 * no agent about rooms (the app's, `roomIds`) adds those it still finds:
 * "Two Maggots Estate · garden".
 */
export function senderLabel(
  from: string,
  agentIds: string[] | undefined,
  agents: Array<{ id: string; name: string; roomId: string | null }>,
  rooms: Array<{ id: string; name: string }>,
  roomIds?: string[],
): string {
  if (!agentIds?.length) {
    const named = (roomIds ?? []).flatMap((id) => rooms.find((r) => r.id === id)?.name ?? []);
    return named.length ? `${from} · ${senders(named)}` : from;
  }
  const who = agentIds.map((id) => agents.find((a) => a.id === id));
  if (who.some((a) => !a)) return from;
  const found = who as Array<{ id: string; name: string; roomId: string | null }>;
  const roomOf = (a: { roomId: string | null }) => rooms.find((r) => r.id === a.roomId)?.name;
  const roomNames = new Set(found.map(roomOf));
  if (roomNames.size === 1) {
    const [room] = roomNames;
    const names = senders(found.map((a) => a.name));
    return room ? `${names} · ${room}` : names;
  }
  return senders(found.map((a) => (roomOf(a) ? `${a.name} · ${roomOf(a)}` : a.name)));
}

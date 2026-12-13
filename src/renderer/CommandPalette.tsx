import { useEffect, useMemo, useRef, useState } from 'react';
import { freshSession } from './chat/agent-actions';
import { matches } from './palette-match';
import { useAgents } from './store/agents';
import { attempt, useAppState } from './store/app';
import { estate } from './estate';
import type { IssueRef } from '../shared/models';
import { useRooms } from './store/rooms';
import { useView } from './store/view';
import { canCheck, checkForUpdate, restartToUpdate } from './update-actions';

interface Command {
  label: string;
  hint?: string;
  run(): void;
}

/**
 * Ctrl+K: jump to an agent or a panel, add a room or an agent, start the
 * Majordomo fresh, time UAT on an issue, or update the app.
 */
export function CommandPalette() {
  const open = useView((s) => s.palette);
  const setPalette = useView((s) => s.setPalette);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(!useView.getState().palette);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPalette]);

  return open ? <Palette onClose={() => setPalette(false)} /> : null;
}

function Palette({ onClose }: { onClose: () => void }) {
  const agents = useAgents((s) => s.agents);
  const select = useAgents((s) => s.select);
  const rooms = useRooms((s) => s.rooms);
  const updateReady = useAppState((s) => s.update?.state === 'ready');
  const updateCheckable = useAppState((s) => canCheck(s.update));
  const uat = useAppState((s) => s.uat);
  const { show, showRoom, add } = useView.getState();
  const [query, setQuery] = useState(() => useView.getState().paletteQuery);
  const [issues, setIssues] = useState<IssueRef[]>([]);
  useEffect(() => {
    void attempt(() => estate.invoke('time.issues', {})).then((list) => list && setIssues(list));
  }, []);
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);

  const commands = useMemo<Command[]>(() => {
    const roomName = (id: string | null) => rooms.find((r) => r.id === id)?.name;
    const lead = agents.filter((a) => a.role === 'lead');
    const workers = agents.filter((a) => a.role !== 'lead');
    return [
      ...[...lead, ...workers].map((a) => ({
        label: a.name,
        hint: a.role === 'lead' ? 'Majordomo' : roomName(a.roomId),
        run: () => select(a.id),
      })),
      ...lead.map((a) => ({
        label: `New ${a.name} session`,
        hint: 'Action',
        run: () => {
          select(a.id);
          void freshSession(a);
        },
      })),
      { label: 'Needs you', hint: 'Panel', run: () => show('needs-you') },
      { label: 'Time', hint: 'Panel', run: () => show('time') },
      { label: 'Settings', hint: 'Panel · Ctrl+,', run: () => show('settings') },
      // Settings shows how the check and download go.
      ...(updateCheckable
        ? [
            {
              label: 'Update now',
              hint: 'Action',
              run: () => {
                show('settings');
                void checkForUpdate();
              },
            },
          ]
        : []),
      ...(updateReady
        ? [{ label: 'Restart to update', hint: 'Action', run: () => void restartToUpdate() }]
        : []),
      // Before Stop: a card that opens this on "Time UAT" means to time an issue, so Enter shouldn't stop the timer.
      ...issues
        .filter((i) => i.id !== uat?.issue.id)
        .map((i) => ({
          label: `Time UAT on ${i.id} ${i.title}`,
          hint: 'Action',
          run: () => void attempt(() => estate.invoke('time.uatStart', { issueId: i.id })),
        })),
      ...(uat
        ? [
            {
              label: `Stop UAT timer on ${uat.issue.id}`,
              hint: 'Action',
              run: () => void attempt(() => estate.invoke('time.uatStop', {})),
            },
          ]
        : []),
      ...rooms.map((r) => ({ label: r.name, hint: 'Room page', run: () => showRoom(r.id) })),
      { label: 'Add a room', hint: 'Action', run: () => add({ kind: 'room' }) },
      ...rooms.map((r) => ({
        label: `Add an agent to ${r.name}`,
        hint: 'Action',
        run: () => {
          show(null);
          add({ kind: 'agent', roomId: r.id });
        },
      })),
    ];
  }, [agents, rooms, updateReady, updateCheckable, uat, issues, select, show, showRoom, add]);

  const shown = commands.filter((c) => matches(`${c.label} ${c.hint ?? ''}`, query));
  const current = Math.min(at, Math.max(0, shown.length - 1));

  useEffect(() => {
    list.current?.children[current]?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  // Esc closes it wherever focus is, before the chat's Esc-to-interrupt hears it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-label="Command palette"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          value={query}
          placeholder="Jump to an agent, or add a room or agent…"
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') setAt((current + 1) % Math.max(1, shown.length));
            else if (e.key === 'ArrowUp') setAt((current - 1 + shown.length) % Math.max(1, shown.length));
            else if (e.key === 'Enter') run(shown[current]);
            else return;
            e.preventDefault();
          }}
        />
        <ul ref={list} role="listbox">
          {shown.length === 0 && <li className="palette-empty">Nothing matches.</li>}
          {shown.map((c, i) => (
            <li
              key={i}
              role="option"
              aria-selected={i === current}
              className={i === current ? 'on' : ''}
              onMouseEnter={() => setAt(i)}
              onClick={() => run(c)}
            >
              <span>{c.label}</span>
              {c.hint && <span className="palette-hint">{c.hint}</span>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

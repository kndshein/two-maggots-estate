// The form on a room's card that adds an agent to the room, on an engine that's logged in.

import { useState } from 'react';
import type { EngineId } from '../../shared/agent-events';
import type { Room } from '../../shared/models';
import { estate } from '../estate';
import { useAgents } from '../store/agents';
import { attempt, useAppState } from '../store/app';

export function NewAgentForm({ room, onDone }: { room: Room; onDone: () => void }) {
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [engine, setEngine] = useState<EngineId>('claude');
  const logins = useAppState((s) => s.logins);
  const select = useAgents((s) => s.select);

  const create = async () => {
    const agent = await attempt(() =>
      estate.invoke('agents.create', {
        roomId: room.id,
        name: name.trim(),
        model: model.trim() || undefined,
        engine: engine as 'claude' | 'antigravity',
      }),
    );
    if (agent) {
      select(agent.id);
      onDone();
    }
  };

  return (
    <form
      className="new-agent"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) void create();
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Agent name"
        maxLength={80}
      />
      {logins.length > 1 && (
        <select
          className="engine-select"
          value={engine}
          onChange={(e) => setEngine(e.target.value as EngineId)}
          aria-label="Engine"
        >
          {logins.map((l) => (
            <option key={l.engine} value={l.engine} disabled={!l.ok} title={l.detail}>
              {l.displayName}
              {l.ok ? '' : ' (not ready)'}
            </option>
          ))}
        </select>
      )}
      <input
        value={model}
        onChange={(e) => setModel(e.target.value)}
        placeholder={
          engine === 'antigravity' ? 'Model (optional, like gemini-4-hydrogen)' : 'Model (optional)'
        }
        maxLength={100}
      />
      <div className="new-agent-actions">
        <button type="button" className="link" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="btn primary small" disabled={!name.trim()}>
          Add agent
        </button>
      </div>
    </form>
  );
}

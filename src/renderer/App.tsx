import { useEffect } from 'react';
import { ChatView } from './chat/ChatView';
import { Sidebar } from './rooms/Sidebar';
import { StatusBar } from './StatusBar';
import { useAgents } from './store/agents';
import { useAppState } from './store/app';
import { connect } from './store/bridge';
import { useRooms } from './store/rooms';

function Toast() {
  const error = useAppState((s) => s.error);
  const showError = useAppState((s) => s.showError);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => showError(null), 8000);
    return () => clearTimeout(t);
  }, [error, showError]);
  if (!error) return null;
  return (
    <div className="toast" role="alert">
      <span>{error}</span>
      <button className="icon" aria-label="Dismiss" onClick={() => showError(null)}>
        ×
      </button>
    </div>
  );
}

function Main() {
  const agent = useAgents((s) => s.agents.find((a) => a.id === s.selectedId));
  const hasRooms = useRooms((s) => s.rooms.length > 0);
  const hasAgents = useAgents((s) => s.agents.length > 0);

  if (agent) return <ChatView key={agent.id} agent={agent} />;
  return (
    <section className="main-empty">
      <div className="empty">
        {!hasRooms && <p>Add a room to get started.</p>}
        {hasRooms && !hasAgents && <p>Add an agent to a room, then say hello.</p>}
        {hasRooms && hasAgents && <p>Pick an agent to chat.</p>}
      </div>
    </section>
  );
}

export function App() {
  useEffect(() => connect(), []);

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        <Main />
      </main>
      <StatusBar />
      <Toast />
    </div>
  );
}

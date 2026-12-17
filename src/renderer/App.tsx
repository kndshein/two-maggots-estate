import { useEffect, useState } from 'react';
import { ChatView } from './chat/ChatView';
import { CommandPalette } from './CommandPalette';
import { RoomPage } from './rooms/RoomPage';
import { Sidebar } from './rooms/Sidebar';
import { StatusBar } from './StatusBar';
import { useAgents } from './store/agents';
import { attempt, useAppState } from './store/app';
import { connect } from './store/bridge';
import { useRooms } from './store/rooms';
import { estate } from './estate';
import { NeedsYouView } from './needs-you/NeedsYouView';
import { Icon } from './icons';
import { SettingsView } from './settings/SettingsView';
import { useNeedsYouCount } from './store/needs-you';
import { useView } from './store/view';
import { ThreadView } from './threads/ThreadView';
import { TimeView } from './TimeView';
import { AwayBar } from './TimeAway';
import { HoldBar } from './HoldBar';

/** A red disc with the count, for the taskbar overlay. */
function badgeImage(count: number): string | null {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#b9493c';
  g.beginPath();
  g.arc(16, 16, 15, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#fff8e8';
  g.font = 'bold 20px Segoe UI, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(count > 9 ? '9+' : String(count), 16, 17);
  return c.toDataURL('image/png');
}

/** How often, at most, main hears the person is using the window: plenty for a ten-minute idle rule. */
const ACTIVITY_EVERY_MS = 30_000;

/** Tells main the person is using the window (for the time kept per issue). */
function useActivity() {
  useEffect(() => {
    let last = 0;
    const on = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_EVERY_MS || !document.hasFocus()) return;
      last = now;
      void estate.invoke('ui.activity', {}).catch(() => undefined);
    };
    const events = ['keydown', 'pointerdown', 'pointermove', 'wheel'] as const;
    for (const e of events) window.addEventListener(e, on, { passive: true });
    return () => {
      for (const e of events) window.removeEventListener(e, on);
    };
  }, []);
}

/** Tells main what the person is looking at, and keeps the taskbar badge current. */
function useNeedsYouSync() {
  const selectedId = useAgents((s) => s.selectedId);
  const panel = useView((s) => s.panel);
  const roomId = useView((s) => s.roomId);
  const threadId = useView((s) => s.threadId);
  const count = useNeedsYouCount();
  const [focused, setFocused] = useState(document.hasFocus());

  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener('focus', on);
    window.addEventListener('blur', off);
    return () => {
      window.removeEventListener('focus', on);
      window.removeEventListener('blur', off);
    };
  }, []);

  useEffect(() => {
    void estate
      .invoke('ui.viewing', { agentId: panel ? null : selectedId, panel, roomId, threadId, focused })
      .catch(() => undefined);
  }, [selectedId, panel, roomId, threadId, focused]);

  useEffect(() => {
    void estate
      .invoke('ui.setBadge', { count, image: count ? badgeImage(count) : null })
      .catch(() => undefined);
  }, [count]);
}

/** Ctrl+, opens Settings, as in most apps; Ctrl+B collapses or opens the sidebar, as in editors. */
function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      const view = useView.getState();
      if (e.key === ',') {
        e.preventDefault();
        view.show('settings');
      } else if (
        e.key.toLowerCase() === 'b' &&
        !(e.target instanceof Element && e.target.closest('.xterm'))
      ) {
        // Not in a terminal, where Ctrl+B is the shell's.
        e.preventDefault();
        view.setCollapsed(!view.collapsed);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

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
        <Icon name="close" />
      </button>
    </div>
  );
}

function Main() {
  const panel = useView((s) => s.panel);
  const roomId = useView((s) => s.roomId);
  const agent = useAgents((s) => s.agents.find((a) => a.id === s.selectedId));
  const hasRooms = useRooms((s) => s.rooms.length > 0);
  const hasAgents = useAgents((s) => s.agents.length > 0);

  if (panel === 'needs-you') return <NeedsYouView />;
  if (panel === 'time') return <TimeView />;
  if (panel === 'settings') return <SettingsView />;
  if (panel === 'room' && roomId) return <RoomPage key={roomId} roomId={roomId} />;
  if (panel === 'thread') return <ThreadView />;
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

/**
 * Minimise, maximise and close, over the top right: the window has no title
 * bar, and these are smaller than Windows' own.
 */
function WindowButtons() {
  const button = (name: 'minimize' | 'maximize' | 'close', label: string) => (
    <button
      className={name === 'close' ? 'window-close' : undefined}
      title={label}
      aria-label={label}
      onClick={() => void attempt(() => estate.invoke(`window.${name}`, {}))}
    >
      <Icon name={name} />
    </button>
  );
  return (
    <div className="window-btns">
      {button('minimize', 'Minimise')}
      {button('maximize', 'Maximise')}
      {button('close', 'Close')}
    </div>
  );
}

export function App() {
  useEffect(() => connect(), []);
  useNeedsYouSync();
  useActivity();
  useShortcuts();
  const collapsed = useView((s) => s.collapsed);
  const hold = useAppState((s) => s.hold);

  return (
    <div className={collapsed ? 'app collapsed' : 'app'}>
      <Sidebar />
      <main className="main">
        <Main />
      </main>
      {/* Nothing can be counted on hold, so the time-away bar gives way. */}
      {hold ? <HoldBar hold={hold} /> : <AwayBar />}
      <StatusBar />
      <Toast />
      <CommandPalette />
      <WindowButtons />
    </div>
  );
}

// The Terminal tab: the agent's real CLI (for Claude, `claude --resume`) in
// xterm, running in its folder. Opening it hands the session over from chat.

import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef } from 'react';
import type { Agent } from '../../shared/models';
import { attempt } from '../store/app';
import { estate } from '../estate';

const FONT_SIZE = 13;

export function TerminalView({ agent }: { agent: Agent }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      fontSize: FONT_SIZE,
      fontFamily: getComputedStyle(document.body).getPropertyValue('--mono') || 'monospace',
      cursorBlink: true,
      theme: { background: '#1e1611', foreground: '#f6ecd6', cursor: '#e0a73a' },
    });
    const fitter = new FitAddon();
    term.loadAddon(fitter);
    term.open(el);
    fitter.fit();
    const size = { cols: term.cols, rows: term.rows };
    let id: string | null = null;
    let off: (() => void) | null = null;
    let disposed = false;

    void attempt(async () => {
      const opened = await estate.invoke('terminal.open', { agentId: agent.id, ...size });
      if (disposed) return;
      id = opened.id;
      off = estate.onTerminalData(opened.id, (data) => term.write(data));
      // Output may have arrived before we were listening: redraw from what main kept.
      const again = await estate.invoke('terminal.open', { agentId: agent.id, ...size });
      if (disposed) return;
      term.reset();
      term.write(again.backlog);
      term.focus();
    });

    const input = term.onData((data) => {
      if (id) void estate.invoke('terminal.write', { id, data }).catch(() => undefined);
    });
    const ro = new ResizeObserver(() => {
      const before = { cols: term.cols, rows: term.rows };
      fitter.fit();
      if (term.cols === before.cols && term.rows === before.rows) return;
      if (id)
        void estate
          .invoke('terminal.resize', { id, cols: term.cols, rows: term.rows })
          .catch(() => undefined);
    });
    ro.observe(el);

    // Switching tabs keeps the terminal running; only "Close terminal" ends it.
    return () => {
      disposed = true;
      ro.disconnect();
      input.dispose();
      off?.();
      term.dispose();
    };
  }, [agent.id]);

  return <div className="terminal" ref={host} />;
}

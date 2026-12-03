import { useState } from 'react';
import type { MessageBody } from '../../shared/models';
import { editDiff, formatDuration, toolTarget } from './tool-format';

type ToolBody = Extract<MessageBody, { type: 'tool' }>;

function DiffView({ parts }: { parts: { old: string; new: string }[] }) {
  return (
    <div className="diff">
      {parts.map((p, i) => (
        <div key={i} className="diff-hunk">
          {p.old &&
            p.old.split('\n').map((l, j) => (
              <div key={`o${j}`} className="diff-del">
                - {l}
              </div>
            ))}
          {p.new.split('\n').map((l, j) => (
            <div key={`n${j}`} className="diff-add">
              + {l}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ToolCard({ body }: { body: ToolBody }) {
  const [open, setOpen] = useState(false);
  const running = body.ok === undefined;
  const state = running ? 'running' : body.ok ? 'ok' : 'failed';
  const duration = body.endedAt ? formatDuration(body.endedAt - body.startedAt) : '';
  const diff = open ? editDiff(body.tool, body.input) : null;

  return (
    <div className={`tool-card tool-${state}`}>
      <button className="tool-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="tool-caret">{open ? '▾' : '▸'}</span>
        <span className="tool-name">{body.tool}</span>
        <span className="tool-target">{toolTarget(body.tool, body.input)}</span>
        <span className="tool-meta">
          {running ? 'running…' : state === 'failed' ? `failed ${duration}` : duration}
        </span>
      </button>
      {open && (
        <div className="tool-detail">
          {diff ? <DiffView parts={diff} /> : <pre>{JSON.stringify(body.input, null, 2)}</pre>}
          {body.summary && (
            <>
              <div className="tool-detail-label">Output</div>
              <pre>{body.summary}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

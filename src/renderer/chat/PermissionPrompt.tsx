import { useEffect, useState } from 'react';
import type { PermissionContext } from '../../shared/models';
import type { Question } from '../../shared/questions';
import { toolFile } from '../../shared/tool-input';
import { attempt } from '../store/app';
import type { PendingPermission } from '../store/chat';
import { estate } from '../estate';
import { describePermission } from './permission-format';
import { QuestionForm } from './QuestionForm';
import { DiffView } from './ToolCard';

/**
 * An agent's questions (AskUserQuestion): answered, or skipped (denied). With
 * `lateId`, their Needs-you item, the agent waits on them no more: the answer
 * goes to it as a message, and skipping only drops them.
 */
function QuestionPrompt({
  p,
  questions,
  lateId,
}: {
  p: PendingPermission;
  questions: Question[];
  lateId?: string;
}) {
  return (
    <QuestionForm
      questions={questions}
      onAnswer={(answers) =>
        attempt(() => estate.invoke('permissions.answer', { requestId: p.requestId, answers }))
      }
      onSkip={() =>
        attempt(() =>
          lateId
            ? estate.invoke('needsYou.dismiss', { id: lateId })
            : estate.invoke('permissions.respond', {
                requestId: p.requestId,
                decision: { behavior: 'deny', message: 'The person skipped the question.' },
              }),
        )
      }
      note={lateId && 'Its turn has ended since, so your answer goes to it as a message.'}
    />
  );
}

export function PermissionPrompt({ p, lateId }: { p: PendingPermission; lateId?: string }) {
  if (p.questions) return <QuestionPrompt p={p} questions={p.questions} lateId={lateId} />;
  return <ToolPrompt p={p} />;
}

function ToolPrompt({ p }: { p: PendingPermission }) {
  const [busy, setBusy] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  // Undefined while main is asked; null if it couldn't say.
  const [ctx, setCtx] = useState<PermissionContext | null | undefined>(undefined);

  // Where it would act: main knows the agent's folder and whether the file exists.
  useEffect(() => {
    let current = true;
    void estate
      .invoke('permissions.context', { requestId: p.requestId })
      .then((c) => current && setCtx(c))
      .catch(() => current && setCtx(null));
    return () => {
      current = false;
    };
  }, [p.requestId]);

  const respond = async (allow: boolean) => {
    setBusy(true);
    await attempt(() =>
      estate.invoke('permissions.respond', {
        requestId: p.requestId,
        decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'The person denied this.' },
      }),
    );
    setBusy(false);
  };

  const view = describePermission(p.tool, p.input, ctx);
  const body = view.body;
  return (
    <div className="permission" role="group" aria-label={`Permission request for ${p.tool}`}>
      <div className="permission-title">
        <strong>{view.summary}</strong>
        <span className="permission-tool">{p.tool}</span>
      </div>
      {p.title && p.title !== p.tool && <p className="permission-desc">{p.title}</p>}
      {p.reason && (
        <p className="permission-desc permission-reason">
          <span className="muted">Why it asks:</span> {p.reason}
        </p>
      )}
      {p.plan && (
        <p className="permission-note">It asks to go ahead with its plan. Only you can approve a plan.</p>
      )}
      {view.flags.length > 0 && (
        <ul className="permission-flags">
          {view.flags.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      {body.kind === 'diff' && <DiffView parts={body.parts} file={toolFile(p.input)} />}
      {body.kind === 'command' && (
        <>
          {body.description && (
            <p className="permission-desc">
              <span className="muted">The agent says:</span> {body.description}
            </p>
          )}
          <pre className="permission-command">{body.command}</pre>
          <p className="permission-note">
            Flags are a quick check that can miss things: no flag doesn&apos;t mean it&apos;s safe. Read the
            command.
          </p>
        </>
      )}
      {body.kind === 'text' && (
        <p className="permission-desc">
          {body.label}: <code>{body.text}</code>
        </p>
      )}
      {(body.kind === 'raw' || showRaw) && <pre>{JSON.stringify(p.input, null, 2)}</pre>}
      {body.kind !== 'raw' && (
        <button className="link" onClick={() => setShowRaw(!showRaw)}>
          {showRaw ? 'Hide the full request' : 'Show the full request'}
        </button>
      )}
      <div className="permission-actions">
        <button className="btn allow" disabled={busy} onClick={() => void respond(true)}>
          Allow
        </button>
        <button className="btn deny" disabled={busy} onClick={() => void respond(false)}>
          Deny
        </button>
      </div>
    </div>
  );
}

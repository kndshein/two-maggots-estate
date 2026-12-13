import { useEffect, useState } from 'react';
import { midnight } from '../shared/days';
import { TOKEN_USE_KEEP_DAYS, type TokenReport, type TokenTotals } from '../shared/models';
import { attempt } from './store/app';
import { estate } from './estate';
import { ENGINE_LABEL } from './status';
import { lab } from './lab/flags';

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function Count({ n }: { n: number }) {
  return (
    <td className="num" title={n.toLocaleString()}>
      {n ? compact.format(n) : '—'}
    </td>
  );
}

function Row({ label, t, strong }: { label: string; t: TokenTotals; strong?: boolean }) {
  return (
    <tr className={strong ? 'token-total' : undefined}>
      <td>{label}</td>
      <Count n={t.cacheRead} />
      <Count n={t.cacheWrite} />
      <Count n={t.input} />
      <Count n={t.output} />
      <td className="num">{t.compactions || '—'}</td>
    </tr>
  );
}

function Period({ title, report, when }: { title: string; report: TokenReport; when: 'today' | 'week' }) {
  const used = (t: TokenTotals) => t.input + t.cacheRead + t.cacheWrite + t.output;
  const agents = report.agents
    .filter((a) => used(a[when]) + a[when].compactions)
    // The majordomo first, then the most used in this stretch.
    .sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead') || used(b[when]) - used(a[when]));
  return (
    <>
      <h4>{title}</h4>
      {agents.length === 0 ? (
        <p className="muted">None yet.</p>
      ) : (
        <table className="time-table token-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Cache reads</th>
              <th>Cache writes</th>
              <th>Input</th>
              <th>Output</th>
              <th>Compactions</th>
            </tr>
          </thead>
          <tbody>
            <Row label="All agents" t={report[when]} strong />
            {agents.map((a) => (
              <Row
                key={`${a.agentId}-${a.engine}`}
                label={`${a.role === 'lead' ? 'Majordomo' : (a.name ?? '(agent in a removed room)')}${a.engine === 'claude' ? '' : ` · ${ENGINE_LABEL[a.engine]}`}`}
                t={a[when]}
              />
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The Time tab's tokens: what agents used today and in the last 7 days, as their engines reported it. */
export function TokenUse() {
  const [report, setReport] = useState<TokenReport | null>(null);
  useEffect(() => {
    let current = true;
    const load = () =>
      void attempt(() => estate.invoke('tokens.report', {})).then((r) => r && current && setReport(r));
    load();
    // Each turn that ends adds to it, and at midnight today starts again.
    const off = estate.onEvent((e) => {
      if (e.type === 'agent-event' && e.event.kind === 'tokens') load();
    });
    let timer: ReturnType<typeof setTimeout>;
    const atMidnight = () => {
      const now = Date.now();
      timer = setTimeout(
        () => {
          load();
          atMidnight();
        },
        midnight(now, 1) - now,
      );
    };
    atMidnight();
    return () => {
      current = false;
      off();
      clearTimeout(timer);
    };
  }, []);

  return (
    <>
      <h3>Tokens</h3>
      {report && (
        <>
          <Period title="Today" report={report} when="today" />
          <Period title="Last 7 days" report={report} when="week" />
        </>
      )}
      <p className="muted" hidden={lab('time-text')}>
        As each engine reports them, per turn; input doesn&rsquo;t include what was read from or written to
        the cache. Claude&rsquo;s include its subagents and compaction, except on the first turn after a
        session resumes (after a restart, say), which counts the main agent only. Antigravity doesn&rsquo;t
        say when it compacts. Kept for {TOKEN_USE_KEEP_DAYS} days.
      </p>
      {lab('time-text') && (
        <p
          className="muted"
          title="Input doesn’t count cache reads and writes. Claude’s include subagents and compaction, except the first turn after a resume. Antigravity doesn’t say when it compacts."
        >
          Per turn, as each engine reports them. Kept {TOKEN_USE_KEEP_DAYS} days.
        </p>
      )}
    </>
  );
}

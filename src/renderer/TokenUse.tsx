import { useEffect, useState } from 'react';
import { TOKEN_USE_KEEP_DAYS, type TokenReport, type TokenTotals } from '../shared/models';
import { attempt } from './store/app';
import { estate } from './estate';
import { ENGINE_LABEL } from './status';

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
  const agents = report.agents.filter(
    (a) => a[when].input + a[when].cacheRead + a[when].cacheWrite + a[when].output + a[when].compactions,
  );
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
    // Each turn that ends adds to it.
    const off = estate.onEvent((e) => {
      if (e.type === 'agent-event' && e.event.kind === 'tokens') load();
    });
    return () => {
      current = false;
      off();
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
      <p className="muted">
        As each engine reports them, per turn. Claude&rsquo;s include its subagents and compaction; input
        doesn&rsquo;t include what was read from or written to the cache. Kept for {TOKEN_USE_KEEP_DAYS} days.
      </p>
    </>
  );
}

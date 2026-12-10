import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Card, StatusPill, GhostButton, LoadingRow } from '../../../dashboard/DashboardUI';
import { OUTCOMES, fmt, when, duration, opLabel, callResult, fetchUsage } from './vertexFormat';

const ROLE = { manager: 'Manager', recruiter: 'Recruiter' };
const who = (u) => (u ? [u.name || 'Unknown', ROLE[u.role] || u.role].filter(Boolean).join(' · ') : '—');

const Outcome = ({ run }) => {
  const o = OUTCOMES[run.outcome] || OUTCOMES.unrecorded;
  return <StatusPill tone={o.tone}>{o.label}</StatusPill>;
};

/** Credits against the per-run limit: same-ramp track, amber near the limit. */
const BudgetBar = ({ credits, budget }) => {
  const used = budget ? Math.min(100, (credits / budget) * 100) : 0;
  const near = used >= 90;
  return (
    <span className="flex items-center gap-2 justify-end">
      <b className="tabular-nums">{fmt(credits)}</b>
      <span
        className="block w-[54px] h-[6px] rounded-full overflow-hidden"
        style={{ background: near ? '#fff5df' : '#e5ebff' }}
        title={budget ? `${Math.round(used)}% of the ${budget}-credit limit` : undefined}
      >
        <span className="block h-full rounded-full" style={{ width: `${used}%`, background: near ? '#d88a00' : '#024bff' }} />
      </span>
    </span>
  );
};

const COLUMNS = ['Started', 'Job', 'Started by', 'Server', 'Outcome', 'Contacts found', 'Strong', 'Credits'];

/** Every sourcing run in the filtered period, newest first. Click one for its calls. */
export const RunsTable = ({ filters, onOpen }) => {
  const [runs, setRuns] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [budget, setBudget] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    fetchUsage('runs', { ...filters, page: 1, limit: 15 }, ctrl.signal)
      .then((d) => {
        setRuns(d.runs);
        setTotal(d.total);
        setBudget(d.budget);
        setPage(1);
      })
      .catch((e) => e.name !== 'AbortError' && setError(e.message))
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [filters]);

  const loadMore = async () => {
    setLoading(true);
    try {
      const d = await fetchUsage('runs', { ...filters, page: page + 1, limit: 15 });
      setRuns((list) => [...list, ...d.runs]);
      setTotal(d.total);
      setPage(page + 1);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card className="p-0 overflow-hidden">
      <div className="p-4 border-b border-[#e7ebf2] flex items-center justify-between gap-3">
        <div>
          <b className="text-sm">Sourcing runs</b>
          <div className="text-[11px] text-[#778092] mt-0.5">Credits come from the call log, so a run cut short still shows what it spent.</div>
        </div>
        <span className="text-[11px] text-[#778092] whitespace-nowrap">{fmt(total)} runs</span>
      </div>
      {error && <div className="px-4 py-3 text-[11px] text-[#d84c4c]">{error}</div>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] border-collapse">
          <thead>
            <tr>
              {COLUMNS.map((c, i) => (
                <th
                  key={c}
                  className={`px-4 py-2.5 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0] bg-[#fbfcfd] ${i >= 5 ? 'text-right' : 'text-left'}`}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {!loading && runs.length === 0 && (
              <tr>
                <td colSpan={COLUMNS.length} className="px-4 py-8 text-center text-[11px] text-[#778092]">No sourcing runs in this period.</td>
              </tr>
            )}
            {runs.map((r) => (
              <tr key={r.runId} className="cursor-pointer hover:bg-[#f5f8ff] transition-colors" onClick={() => onOpen(r)}>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] whitespace-nowrap">
                  <button type="button" className="text-left cursor-pointer" onClick={(e) => { e.stopPropagation(); onOpen(r); }}>
                    {when(r.start)}
                    <span className="block text-[10px] text-[#98a1b0]">{r.auto ? 'Started automatically' : 'Started by hand'}</span>
                  </button>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] max-w-[240px]">
                  <b className="block truncate" title={r.job?.title || ''}>{r.job?.title || 'Deleted job'}</b>
                  <span className="block text-[10px] text-[#98a1b0] truncate" title={r.filters || ''}>{r.filters || r.job?.company || '—'}</span>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]">{who(r.user)}</td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]">
                  <StatusPill tone={r.env === 'production' ? 'green' : 'amber'}>{r.env || 'unknown'}</StatusPill>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]"><Outcome run={r} /></td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums">
                  {fmt(r.withContact)} <span className="text-[#98a1b0]">of {fmt(r.contactChecks)}</span>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums">{r.strong == null ? '—' : fmt(r.strong)}</td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]"><BudgetBar credits={r.credits} budget={budget} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {loading && <LoadingRow label="Loading runs…" />}
      {!loading && runs.length < total && (
        <button type="button" className="w-full text-[11px] font-bold text-[#024bff] py-2.5 hover:bg-[#f5f8ff] cursor-pointer" onClick={loadMore}>
          Show more runs ({fmt(total - runs.length)} left)
        </button>
      )}
    </Card>
  );
};

const Stat = ({ label, value, note }) => (
  <div className="bg-[#fafbfd] border border-[#e7ebf2] rounded-[9px] p-3">
    <b className="text-[17px] tabular-nums">{value}</b>
    <span className="block text-[#778092] text-[10px] mt-0.5">{label}</span>
    {note && <span className="block text-[#98a1b0] text-[10px]">{note}</span>}
  </div>
);

/**
 * One run in a side panel: how it ended, what it spent against its limit, and
 * every DataVertex call it made. Opens from a run row or a call's run link.
 */
export const RunDrawer = ({ run: given, runId, onClose }) => {
  const id = given?.runId || runId;
  const [run, setRun] = useState(given || null);
  const [budget, setBudget] = useState(null);
  const [calls, setCalls] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const ctrl = new AbortController();
    setError('');
    setCalls(null);
    Promise.all([
      fetchUsage('runs', { runId: id, limit: 1 }, ctrl.signal),
      fetchUsage('calls', { runId: id, limit: 200 }, ctrl.signal),
    ])
      .then(([r, c]) => {
        if (r.runs[0]) setRun(r.runs[0]);
        setBudget(r.budget);
        setCalls(c);
      })
      .catch((e) => e.name !== 'AbortError' && setError(e.message));
    return () => ctrl.abort();
  }, [id]);

  const spentLogged = run?.credits ?? 0;
  const mismatch = run?.recordedCredits != null && run.recordedCredits !== spentLogged;

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Sourcing run">
      <button type="button" className="absolute inset-0 bg-[#0e1728]/30 cursor-default" aria-label="Close" onClick={onClose} />
      <div className="relative w-full max-w-[760px] h-full bg-[#f6f8fb] overflow-y-auto shadow-[0_0_40px_#0003]">
        <div className="sticky top-0 bg-white border-b border-[#e7ebf2] px-5 py-4 flex items-start justify-between gap-3 z-10">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-[0.1em] text-[#024bff] font-extrabold">Sourcing run</div>
            <div className="text-lg font-extrabold truncate">{run?.job?.title || (run ? 'Deleted job' : 'Loading…')}</div>
            {run?.filters && <div className="text-[11px] text-[#778092] truncate" title={run.filters}>{run.filters}</div>}
          </div>
          <button type="button" className="text-[#778092] hover:text-[#1d2430] cursor-pointer p-1" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="p-5">
          {error && <div className="mb-3 text-[11px] text-[#d84c4c]">{error}</div>}
          {run && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <Outcome run={run} />
                <StatusPill tone={run.env === 'production' ? 'green' : 'amber'}>{run.env || 'unknown'}</StatusPill>
                <span className="text-[#5d6676]">{run.host}</span>
                <span className="text-[#98a1b0]">·</span>
                <span>{who(run.user)}{run.user?.email ? ` (${run.user.email})` : ''}</span>
                <span className="text-[#98a1b0]">·</span>
                <span>{run.auto ? 'started automatically' : 'started by hand'}</span>
              </div>
              <div className="text-[11px] text-[#778092] mt-1.5">
                {when(run.start)} · took {duration(new Date(run.end) - new Date(run.start))}
                {run.widened ? ' · filters were widened' : ''}
              </div>
              {run.error && (
                <div className="mt-3 text-[11px] bg-[#fff0f0] text-[#b23a3a] rounded-lg px-3 py-2">Stopped by: {run.error}</div>
              )}
              {run.outcome === 'unrecorded' && (
                <div className="mt-3 text-[11px] bg-[#f0f2f5] text-[#5d6676] rounded-lg px-3 py-2">
                  The job has no record of this run: the server stopped (a restart or deploy) before it finished. Its calls below are everything it spent.
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
                <Stat
                  label="Credits spent"
                  value={fmt(spentLogged)}
                  note={budget ? `${Math.round((spentLogged / budget) * 100)}% of the ${fmt(budget)} limit` : null}
                />
                <Stat label="DataVertex calls" value={fmt(run.calls)} note={run.failed ? `${fmt(run.failed)} failed` : null} />
                <Stat label="Contact checks" value={fmt(run.contactChecks)} note={`${fmt(run.withContact)} had email or phone`} />
                <Stat label="Search pages" value={fmt(run.pages)} note={run.found != null ? `${fmt(run.found)} profiles` : null} />
                <Stat label="Strong candidates" value={run.strong == null ? '—' : fmt(run.strong)} />
                <Stat label="Below the bar" value={run.partial == null ? '—' : fmt(run.partial)} note="kept in ZepDB" />
                <Stat label="Skipped, no contact" value={run.noContact == null ? '—' : fmt(run.noContact)} />
                <Stat
                  label="Recorded on the job"
                  value={run.recordedCredits == null ? '—' : fmt(run.recordedCredits)}
                  note={mismatch ? 'differs: calls finished after the record' : 'credits'}
                />
              </div>
            </>
          )}

          <div className="text-sm font-extrabold mt-6 mb-3">Calls</div>
          <Card className="p-0 overflow-hidden">
            {!calls ? (
              <LoadingRow label="Loading calls…" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[620px] border-collapse">
                  <thead>
                    <tr>
                      {['Time', 'Call', 'Result', 'Credits', 'Balance after', 'Took'].map((h, i) => (
                        <th
                          key={h}
                          className={`px-3 py-2 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0] bg-[#fbfcfd] whitespace-nowrap ${i >= 3 ? 'text-right' : 'text-left'}`}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[...calls.calls].reverse().map((c) => (
                      <tr key={c.id} className="hover:bg-[#fbfcfd]">
                        <td className="px-3 py-2 border-b border-[#f0f2f5] text-[11px] whitespace-nowrap tabular-nums">
                          {new Date(c.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </td>
                        <td className="px-3 py-2 border-b border-[#f0f2f5] text-[11px] whitespace-nowrap">{opLabel(c.op)}</td>
                        <td className={`px-3 py-2 border-b border-[#f0f2f5] text-[11px] ${c.ok ? '' : 'text-[#d84c4c]'}`}>{callResult(c)}</td>
                        <td className="px-3 py-2 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums font-bold">{fmt(c.credits)}</td>
                        <td className="px-3 py-2 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums">{fmt(c.balanceAfter)}</td>
                        <td className="px-3 py-2 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums whitespace-nowrap">{duration(c.durationMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {calls.total > calls.calls.length && (
                  <div className="px-3 py-2 text-[10px] text-[#778092]">
                    Showing the latest {fmt(calls.calls.length)} of {fmt(calls.total)} calls. Export the call log for all of them.
                  </div>
                )}
              </div>
            )}
          </Card>
          <div className="mt-4">
            <GhostButton onClick={onClose}>Close</GhostButton>
          </div>
        </div>
      </div>
    </div>
  );
};

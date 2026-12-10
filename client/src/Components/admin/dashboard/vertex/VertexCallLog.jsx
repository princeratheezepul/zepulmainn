import { useEffect, useState } from 'react';
import { Card, StatusPill, GhostButton, LoadingRow } from '../../../dashboard/DashboardUI';
import { OPS, FEATURES, fmt, when, duration, opLabel, callResult, fetchUsage } from './vertexFormat';

const VIEWS = [
  { key: '', label: 'All calls' },
  { key: 'paid', label: 'Cost credits' },
  { key: 'failed', label: 'Failed' },
];

const PAGE_SIZE = 50;
const COLUMNS = ['Time', 'Call', 'Result', 'Credits', 'Balance after', 'For', 'By', 'Server'];

/**
 * Every DataVertex call in the filtered period, newest first. `onOpenRun`
 * opens the run a sourcing call belonged to.
 */
export const VertexCallLog = ({ filters, onOpenRun }) => {
  const [view, setView] = useState('');
  const [op, setOp] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // A new filter starts from the first page.
  useEffect(() => setPage(1), [filters, view, op]);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    fetchUsage('calls', { ...filters, status: view, op, page, limit: PAGE_SIZE }, ctrl.signal)
      .then(setData)
      .catch((e) => e.name !== 'AbortError' && setError(e.message))
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [filters, view, op, page]);

  const total = data?.total || 0;
  const first = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const last = Math.min(total, page * PAGE_SIZE);

  return (
    <Card className="p-0 overflow-hidden">
      <div className="p-4 border-b border-[#e7ebf2] flex flex-wrap items-center justify-between gap-3">
        <div>
          <b className="text-sm">Call log</b>
          <div className="text-[11px] text-[#778092] mt-0.5">One row per DataVertex search or lookup, with what it cost and who asked.</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-[#e7ebf2] overflow-hidden" role="group" aria-label="Which calls">
            {VIEWS.map((v) => (
              <button
                key={v.key || 'all'}
                type="button"
                aria-pressed={view === v.key}
                className={`px-3 py-[7px] text-[11px] font-bold cursor-pointer transition-colors ${view === v.key ? 'bg-[#eff3ff] text-[#024bff]' : 'bg-white text-[#5d6676] hover:bg-[#f6f8fb]'}`}
                onClick={() => setView(v.key)}
              >
                {v.label}
              </button>
            ))}
          </div>
          <select
            className="border border-[#e7ebf2] rounded-lg bg-white text-[11px] px-2.5 py-[7px] outline-none focus:border-[#c7d5ff] cursor-pointer"
            value={op}
            onChange={(e) => setOp(e.target.value)}
            aria-label="Call type"
          >
            <option value="">Every call type</option>
            {Object.entries(OPS).map(([key, o]) => (
              <option key={key} value={key}>{o.label}</option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="px-4 py-3 text-[11px] text-[#d84c4c]">{error}</div>}

      <div className={`overflow-x-auto transition-opacity ${loading && data ? 'opacity-60' : ''}`}>
        <table className="w-full min-w-[1000px] border-collapse">
          <thead>
            <tr>
              {COLUMNS.map((c, i) => (
                <th
                  key={c}
                  className={`px-4 py-2.5 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0] bg-[#fbfcfd] ${i === 3 || i === 4 ? 'text-right' : 'text-left'}`}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data && data.calls.length === 0 && (
              <tr>
                <td colSpan={COLUMNS.length} className="px-4 py-8 text-center text-[11px] text-[#778092]">No calls match.</td>
              </tr>
            )}
            {(data?.calls || []).map((c) => (
              <tr key={c.id} className="hover:bg-[#fbfcfd] transition-colors">
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] whitespace-nowrap">
                  {when(c.at)}
                  <span className="block text-[10px] text-[#98a1b0]">{duration(c.durationMs)}</span>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]">
                  {opLabel(c.op)}
                  <span className="block text-[10px] text-[#98a1b0]">{FEATURES[c.feature] || c.feature}{c.auto ? ' · auto' : ''}</span>
                </td>
                <td className={`px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] max-w-[220px] ${c.ok ? '' : 'text-[#d84c4c]'}`}>
                  <span className="block truncate" title={callResult(c)}>{callResult(c)}</span>
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums font-bold">{fmt(c.credits)}</td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] text-right tabular-nums">{fmt(c.balanceAfter)}</td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] max-w-[220px]">
                  <span className="block truncate" title={c.job?.title || ''}>{c.job ? c.job.title || 'Deleted job' : '—'}</span>
                  {c.candidate && <span className="block text-[10px] text-[#98a1b0] truncate">{c.candidate.name || 'Candidate'}</span>}
                  {c.runId && (
                    <button
                      type="button"
                      className="text-[10px] text-[#024bff] font-bold cursor-pointer hover:underline"
                      onClick={() => onOpenRun(c.runId)}
                    >
                      Open run
                    </button>
                  )}
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]">
                  {c.user?.name || '—'}
                  {c.user?.role && <span className="block text-[10px] text-[#98a1b0]">{c.user.role}</span>}
                </td>
                <td className="px-4 py-2.5 border-b border-[#f0f2f5] text-[11px]">
                  <StatusPill tone={c.env === 'production' ? 'green' : 'amber'}>{c.env || 'unknown'}</StatusPill>
                  <span className="block text-[10px] text-[#98a1b0] truncate max-w-[140px]" title={c.host || ''}>{c.host || '—'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {loading && !data && <LoadingRow label="Loading calls…" />}

      <div className="px-4 py-3 flex items-center justify-between gap-3 text-[11px] text-[#778092]">
        <span>{total ? `${fmt(first)}–${fmt(last)} of ${fmt(total)}` : ''}</span>
        <div className="flex gap-2">
          <GhostButton disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>Newer</GhostButton>
          <GhostButton disabled={last >= total || loading} onClick={() => setPage((p) => p + 1)}>Older</GhostButton>
        </div>
      </div>
    </Card>
  );
};

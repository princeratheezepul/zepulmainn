import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, RefreshCw, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { PageHead, MetricGrid, Section, PrimaryButton, GhostButton, LoadingRow, Card } from '../../dashboard/DashboardUI';
import { VertexCreditsChart } from './vertex/VertexCreditsChart';
import {
  AccountCard,
  ReconcileCard,
  ServerCard,
  OpsBreakdown,
  FunnelCard,
  UsersCard,
  JobsCard,
  EnvsCard,
  PoolsCard,
  ErrorsCard,
} from './vertex/VertexPanels';
import { RunsTable, RunDrawer } from './vertex/VertexRuns';
import { VertexCallLog } from './vertex/VertexCallLog';
import { VertexReport } from './vertex/VertexReport';
import { RANGES, FEATURES, rangeBounds, timeZone, fetchUsage, downloadUsageCsv, fmt, percent, when } from './vertex/vertexFormat';

const selectClass =
  'border border-[#e7ebf2] rounded-lg bg-white text-xs px-3 py-[8px] outline-none focus:border-[#c7d5ff] cursor-pointer';

/** The eight headline numbers for the filtered period. */
const headline = (o, rangeKey) => {
  const op = (name) => o.ops.find((x) => x.op === name) || {};
  const contacts = op('contact_lookup');
  const reveals = op('phone_lookup');
  const prev = o.previous;
  const change = prev && prev.credits ? Math.round(((o.totals.credits - prev.credits) / prev.credits) * 100) : null;
  const days = RANGES.find((r) => r.key === rangeKey)?.days;
  const prevLabel = rangeKey === 'today' ? 'yesterday' : `the previous ${days} days`;
  const outside = o.envs.filter((e) => e.env !== 'production');
  const outsideCredits = outside.reduce((n, e) => n + e.credits, 0);
  const outsideCalls = outside.reduce((n, e) => n + e.calls, 0);
  const outsideHosts = new Set(outside.map((e) => e.host)).size;
  const answered = (contacts.calls || 0) - (contacts.failed || 0);

  return [
    {
      label: 'Credits used',
      value: fmt(o.totals.credits),
      delta: !prev ? `${fmt(o.totals.calls)} calls` : change == null ? `none in ${prevLabel}` : `${change > 0 ? '+' : ''}${change}% vs ${prevLabel}`,
      deltaTone: change > 0 ? 'red' : 'green',
    },
    {
      label: 'Sourcing runs',
      value: fmt(o.runs.runs),
      delta: o.runs.runs ? `avg ${fmt(Math.round(o.funnel.sourcingCredits / o.runs.runs))} credits each` : '',
    },
    {
      label: 'Phone reveals',
      value: fmt(reveals.calls || 0),
      delta: reveals.calls ? `${fmt(reveals.credits)} credits · ${fmt(reveals.phone)} found` : '',
    },
    {
      label: 'Contact hit rate',
      value: percent(contacts.hitRate),
      delta: answered ? `${fmt(contacts.contact)} of ${fmt(answered)} lookups had email or phone` : '',
    },
    {
      label: 'Credits per contact found',
      value: o.funnel.perContact ?? '—',
      delta: o.funnel.withContact ? `${fmt(o.funnel.withContact)} candidates with contact details` : '',
    },
    {
      label: 'Credits per strong candidate',
      value: o.funnel.perStrong ?? '—',
      delta: `${fmt(o.funnel.strong)} strong candidates`,
    },
    {
      label: 'Spent outside production',
      value: fmt(outsideCredits),
      delta: outside.length
        ? `${fmt(outsideCalls)} calls from ${outsideHosts} other server${outsideHosts === 1 ? '' : 's'}`
        : 'none',
      deltaTone: outsideCredits > 0 ? 'red' : 'green',
    },
    {
      label: 'Failed calls',
      value: fmt(o.totals.failedCalls),
      delta: o.totals.failedCalls ? 'see Failed calls below' : 'none',
      deltaTone: o.totals.failedCalls ? 'red' : 'green',
    },
  ];
};

const TABS = [
  { key: 'report', label: 'Usage report', hint: 'Since a purchase or for any period, with a PDF' },
  { key: 'live', label: 'Live call log', hint: 'Every call the credit log recorded' },
];

const Tabs = ({ tab, onChange }) => (
  <div className="flex gap-1 border-b border-[#e7ebf2] mb-5" role="tablist" aria-label="DataVertex usage views">
    {TABS.map((t) => (
      <button
        key={t.key}
        type="button"
        role="tab"
        aria-selected={tab === t.key}
        title={t.hint}
        className={`px-4 py-2.5 text-xs font-bold cursor-pointer border-b-2 -mb-px transition-colors ${tab === t.key ? 'border-[#024bff] text-[#024bff]' : 'border-transparent text-[#5d6676] hover:text-[#1d2430]'}`}
        onClick={() => onChange(t.key)}
      >
        {t.label}
      </button>
    ))}
  </div>
);

const Chip = ({ label, onClear }) => (
  <span className="inline-flex items-center gap-1.5 bg-[#eff3ff] text-[#4564c5] rounded-lg pl-3 pr-1.5 py-[6px] text-[11px] font-bold">
    {label}
    <button type="button" className="p-0.5 rounded hover:bg-[#dfe7ff] cursor-pointer" onClick={onClear} aria-label={`Clear ${label}`}>
      <X size={12} />
    </button>
  </span>
);

/**
 * DataVertex usage: every credit the sourcing API charged, what it bought, who
 * spent it, on which job, and from which server and key. Reads
 * /api/admin/vertex-usage/*.
 */
const AdminVertexUsage = () => {
  const [tab, setTab] = useState('report');
  const [range, setRange] = useState('30d');
  const [env, setEnv] = useState('');
  const [feature, setFeature] = useState('');
  const [drill, setDrill] = useState({ user: null, job: null });
  const [stamp, setStamp] = useState(0);
  const [overview, setOverview] = useState(null);
  const [envOptions, setEnvOptions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState(null);
  const [openRun, setOpenRun] = useState(null);
  const [exporting, setExporting] = useState(false);

  // Every panel reads the same slice, so the numbers always agree. `stamp`
  // moves "now" forward on Refresh.
  const filters = useMemo(() => {
    const { from, to } = rangeBounds(range);
    return { from, to, tz: timeZone(), env, feature, userId: drill.user?.id, jobId: drill.job?.id };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, env, feature, drill, stamp]);

  useEffect(() => {
    if (tab !== 'live') return undefined;
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    fetchUsage('overview', filters, ctrl.signal)
      .then((d) => {
        setOverview(d);
        setUpdatedAt(new Date());
        setEnvOptions((prev) => [...new Set([...prev, ...d.envs.map((e) => e.env).filter(Boolean)])]);
      })
      .catch((e) => e.name !== 'AbortError' && setError(e.message))
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [filters, tab]);

  const refresh = () => setStamp((s) => s + 1);

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadUsageCsv(filters);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setExporting(false);
    }
  };

  const pickUser = useCallback((u) => setDrill((d) => ({ ...d, user: { id: u.id, label: u.name || u.email || 'Unknown' } })), []);
  const pickJob = useCallback((j) => setDrill((d) => ({ ...d, job: { id: j.id, label: j.title || 'Deleted job' } })), []);
  const closeRun = useCallback(() => setOpenRun(null), []);

  const o = overview;
  const since = o?.range?.from ? when(o.range.from) : null;

  return (
    <>
      <PageHead
        eyebrow="Sourcing provider"
        title="DataVertex Usage"
        sub="Every DataVertex credit: what it bought, who spent it, on which job, and from which server."
        action={tab !== 'live' ? null : (
          <div className="flex gap-2">
            <GhostButton onClick={exportCsv} disabled={exporting} className="inline-flex items-center gap-1.5">
              <Download size={13} /> {exporting ? 'Exporting…' : 'Export CSV'}
            </GhostButton>
            <PrimaryButton onClick={refresh} disabled={loading} className="inline-flex items-center gap-1.5">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
            </PrimaryButton>
          </div>
        )}
      />

      <Tabs tab={tab} onChange={setTab} />

      {tab === 'report' ? <VertexReport /> : (
      <>

      {/* Filters: one row, scoping everything below. */}
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <div className="flex rounded-lg border border-[#e7ebf2] bg-white overflow-hidden" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={range === r.key}
              className={`px-3 py-[8px] text-xs font-bold cursor-pointer transition-colors ${range === r.key ? 'bg-[#024bff] text-white' : 'text-[#5d6676] hover:bg-[#f6f8fb]'}`}
              onClick={() => setRange(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <select className={selectClass} value={env} onChange={(e) => setEnv(e.target.value)} aria-label="Server">
          <option value="">All servers</option>
          {envOptions.map((e) => (
            <option key={e} value={e}>{e}</option>
          ))}
        </select>
        <select className={selectClass} value={feature} onChange={(e) => setFeature(e.target.value)} aria-label="Feature">
          <option value="">All features</option>
          <option value="sourcing">{FEATURES.sourcing}</option>
          <option value="reveal_phone">{FEATURES.reveal_phone}</option>
        </select>
        {drill.user && <Chip label={`Person: ${drill.user.label}`} onClear={() => setDrill((d) => ({ ...d, user: null }))} />}
        {drill.job && <Chip label={`Job: ${drill.job.label}`} onClear={() => setDrill((d) => ({ ...d, job: null }))} />}
        <span className="text-[11px] text-[#98a1b0] ml-auto">
          {since ? `From ${since}` : ''}
          {updatedAt ? ` · updated ${updatedAt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : ''}
        </span>
      </div>

      {error && (
        <div className="mb-4 text-xs bg-[#fff0f0] text-[#b23a3a] rounded-lg px-4 py-3">
          {error}
        </div>
      )}

      {!o ? (
        loading ? <LoadingRow label="Loading DataVertex usage…" /> : null
      ) : (
        <div className={`transition-opacity ${loading ? 'opacity-60' : ''}`}>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-[13px]">
            <AccountCard account={o.account} config={o.config} series={o.series} bucket={o.range.bucket} />
            <ReconcileCard reconciliation={o.reconciliation} account={o.account} />
            <ServerCard config={o.config} />
          </div>

          {o.range.allTime && o.totals.calls === 0 && (
            <Card className="p-[17px] mt-[13px] text-xs text-[#5d6676]">
              No DataVertex calls are logged yet. Logging starts with this release: the next sourcing run or phone
              reveal shows up here, with who started it, the job, and the server it ran on.
            </Card>
          )}

          <Section>Selected period</Section>
          <MetricGrid items={headline(o, range)} />

          <Section>Credits over time</Section>
          <VertexCreditsChart series={o.series} bucket={o.range.bucket} />

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-[13px] mt-[13px]">
            <OpsBreakdown ops={o.ops} total={o.totals.credits} />
            <FunnelCard funnel={o.funnel} runs={o.runs} />
          </div>

          <Section>Who and what</Section>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-[13px]">
            <UsersCard users={o.users} total={o.totals.credits} onPick={pickUser} />
            <JobsCard jobs={o.jobs} total={o.totals.credits} onPick={pickJob} />
            <EnvsCard envs={o.envs} config={o.config} />
            <PoolsCard pools={o.pools} total={o.totals.credits} />
          </div>

          {o.errors.length > 0 && (
            <>
              <Section>Failed calls</Section>
              <ErrorsCard errors={o.errors} />
            </>
          )}

          <Section>Sourcing runs</Section>
          <RunsTable filters={filters} onOpen={(run) => setOpenRun({ run })} />

          <Section>Call log</Section>
          <VertexCallLog filters={filters} onOpenRun={(runId) => setOpenRun({ runId })} />
        </div>
      )}

      {openRun && <RunDrawer run={openRun.run} runId={openRun.runId} onClose={closeRun} />}
      </>
      )}
    </>
  );
};

export default AdminVertexUsage;

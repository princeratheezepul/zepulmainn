import { useCallback, useEffect, useMemo, useState } from 'react';
import { FileDown, RefreshCw, AlertTriangle, Info } from 'lucide-react';
import toast from 'react-hot-toast';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { Card, Section, MetricGrid, PrimaryButton, GhostButton, LoadingRow, StatusPill } from '../../../dashboard/DashboardUI';
import { fetchUsage, rangeBounds, timeZone } from './vertexFormat';
import { VertexPurchases, PurchasesToggle } from './VertexPurchases';
import { downloadVertexReportPdf } from './vertexReportPdf';
import {
  n0,
  n1,
  approx,
  span,
  pctText,
  pctSpan,
  dateLabel,
  dateTimeLabel,
  dayLabel,
  stampLabel,
  tzShort,
  periodLabel,
  leadSentence,
  boughtSentence,
  OUTCOME_LABELS,
  METHOD_SHORT,
  statusLabel,
  perSearchText,
} from './vertexReportFormat';

const selectClass =
  'border border-[#e7ebf2] rounded-lg bg-white text-xs px-3 py-[8px] outline-none focus:border-[#c7d5ff] cursor-pointer';

// Profile-first and contact-first are different kinds of run: one hue each.
const METHOD_COLORS = { profile_first: '#f47230', contact_first: '#024bff' };

const RANGE_OPTIONS = [
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
  { key: '90d', label: 'Last 90 days' },
  { key: 'all', label: 'All time' },
];

const localDay = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The request for a period choice. */
const paramsFor = (period, custom) => {
  const tz = timeZone();
  if (period.startsWith('p:')) return { purchaseId: period.slice(2), tz };
  if (period === 'custom') {
    return {
      from: custom.from ? new Date(`${custom.from}T00:00:00`) : null,
      to: custom.to ? new Date(`${custom.to}T23:59:59.999`) : new Date(),
      tz,
    };
  }
  const { from, to } = rangeBounds(period.slice(2));
  return { from, to, tz };
};

/* ---- Small building blocks ---------------------------------------------- */

const Est = ({ show }) =>
  show ? <span className="text-[#98a1b0]" title="Estimate: this run predates the credit log">≈</span> : null;

/** A compact table: `cols` [{ label, right }], `rows` arrays of cells. */
const Table = ({ cols, rows, minWidth = 560, foot }) => (
  <div className="overflow-x-auto">
    <table className="w-full border-collapse text-[11px]" style={{ minWidth }}>
      <thead>
        <tr>
          {cols.map((c, i) => (
            <th
              key={i}
              className={`px-3 py-2.5 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0] bg-[#fbfcfd] ${c.right ? 'text-right' : 'text-left'}`}
            >
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i} className="hover:bg-[#fbfcfd]">
            {row.map((cell, j) => (
              <td key={j} className={`px-3 py-2.5 border-b border-[#f0f2f5] align-top ${cols[j]?.right ? 'text-right tabular-nums' : ''}`}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
      {foot && (
        <tfoot>
          <tr className="font-bold">
            {foot.map((cell, j) => (
              <td key={j} className={`px-3 py-2.5 ${cols[j]?.right ? 'text-right tabular-nums' : ''}`}>{cell}</td>
            ))}
          </tr>
        </tfoot>
      )}
    </table>
  </div>
);

const CardHead = ({ title, sub }) => (
  <div className="px-[17px] pt-[15px] pb-3">
    {title && <b className="text-sm">{title}</b>}
    {sub && <div className="text-[11px] text-[#778092] mt-0.5">{sub}</div>}
  </div>
);

const Bar100 = ({ value, max, color = '#024bff' }) => (
  <span className="block h-[8px] w-full min-w-[80px] rounded-full bg-[#eef1f6] overflow-hidden">
    <span className="block h-full rounded-full" style={{ width: `${max ? Math.max(1, (value / max) * 100) : 0}%`, background: color }} />
  </span>
);

/* ---- Sections ----------------------------------------------------------- */

const headline = (r) => {
  const { account, accounting: a, totals, profiles } = r;
  const est = totals.searchesEstimated > 0;
  return [
    {
      label: 'Credits left',
      value: Number.isFinite(account?.remaining) ? n0(account.remaining) : '—',
      delta: Number.isFinite(account?.purchased) ? `of ${n0(account.purchased)} bought in total` : account?.error || '',
      deltaTone: Number.isFinite(account?.remaining) && account.remaining < r.config.runBudget ? 'red' : 'green',
    },
    a
      ? { label: 'Used since the purchase', value: span(a.used), delta: `${pctSpan(a.usedPct)} of the ${n0(a.bought)} bought`, deltaTone: 'red' }
      : { label: 'Credits traced', value: n0(totals.traced), delta: `${n0(totals.runs)} runs on ${n0(totals.jobs)} jobs` },
    a
      ? { label: 'Traced to sourcing runs', value: n0(totals.traced), delta: `${n0(totals.runs)} runs on ${n0(totals.jobs)} jobs` }
      : { label: 'Credits per run', value: n1(totals.creditsPerRun), delta: `${n0(totals.cappedRuns)} at the ${r.config.runBudget}-credit cap` },
    a
      ? { label: 'Not traced', value: span(a.untraced), delta: a.untraced.high > 0 ? 'no run or logged call explains these' : 'everything is accounted for', deltaTone: a.untraced.low > 0 ? 'red' : 'green' }
      : { label: 'Phone reveals', value: n0(totals.revealCredits), delta: 'credits, from the credit log' },
    { label: 'Searches', value: approx(totals.searches, !est), delta: `${approx(totals.searchCredits, !est)} credits · ${n1(totals.creditsPerSearch)} per search` },
    { label: 'Search results scanned', value: n0(totals.found), delta: `${approx(totals.perSearch, !est, n1)} new profiles per search` },
    { label: 'Full profiles bought', value: n0(profiles.saved), delta: `${n0(profiles.withEmail)} with email · ${n0(profiles.withPhone)} with phone` },
    { label: 'Strong candidates', value: n0(totals.strong), delta: `${n0(totals.partial)} below the bar · ${n1(totals.perStrong)} credits each` },
  ];
};

const Flags = ({ flags }) => (
  <Card className="p-[17px]">
    <b className="text-sm">What to look at</b>
    <ul className="mt-2 space-y-2">
      {flags.map((f, i) => (
        <li key={i} className="flex gap-2 text-[12px] leading-[1.5]">
          {f.tone === 'blue' ? (
            <Info size={14} className="shrink-0 mt-[2px] text-[#024bff]" />
          ) : (
            <AlertTriangle size={14} className={`shrink-0 mt-[2px] ${f.tone === 'red' ? 'text-[#d84c4c]' : 'text-[#d88a00]'}`} />
          )}
          <span>{f.text}</span>
        </li>
      ))}
    </ul>
  </Card>
);

const Uses = ({ r }) => {
  const tz = r.range.tz;
  const rows = r.uses.map((u) => [
    <div key="l">
      <div className="font-bold">{u.label}</div>
      {u.hint && <div className="text-[10px] text-[#778092]">{u.hint}</div>}
    </div>,
    u.from ? `${dateLabel(u.from, tz)} – ${dateLabel(u.to, tz)}` : '—',
    u.runs == null ? '—' : n0(u.runs),
    u.range ? span(u.range) : n0(u.credits),
    r.accounting ? pctSpan(u.shareOfBought) : '—',
  ]);
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead
        sub={r.accounting ? `Shares are of the ${n0(r.accounting.bought)} credits bought since ${dateLabel(r.accounting.since, tz)}.` : 'Pick a purchase as the period to compare against what was bought.'}
      />
      <Table cols={[{ label: 'Use' }, { label: 'Dates' }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: 'Share of bought', right: true }]} rows={rows} />
    </Card>
  );
};

const Methods = ({ r }) => {
  const ms = r.methods;
  const t = r.totals;
  if (!ms.length) return null;
  const est = (m) => m.searchesEstimated === 0;
  const allExact = t.searchesEstimated === 0;
  const priceOf = (m) => (m.key === 'contact_first' ? '2 for a new search, 1 per next page' : '2 per search');
  const line = (label, f, total) => [label, ...ms.map(f), total];
  const rows = [
    line('Sourcing runs', (m) => n0(m.runs), n0(t.runs)),
    line('Searches (requests that returned profiles)', (m) => approx(m.searches, est(m)), approx(t.searches, allExact)),
    line('Searches per run', (m) => approx(m.searchesPerRun, est(m), n1), approx(t.searchesPerRun, allExact, n1)),
    line('New profiles returned', (m) => n0(m.found), n0(t.found)),
    line('New profiles per search', (m) => approx(m.perSearch, est(m), n1), approx(t.perSearch, allExact, n1)),
    line('Price of one search (credits)', priceOf, '—'),
    line('Credits spent on searches', (m) => approx(m.searchCredits, m.estimated === 0), approx(t.searchCredits, t.estimated === 0)),
    line('Average credits per search', (m) => approx(m.creditsPerSearch, m.estimated === 0, n1), approx(t.creditsPerSearch, t.estimated === 0, n1)),
    line('Full profiles bought', (m) => n0(m.profilesBought), n0(t.profilesBought)),
    line('Strong candidates', (m) => n0(m.strong), n0(t.strong)),
    line('Below-bar candidates returned', (m) => n0(m.partial), n0(t.partial)),
    line('Credits per strong candidate', (m) => n1(m.perStrong), n1(t.perStrong)),
    line('Total credits', (m) => n0(m.credits), n0(t.credits)),
  ];
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead
        title="Searches and what each one cost"
        sub="A search returns up to 100 people. “New” leaves out people an earlier search in the same run already returned."
      />
      <Table
        cols={[{ label: 'Measure' }, ...ms.map((m) => ({ label: `${m.label}, ${dateLabel(m.firstAt, r.range.tz)} – ${dateLabel(m.lastAt, r.range.tz)}`, right: true })), { label: 'Total', right: true }]}
        rows={rows}
        minWidth={640}
      />
    </Card>
  );
};

const Types = ({ r }) => {
  const ms = r.methods;
  const total = r.types.reduce((n, t) => n + t.credits, 0);
  const exact = r.totals.estimated === 0;
  const rows = r.types.map((t) => [
    t.label,
    t.price || '—',
    ...ms.map((m) => (t.byMethod[m.key] == null ? '—' : approx(t.byMethod[m.key], exact || t.key === 'profiles'))),
    approx(t.credits, exact || t.key === 'profiles' || t.key === 'reveals' || t.key === 'other'),
    <div key="s" className="flex items-center gap-2 justify-end">
      <span className="w-[70px]"><Bar100 value={t.credits} max={total} /></span>
      <span className="w-[38px] text-right">{pctText(t.share)}</span>
    </div>,
  ]);
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead title="Credits by type" sub="Searches are cheap; the bill is driven by the profiles and contact details bought after each search." />
      <Table
        cols={[{ label: 'Credits spent on' }, { label: 'Price each' }, ...ms.map((m) => ({ label: m.label, right: true })), { label: 'Total', right: true }, { label: 'Share', right: true }]}
        rows={rows}
        foot={['Total', '', ...ms.map((m) => n0(m.credits)), n0(total), '100%']}
        minWidth={640}
      />
    </Card>
  );
};

const Jobs = ({ r }) => {
  const max = Math.max(1, ...r.jobs.map((j) => j.credits));
  const rows = r.jobs.map((j) => [
    <div key="j" className="min-w-[220px]">
      <div className="font-bold">{j.title}</div>
      <div className="text-[10px] text-[#778092]">{[j.company || 'No company', j.account].filter(Boolean).join(' · ')}</div>
    </div>,
    n0(j.runs),
    <div key="c" className="flex items-center gap-2 justify-end min-w-[170px]">
      <span className="flex-1"><Bar100 value={j.credits} max={max} color={j.strong === 0 && j.credits >= 100 ? '#d84c4c' : '#024bff'} /></span>
      <b className="w-[42px] text-right">{n0(j.credits)}</b>
    </div>,
    approx(j.searches, j.searchesEstimated === 0),
    n0(j.found),
    <span key="s" className={j.strong === 0 ? 'text-[#d84c4c] font-bold' : ''}>{n0(j.strong)}</span>,
    n0(j.partial),
    n1(j.perStrong),
  ]);
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead title="Usage by job" sub="Red bars: 100+ credits with no strong candidates." />
      <Table
        cols={[{ label: 'Job' }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: 'Searches', right: true }, { label: 'Results', right: true }, { label: 'Strong', right: true }, { label: 'Below bar', right: true }, { label: 'Credits / strong', right: true }]}
        rows={rows}
        minWidth={860}
      />
    </Card>
  );
};

const Rollup = ({ title, rows, nameOf }) => {
  const total = rows.reduce((n, x) => n + x.credits, 0);
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead title={title} />
      <Table
        cols={[{ label: 'Name' }, { label: 'Jobs', right: true }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: 'Share', right: true }, { label: 'Strong', right: true }]}
        rows={rows.map((x) => [nameOf(x), n0(x.jobs), n0(x.runs), n0(x.credits), pctText(total ? (x.credits / total) * 100 : null), n0(x.strong)])}
        minWidth={420}
      />
    </Card>
  );
};

const DayTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;
  return (
    <div className="bg-white border border-[#e7ebf2] rounded-lg shadow-[0_8px_25px_#0002] px-3 py-2.5 text-[11px] min-w-[180px]">
      <div className="text-[#778092] mb-1">{dayLabel(label)}</div>
      {['contact_first', 'profile_first'].map((k) => (d[k] ? (
        <div key={k} className="flex items-center gap-2 py-0.5">
          <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: METHOD_COLORS[k] }} />
          <b className="tabular-nums">{n0(d[k])}</b>
          <span className="text-[#778092]">{METHOD_SHORT[k]}</span>
        </div>
      ) : null))}
      <div className="border-t border-[#e7ebf2] mt-1 pt-1 text-[#778092]">
        {n0(d.credits)} credits · {n0(d.runs)} runs · {n0(d.strong)} strong
      </div>
    </div>
  );
};

const Daily = ({ r }) => {
  const peak = r.days.reduce((a, d) => (d.credits > (a?.credits || 0) ? d : a), null);
  const active = r.days.filter((d) => d.credits > 0).length;
  const shown = r.methods.map((m) => m.key);
  return (
    <Card className="p-[17px]">
      <b className="text-sm">
        {peak ? `Traced spend peaked at ${n0(peak.credits)} credits on ${dayLabel(peak.key)}` : 'No traced spend in this period'}
      </b>
      <div className="text-[11px] text-[#778092] mt-0.5 mb-3">
        Credits per day ({tzShort(r.range.tz)}), {n0(r.totals.credits)} in total over {active} active day{active === 1 ? '' : 's'}. Untraced credits can&apos;t be dated, so they aren&apos;t shown.
      </div>
      <div className="flex gap-4 mb-2">
        {shown.map((k) => (
          <span key={k} className="inline-flex items-center gap-1.5 text-[11px] text-[#5d6676]">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: METHOD_COLORS[k] }} /> {METHOD_SHORT[k]}
          </span>
        ))}
      </div>
      <div className="h-[260px]">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={r.days} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
            <CartesianGrid stroke="#eef1f6" vertical={false} />
            <XAxis dataKey="key" tickFormatter={dayLabel} tick={{ fontSize: 10, fill: '#778092' }} axisLine={{ stroke: '#e7ebf2' }} tickLine={false} interval="preserveStartEnd" minTickGap={8} />
            <YAxis tick={{ fontSize: 10, fill: '#778092' }} axisLine={false} tickLine={false} allowDecimals={false} />
            <Tooltip content={<DayTooltip />} cursor={{ fill: '#f6f8fb' }} />
            {shown.map((k, i) => (
              <Bar key={k} dataKey={k} stackId="m" fill={METHOD_COLORS[k]} radius={i === shown.length - 1 ? [3, 3, 0, 0] : 0} maxBarSize={36} isAnimationActive={false} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
};

const Profiles = ({ r }) => {
  const p = r.profiles;
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead title="Profiles fetched" sub="Full profiles bought from DataVertex and saved to ZepDB in this period." />
      <Table
        cols={[{ label: 'Measure' }, { label: 'Profiles', right: true }]}
        rows={[
          ['Full profiles saved to ZepDB', n0(p.saved)],
          ['… with a personal email', n0(p.withEmail)],
          ['… with a phone number', n0(p.withPhone)],
          ['Added to jobs as candidates', n0(p.addedToJobs)],
          ...p.statuses.map((s) => [`… ${statusLabel(s.status).toLowerCase()}`, n0(s.n)]),
        ]}
        minWidth={320}
      />
    </Card>
  );
};

const Runs = ({ r }) => {
  const [all, setAll] = useState(false);
  const tz = r.range.tz;
  const list = all ? r.runs : r.runs.slice(0, 30);
  const withOutcome = r.runs.some((x) => x.outcome);
  const rows = list.map((x) => {
    const s = x.split;
    const cells = [
      <span key="d" className="whitespace-nowrap">{dateTimeLabel(x.at, tz)}</span>,
      <div key="j" className="min-w-[180px]">
        <div className="font-bold">{x.title}</div>
        <div className="text-[10px] text-[#778092]">
          {[x.startedBy || x.account, x.auto ? 'auto' : null, x.widened ? 'widened' : null].filter(Boolean).join(' · ')}
        </div>
      </div>,
      <span key="m" className="whitespace-nowrap">{METHOD_SHORT[x.method]}</span>,
      x.outcome ? <StatusPill key="o" tone={x.outcome === 'completed' ? 'green' : x.outcome === 'aborted' ? 'amber' : 'red'}>{OUTCOME_LABELS[x.outcome] || x.outcome}</StatusPill> : '—',
      <span key="s"><Est show={!s.searchesExact} />{n0(s.searches)}</span>,
      n0(x.found),
      s.searches ? <span key="ps"><Est show={!s.searchesExact} />{perSearchText(x.found, s.searches)}</span> : '—',
      <span key="sc"><Est show={!s.exact} />{n0(s.searchCredits)}</span>,
      <span key="p"><Est show={!s.exact} />{n0(s.profilesBought)}</span>,
      <span key="c"><Est show={!s.exact} />{n0(s.contactCredits)}</span>,
      <b key="t">{n0(x.credits)}</b>,
      <span key="st" className={x.strong === 0 ? 'text-[#d84c4c]' : ''}>{n0(x.strong)}</span>,
      n0(x.partial),
    ];
    return withOutcome ? cells : cells.filter((_, j) => j !== 3);
  });
  const cols = [
    { label: `Date (${tzShort(tz)})` }, { label: 'Job' }, { label: 'Method' }, { label: 'Outcome' },
    { label: 'Searches', right: true }, { label: 'Results', right: true }, { label: 'Per search', right: true },
    { label: 'Search cr.', right: true }, { label: 'Profiles', right: true }, { label: 'Contact cr.', right: true },
    { label: 'Credits', right: true }, { label: 'Strong', right: true }, { label: 'Below', right: true },
  ].filter((_, j) => withOutcome || j !== 3);
  return (
    <Card className="p-0 overflow-hidden">
      <CardHead title={`Every run, newest first (${n0(r.runs.length)})`} sub="≈ marks an estimate: runs before the credit log have exact totals but an estimated split." />
      <Table cols={cols} rows={rows} minWidth={1120} />
      {r.runs.length > 30 && (
        <div className="p-3 text-center">
          <GhostButton onClick={() => setAll((v) => !v)}>{all ? 'Show the latest 30' : `Show all ${n0(r.runs.length)} runs`}</GhostButton>
        </div>
      )}
    </Card>
  );
};

/* ---- The tab -------------------------------------------------------------- */

/**
 * DataVertex usage report: where the credits of a purchase or a period went,
 * built from sourcing runs and saved profiles (so it covers the time before
 * the credit log), with a PDF of the same content.
 */
export const VertexReport = () => {
  const [purchases, setPurchases] = useState(null);
  const [period, setPeriod] = useState('');
  const [custom, setCustom] = useState({ from: '', to: localDay() });
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [stamp, setStamp] = useState(0);
  const [showPurchases, setShowPurchases] = useState(false);

  const loadPurchases = useCallback(async (selectId) => {
    try {
      const list = await fetchUsage('purchases', {});
      setPurchases(list);
      setPeriod((p) => {
        if (selectId) return `p:${selectId}`;
        if (p.startsWith('p:') && !list.some((x) => `p:${x.id}` === p)) return list[0] ? `p:${list[0].id}` : 'r:30d';
        if (p) return p;
        return list[0] ? `p:${list[0].id}` : 'r:30d';
      });
      if (!list.length) setShowPurchases(true);
    } catch (e) {
      setPurchases([]);
      setPeriod((p) => p || 'r:30d');
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    loadPurchases();
  }, [loadPurchases]);

  const params = useMemo(() => (period ? paramsFor(period, custom) : null), [period, custom, stamp]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!params) return undefined;
    if (period === 'custom' && !custom.from) return undefined;
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    fetchUsage('report', params, ctrl.signal)
      .then(setReport)
      .catch((e) => e.name !== 'AbortError' && setError(e.message))
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [params, period, custom.from]);

  const onPurchasesChanged = (selectId) => {
    loadPurchases(selectId);
    setStamp((s) => s + 1);
  };

  const pdf = () => {
    if (!report) return;
    try {
      downloadVertexReportPdf(report);
      toast.success('Print dialog opened: choose "Save as PDF" as the destination.');
    } catch (e) {
      toast.error(e.message || 'Could not build the PDF.');
    }
  };

  const r = report;
  const tz = r?.range?.tz;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <select className={selectClass} value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Report period">
          {purchases?.length > 0 && (
            <optgroup label="Since a purchase">
              {purchases.map((p) => (
                <option key={p.id} value={`p:${p.id}`}>
                  Since {n0(p.credits)} credits bought {dateLabel(p.at)}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Date range">
            {RANGE_OPTIONS.map((o) => (
              <option key={o.key} value={`r:${o.key}`}>{o.label}</option>
            ))}
            <option value="custom">Custom dates…</option>
          </optgroup>
        </select>
        {period === 'custom' && (
          <>
            <input type="date" className={selectClass} value={custom.from} max={custom.to || localDay()} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} aria-label="From" />
            <span className="text-[11px] text-[#778092]">to</span>
            <input type="date" className={selectClass} value={custom.to} min={custom.from} max={localDay()} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} aria-label="To" />
          </>
        )}
        <PurchasesToggle open={showPurchases} onClick={() => setShowPurchases((v) => !v)} count={purchases?.length} />
        <div className="flex gap-2 ml-auto">
          <GhostButton onClick={() => setStamp((s) => s + 1)} disabled={loading} className="inline-flex items-center gap-1.5">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </GhostButton>
          <PrimaryButton onClick={pdf} disabled={!r || loading} className="inline-flex items-center gap-1.5">
            <FileDown size={13} /> Download PDF
          </PrimaryButton>
        </div>
      </div>

      {showPurchases && purchases && (
        <div className="mb-5">
          <VertexPurchases purchases={purchases} onChanged={onPurchasesChanged} tz={tz} />
        </div>
      )}

      {period === 'custom' && !custom.from && (
        <Card className="p-[17px] text-xs text-[#5d6676] mb-4">Pick a start date.</Card>
      )}

      {error && <div className="mb-4 text-xs bg-[#fff0f0] text-[#b23a3a] rounded-lg px-4 py-3">{error}</div>}

      {!r ? (
        loading ? <LoadingRow label="Building the report…" /> : null
      ) : (
        <div className={`transition-opacity ${loading ? 'opacity-60' : ''}`}>
          <Card className="p-[17px] mb-[13px]">
            <div className="text-[10px] uppercase tracking-[0.1em] text-[#024bff] font-extrabold">{periodLabel(r)}</div>
            <p className="text-[14px] font-bold leading-[1.5] mt-1.5">{leadSentence(r)}</p>
            <p className="text-[12px] text-[#5d6676] leading-[1.6] mt-1.5">{boughtSentence(r)}</p>
            <div className="text-[10px] text-[#98a1b0] mt-2">
              Generated {stampLabel(r.generatedAt, tz)} · {dateLabel(r.range.from, tz)} – {dateLabel(r.range.to, tz)} · days in {tzShort(tz)}
            </div>
          </Card>

          <MetricGrid items={headline(r)} />

          {r.flags.length > 0 && (
            <div className="mt-[13px]">
              <Flags flags={r.flags} />
            </div>
          )}

          <Section>Where the credits went</Section>
          <Uses r={r} />

          <Section>Searches</Section>
          <div className="grid grid-cols-1 2xl:grid-cols-2 gap-[13px]">
            <Methods r={r} />
            <Types r={r} />
          </div>

          <Section>Daily usage</Section>
          <Daily r={r} />

          <Section>Who and what</Section>
          <Jobs r={r} />
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-[13px] mt-[13px]">
            <Rollup title="By company" rows={r.companies} nameOf={(x) => x.company || 'No company set'} />
            <Rollup title="By manager account" rows={r.accounts} nameOf={(x) => x.account} />
            <Profiles r={r} />
          </div>

          <Section>Sourcing runs</Section>
          <Runs r={r} />

          <Section>How the figures were worked out</Section>
          <Card className="p-[17px]">
            <ul className="list-disc pl-5 space-y-1.5 text-[12px] text-[#5d6676] leading-[1.55]">
              {r.notes.map((n, i) => <li key={i}>{n}</li>)}
            </ul>
          </Card>
        </div>
      )}
    </>
  );
};

export default VertexReport;

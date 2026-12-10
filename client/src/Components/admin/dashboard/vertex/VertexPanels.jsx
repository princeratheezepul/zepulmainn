import { useState } from 'react';
import { Card, StatusPill } from '../../../dashboard/DashboardUI';
import { relativeTime } from '../../../dashboard/dashboardUtils';
import { BalanceSparkline } from './VertexCreditsChart';
import { OPS, OUTCOMES, fmt, percent, share, when, opLabel } from './vertexFormat';

const CardTitle = ({ title, sub, right }) => (
  <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
    <div>
      <b className="text-sm">{title}</b>
      {sub && <div className="text-[11px] text-[#778092] mt-0.5">{sub}</div>}
    </div>
    {right}
  </div>
);

const Row = ({ label, children }) => (
  <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#f0f2f5] last:border-0 text-[11px]">
    <span className="text-[#778092]">{label}</span>
    <span className="text-right">{children}</span>
  </div>
);

/** A key fingerprint, never the key itself. */
const KeyChip = ({ id }) => (
  <span className="font-mono text-[10px] text-[#1d2430] bg-[#f0f2f5] px-1.5 py-0.5 rounded">{id || '—'}</span>
);

/** Thin share bar: a lighter step of the same blue as its track. */
const ShareBar = ({ value }) => (
  <span className="block h-[6px] w-full min-w-[60px] rounded-full bg-[#e5ebff] overflow-hidden">
    <span className="block h-full rounded-full bg-[#024bff]" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
  </span>
);

/* ---- Account -------------------------------------------------------------- */

const LEVELS = {
  ok: { fill: '#024bff', track: '#e5ebff', tone: 'green' },
  low: { fill: '#d88a00', track: '#fff5df', tone: 'amber' },
  critical: { fill: '#d84c4c', track: '#fff0f0', tone: 'red' },
};

/** The live balance: the one hero number on the page. */
export const AccountCard = ({ account, config, series, bucket }) => {
  if (!account || account.remaining == null) {
    return (
      <Card className="p-[17px]">
        <div className="text-[10px] text-[#778092]">Credits remaining</div>
        <div className="text-[28px] font-extrabold my-2">Unavailable</div>
        <p className="text-[11px] text-[#778092]">
          Couldn&apos;t read the balance from DataVertex{account?.error ? `: ${account.error}` : '.'}
        </p>
      </Card>
    );
  }
  const { remaining, purchased, used, checkedAt } = account;
  const budget = config?.runBudget || 0;
  const fullRuns = budget ? Math.floor(remaining / budget) : null;
  const level = fullRuns == null ? 'ok' : fullRuns < 1 ? 'critical' : fullRuns < 3 ? 'low' : 'ok';
  const style = LEVELS[level];
  const left = purchased ? Math.max(0, Math.min(100, (remaining / purchased) * 100)) : null;
  const status = fullRuns == null
    ? null
    : fullRuns < 1
      ? `Less than one full run (${fmt(budget)} credits)`
      : `Enough for about ${fmt(fullRuns)} full run${fullRuns === 1 ? '' : 's'}`;

  return (
    <Card className="p-[17px]">
      <div className="text-[10px] text-[#778092]">Credits remaining · live from DataVertex</div>
      <div className="text-[48px] font-extrabold leading-none tracking-[-1.5px] mt-3 mb-3">{fmt(remaining)}</div>
      {left != null && (
        <div
          className="h-2 rounded-full overflow-hidden"
          style={{ background: style.track }}
          role="meter"
          aria-label="Credits remaining of credits purchased"
          aria-valuemin={0}
          aria-valuemax={purchased}
          aria-valuenow={remaining}
        >
          <div className="h-full rounded-full" style={{ width: `${left}%`, background: style.fill }} />
        </div>
      )}
      <div className="text-[11px] text-[#778092] mt-2">
        {purchased != null ? `${fmt(purchased)} purchased · ${fmt(used)} used all time · ` : ''}checked {relativeTime(checkedAt)}
      </div>
      {status && (
        <div className="mt-2">
          <StatusPill tone={style.tone}>{status}</StatusPill>
        </div>
      )}
      <BalanceSparkline series={series} bucket={bucket} />
    </Card>
  );
};

/**
 * DataVertex's own count against the log. Anything it charged that the log
 * doesn't hold was spent by something that doesn't log.
 */
export const ReconcileCard = ({ reconciliation: r, account }) => {
  let tone = 'grey';
  let title = 'Waiting for a baseline';
  let body = account?.remaining == null
    ? "Needs the live balance, which couldn't be read."
    : 'The check starts from the first balance reading and fills in as credits are spent.';
  if (r) {
    const tolerance = Math.max(10, Math.round(Math.abs(r.spent) * 0.02));
    if (Math.abs(r.untracked) <= tolerance) {
      tone = 'green';
      title = 'Every credit is accounted for';
      body = r.untracked
        ? `Within ${fmt(Math.abs(r.untracked))} credits, which calls still in progress explain.`
        : 'Everything DataVertex charged is in the log.';
    } else if (r.untracked > 0) {
      tone = 'amber';
      title = `${fmt(r.untracked)} credits spent outside this log`;
      body = "Something else is using this API key: an old deployment, a script or another tool. Rotate the key if you don't recognise it.";
    } else {
      title = `Log is ${fmt(-r.untracked)} credits ahead of DataVertex`;
      body = 'Usually calls that were still in progress when the balance was read.';
    }
  }
  return (
    <Card className="p-[17px]">
      <CardTitle title="Accounting check" sub="What DataVertex charged against what Zepul logged, for this server's key" />
      <StatusPill tone={tone}>{title}</StatusPill>
      <p className="text-[11px] text-[#778092] mt-2 mb-2">{body}</p>
      {r && (
        <>
          <Row label="Charged by DataVertex">{fmt(r.spent)}</Row>
          <Row label="Logged by Zepul">{fmt(r.tracked)}</Row>
          <Row label="Difference"><b>{fmt(r.untracked)}</b></Row>
          <div className="text-[10px] text-[#98a1b0] mt-2">
            Since {when(r.since)}{r.approximate ? ' · approximate: DataVertex gave no purchase total, so top-ups count as negative spend' : ''}
          </div>
        </>
      )}
    </Card>
  );
};

/** Which server answered, and the key and limits it runs with. */
export const ServerCard = ({ config }) => {
  if (!config) return null;
  const p = config.prices || {};
  return (
    <Card className="p-[17px]">
      <CardTitle title="This server" sub="The server answering this dashboard" />
      <Row label="Environment">
        <StatusPill tone={config.env === 'production' ? 'green' : 'amber'}>{config.env}</StatusPill>{' '}
        <span className="text-[#5d6676]">{config.host}</span>
      </Row>
      <Row label="API key">
        {config.keyVar ? (
          <>
            {config.keyVar} · <KeyChip id={config.keyId} />
          </>
        ) : 'Not configured'}
      </Row>
      <Row label="Spending">
        {config.spendAllowed
          ? <StatusPill tone="green">Allowed</StatusPill>
          : <StatusPill tone="amber">Off · set VERTEX_ALLOW_LOCAL_SPEND</StatusPill>}
      </Row>
      <Row label="Per-run limit">{fmt(config.runBudget)} credits · {fmt(config.candidateTarget)} candidates · {fmt(config.maxPages)} pages</Row>
      <Row label="Prices">search {p.search} · page {p.page} · profile {p.profile} · email {p.email} · phone {p.phone}</Row>
      {config.unusedKeyVar && (
        <div className="mt-3 text-[11px] bg-[#fff5df] text-[#8a5a00] rounded-lg px-3 py-2">
          {config.unusedKeyVar} is also set on this server and ignored. Remove it so there is one key to rotate.
        </div>
      )}
    </Card>
  );
};

/* ---- Where the credits went ----------------------------------------------- */

/** Credits per DataVertex call type, largest first, with hit rates. */
export const OpsBreakdown = ({ ops, total }) => {
  const rows = [...ops].sort((a, b) => b.credits - a.credits || b.calls - a.calls);
  const max = Math.max(1, ...rows.map((r) => r.credits));
  return (
    <Card className="p-[17px]">
      <CardTitle title="Where the credits went" sub="By DataVertex call. Hover a name for its price." />
      <div className="flex flex-col gap-3.5">
        {rows.map((r) => (
          <div key={r.op}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-xs font-bold" title={OPS[r.op]?.hint}>{opLabel(r.op)}</span>
              <b className="text-xs tabular-nums">{fmt(r.credits)}</b>
            </div>
            <div className="h-2 rounded-full bg-[#e5ebff] mt-1.5 overflow-hidden">
              <div className="h-full rounded-full bg-[#024bff]" style={{ width: `${(r.credits / max) * 100}%` }} />
            </div>
            <div className="text-[10px] text-[#778092] mt-1">
              {share(r.credits, total)}% of credits · {fmt(r.calls)} calls
              {r.calls ? ` · ${percent(r.hitRate)} ${OPS[r.op]?.hit || ''} · avg ${r.avgCredits} credit${r.avgCredits === 1 ? '' : 's'}` : ''}
              {r.failed ? ` · ${fmt(r.failed)} failed` : ''}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
};

/** From profiles searched to strong candidates, and how runs ended. */
export const FunnelCard = ({ funnel, runs }) => {
  const stages = [
    { label: 'Profiles returned by searches', value: funnel.profilesReturned },
    { label: 'Checked for contact details', value: funnel.contactChecks },
    { label: 'Had an email or phone', value: funnel.withContact, note: `${fmt(funnel.emails)} emails · ${fmt(funnel.phones)} phones` },
    { label: 'Full profiles read', value: funnel.profilesRead },
    { label: 'Strong candidates handed back', value: funnel.strong },
  ];
  return (
    <Card className="p-[17px]">
      <CardTitle title="Sourcing efficiency" sub="Each step as a share of the one before" />
      <div>
        {stages.map((s, i) => {
          const prev = i ? stages[i - 1].value : null;
          return (
            <div key={s.label} className="flex items-baseline justify-between gap-3 py-2 border-b border-[#f0f2f5] last:border-0">
              <span className="text-[11px]">
                {s.label}
                {s.note && <span className="block text-[10px] text-[#98a1b0]">{s.note}</span>}
              </span>
              <span className="text-right whitespace-nowrap">
                <b className="text-sm tabular-nums">{fmt(s.value)}</b>
                {i > 0 && <span className="block text-[10px] text-[#778092]">{prev ? `${share(s.value, prev)}%` : '—'}</span>}
              </span>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-2 gap-2 mt-3">
        <div className="bg-[#fafbfd] border border-[#e7ebf2] rounded-[9px] p-3">
          <b className="text-[17px]">{funnel.perContact ?? '—'}</b>
          <span className="block text-[#778092] text-[10px] mt-0.5">credits per candidate with contact details</span>
        </div>
        <div className="bg-[#fafbfd] border border-[#e7ebf2] rounded-[9px] p-3">
          <b className="text-[17px]">{funnel.perStrong ?? '—'}</b>
          <span className="block text-[#778092] text-[10px] mt-0.5">credits per strong candidate</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 mt-3 items-center">
        <span className="text-[10px] text-[#778092] mr-1">{fmt(runs.runs)} runs:</span>
        {Object.entries(OUTCOMES).map(([key, o]) =>
          runs[key] ? <StatusPill key={key} tone={o.tone}>{fmt(runs[key])} {o.label.toLowerCase()}</StatusPill> : null
        )}
      </div>
    </Card>
  );
};

/* ---- Breakdown tables ----------------------------------------------------- */

const MiniTable = ({ columns, rows, empty, onRow, rowLabel }) => (
  <div className="overflow-x-auto">
    <table className="w-full border-collapse">
      <thead>
        <tr>
          {columns.map((c) => (
            <th
              key={c.label}
              className={`px-4 py-2.5 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0] bg-[#fbfcfd] whitespace-nowrap ${c.right ? 'text-right' : 'text-left'}`}
            >
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? (
          <tr>
            <td colSpan={columns.length} className="px-4 py-8 text-center text-[11px] text-[#778092]">{empty}</td>
          </tr>
        ) : (
          rows.map((r, i) => (
            <tr
              key={r.rowKey ?? i}
              className={`transition-colors ${onRow ? 'cursor-pointer hover:bg-[#f5f8ff]' : 'hover:bg-[#fbfcfd]'}`}
              onClick={onRow ? () => onRow(r) : undefined}
              title={onRow ? rowLabel : undefined}
            >
              {columns.map((c) => (
                <td
                  key={c.label}
                  className={`px-4 py-2.5 border-b border-[#f0f2f5] text-[11px] align-middle ${c.right ? 'text-right tabular-nums whitespace-nowrap' : 'text-left'}`}
                >
                  {c.render(r)}
                </td>
              ))}
            </tr>
          ))
        )}
      </tbody>
    </table>
  </div>
);

const TableCardShell = ({ title, sub, children, footer }) => (
  <Card className="p-0 overflow-hidden">
    <div className="p-4 border-b border-[#e7ebf2]">
      <b className="text-sm">{title}</b>
      {sub && <div className="text-[11px] text-[#778092] mt-0.5">{sub}</div>}
    </div>
    {children}
    {footer}
  </Card>
);

const useTopRows = (rows, initial = 8) => {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, initial);
  const footer = rows.length > initial ? (
    <button
      type="button"
      className="w-full text-[11px] font-bold text-[#024bff] py-2.5 hover:bg-[#f5f8ff] cursor-pointer"
      onClick={() => setAll((v) => !v)}
    >
      {all ? 'Show fewer' : `Show all ${rows.length}`}
    </button>
  ) : null;
  return [shown, footer];
};

const ROLE = { manager: 'Manager', recruiter: 'Recruiter' };

/** Who spent credits. Picking a row filters the whole page to that person. */
export const UsersCard = ({ users, total, onPick }) => {
  const [rows, footer] = useTopRows(users.map((u) => ({ ...u, rowKey: u.id })));
  return (
    <TableCardShell title="Who spent them" sub="Managers and recruiters, by credits. Click one to filter the page." footer={footer}>
      <MiniTable
        rows={rows}
        empty="No one has spent credits in this period."
        onRow={onPick}
        rowLabel="Filter the page to this person"
        columns={[
          {
            label: 'Person',
            render: (u) => (
              <button type="button" className="text-left cursor-pointer" onClick={(e) => { e.stopPropagation(); onPick(u); }}>
                <b className="block">{u.name || 'Unknown'}</b>
                <span className="text-[10px] text-[#98a1b0]">{[ROLE[u.role] || u.role, u.email].filter(Boolean).join(' · ')}</span>
              </button>
            ),
          },
          { label: 'Runs', right: true, render: (u) => fmt(u.runs) },
          { label: 'Reveals', right: true, render: (u) => fmt(u.reveals) },
          { label: 'Credits', right: true, render: (u) => <b>{fmt(u.credits)}</b> },
          { label: 'Share', render: (u) => <ShareBar value={share(u.credits, total)} /> },
        ]}
      />
    </TableCardShell>
  );
};

/** Which jobs the credits went to. Picking a row filters the page to that job. */
export const JobsCard = ({ jobs, total, onPick }) => {
  const [rows, footer] = useTopRows(jobs.map((j) => ({ ...j, rowKey: j.id })));
  return (
    <TableCardShell title="Jobs" sub="Sourcing runs and phone reveals per job. Click one to filter the page." footer={footer}>
      <MiniTable
        rows={rows}
        empty="No job used credits in this period."
        onRow={onPick}
        rowLabel="Filter the page to this job"
        columns={[
          {
            label: 'Job',
            render: (j) => (
              <button type="button" className="text-left cursor-pointer" onClick={(e) => { e.stopPropagation(); onPick(j); }}>
                <b className="block">{j.title || 'Deleted job'}</b>
                <span className="text-[10px] text-[#98a1b0]">{j.company || '—'} · last {relativeTime(j.lastAt)}</span>
              </button>
            ),
          },
          { label: 'Runs', right: true, render: (j) => fmt(j.runs) },
          { label: 'Reveals', right: true, render: (j) => fmt(j.reveals) },
          { label: 'Credits', right: true, render: (j) => <b>{fmt(j.credits)}</b> },
          { label: 'Share', render: (j) => <ShareBar value={share(j.credits, total)} /> },
        ]}
      />
    </TableCardShell>
  );
};

/** Every server and key that made calls: local machines show up here. */
export const EnvsCard = ({ envs, config }) => (
  <TableCardShell title="Servers & API keys" sub="Where calls came from. Anything but production spent from a developer machine or another server.">
    <MiniTable
      rows={envs.map((e, i) => ({ ...e, rowKey: `${e.env}-${e.host}-${e.keyId}-${i}` }))}
      empty="No calls in this period."
      columns={[
        {
          label: 'Server',
          render: (e) => (
            <>
              <StatusPill tone={e.env === 'production' ? 'green' : 'amber'}>{e.env || 'unknown'}</StatusPill>
              <span className="block text-[10px] text-[#5d6676] mt-1 whitespace-nowrap">{e.host || '—'}</span>
            </>
          ),
        },
        {
          label: 'Key',
          render: (e) => (
            <>
              <KeyChip id={e.keyId} />
              <span className="block text-[10px] text-[#98a1b0]">
                {e.keyVar || '—'}{config?.keyId && e.keyId && e.keyId !== config.keyId ? ' · not this server’s key' : ''}
              </span>
            </>
          ),
        },
        { label: 'Calls', right: true, render: (e) => fmt(e.calls) },
        { label: 'Credits', right: true, render: (e) => <b>{fmt(e.credits)}</b> },
        { label: 'Last', right: true, render: (e) => relativeTime(e.lastAt) },
      ]}
    />
  </TableCardShell>
);

/** Zepul's own pool against each License Partner's. */
export const PoolsCard = ({ pools, total }) => (
  <TableCardShell title="Candidate pools" sub="Credits spent for Zepul's pool and for each License Partner's">
    <MiniTable
      rows={pools.map((p, i) => ({ ...p, rowKey: p.id || `zepul-${i}` }))}
      empty="No credits spent in this period."
      columns={[
        { label: 'Pool', render: (p) => <b>{p.name}</b> },
        { label: 'Calls', right: true, render: (p) => fmt(p.calls) },
        { label: 'Credits', right: true, render: (p) => <b>{fmt(p.credits)}</b> },
        { label: 'Share', render: (p) => <ShareBar value={share(p.credits, total)} /> },
      ]}
    />
  </TableCardShell>
);

/** Failed calls, grouped by what went wrong. */
export const ErrorsCard = ({ errors }) => (
  <TableCardShell title="Failed calls" sub="DataVertex errors and unreachable requests. Failed calls cost nothing.">
    <MiniTable
      rows={errors.map((e, i) => ({ ...e, rowKey: i }))}
      empty="No failed calls."
      columns={[
        { label: 'Error', render: (e) => <span className="break-words">{e.error || 'Unknown error'}</span> },
        { label: 'Status', render: (e) => (e.status ? e.status : 'No answer') },
        { label: 'Calls', render: (e) => e.ops.map(opLabel).join(', ') },
        { label: 'Times', right: true, render: (e) => <b>{fmt(e.count)}</b> },
        { label: 'Last', right: true, render: (e) => relativeTime(e.lastAt) },
      ]}
    />
  </TableCardShell>
);

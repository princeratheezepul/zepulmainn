import { useMemo, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line } from 'recharts';
import { Card, GhostButton } from '../../../dashboard/DashboardUI';
import { CATEGORIES, fmt, tick, bucketLabel } from './vertexFormat';

const ORDER = CATEGORIES.map((c) => c.key);
const GAP = 2; // surface gap between stacked segments
const RADIUS = 4; // rounded data end

const roundedTop = (x, y, w, h, r) =>
  `M${x},${y + h} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + w - r},${y} Q${x + w},${y} ${x + w},${y + r} L${x + w},${y + h} Z`;

/**
 * One stacked segment. The topmost non-zero segment of a column gets the
 * rounded end; every segment below it gives up 2px at its top as the gap.
 */
const Segment = ({ x, y, width, height, fill, payload, seriesKey }) => {
  if (!height || height <= 0 || !width) return null;
  const above = ORDER.slice(ORDER.indexOf(seriesKey) + 1).some((k) => (payload?.[k] || 0) > 0);
  if (above) {
    const h = Math.max(0, height - GAP);
    return h > 0 ? <rect x={x} y={y + GAP} width={width} height={h} fill={fill} /> : null;
  }
  const r = Math.min(RADIUS, width / 2, height);
  return <path d={roundedTop(x, y, width, height, r)} fill={fill} />;
};

const ChartTooltip = ({ active, payload, label, bucket }) => {
  if (!active || !payload?.length) return null;
  const row = payload[0].payload;
  return (
    <div className="bg-white border border-[#e7ebf2] rounded-lg shadow-[0_8px_25px_#0002] px-3 py-2.5 text-[11px] min-w-[190px]">
      <div className="text-[#778092] mb-1.5">{bucketLabel(label, bucket, true)}</div>
      {[...CATEGORIES].reverse().map((c) => (
        <div key={c.key} className="flex items-center gap-2 py-0.5">
          <span className="inline-block w-3 h-[2px] rounded" style={{ background: c.color }} />
          <b className="tabular-nums text-[#1d2430]">{fmt(row[c.key])}</b>
          <span className="text-[#778092]">{c.label}</span>
        </div>
      ))}
      <div className="border-t border-[#e7ebf2] mt-1.5 pt-1.5 flex justify-between gap-3">
        <span className="text-[#778092]">Total · {fmt(row.calls)} calls</span>
        <b className="tabular-nums">{fmt(row.total)}</b>
      </div>
    </div>
  );
};

const Legend = ({ totals }) => (
  <div className="flex flex-wrap gap-x-5 gap-y-2">
    {CATEGORIES.map((c) => (
      <span key={c.key} className="flex items-center gap-2 text-[11px] text-[#5d6676]" title={c.hint}>
        <span className="inline-block w-[10px] h-[10px] rounded-[3px]" style={{ background: c.color }} />
        {c.label}
        <b className="text-[#1d2430] tabular-nums">{fmt(totals[c.key])}</b>
      </span>
    ))}
  </div>
);

const SeriesTable = ({ series, bucket }) => (
  <div className="overflow-x-auto max-h-[300px] overflow-y-auto border border-[#e7ebf2] rounded-lg">
    <table className="w-full border-collapse text-[11px]">
      <thead className="sticky top-0 bg-[#fbfcfd]">
        <tr>
          {['Period', ...CATEGORIES.map((c) => c.label), 'Total', 'Calls', 'Balance after'].map((h) => (
            <th key={h} className="text-left px-3 py-2 border-b border-[#e7ebf2] text-[9px] uppercase font-bold text-[#8991a0]">{h}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {[...series].reverse().map((r) => (
          <tr key={r.key} className="border-b border-[#f0f2f5] last:border-0">
            <td className="px-3 py-1.5 whitespace-nowrap">{bucketLabel(r.key, bucket, true)}</td>
            {CATEGORIES.map((c) => (
              <td key={c.key} className="px-3 py-1.5 tabular-nums">{fmt(r[c.key])}</td>
            ))}
            <td className="px-3 py-1.5 tabular-nums font-bold">{fmt(r.total)}</td>
            <td className="px-3 py-1.5 tabular-nums">{fmt(r.calls)}</td>
            <td className="px-3 py-1.5 tabular-nums">{fmt(r.balance)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/** Credits per hour, day or week, stacked by what they bought. */
export const VertexCreditsChart = ({ series, bucket }) => {
  const [asTable, setAsTable] = useState(false);
  const totals = useMemo(
    () => Object.fromEntries(ORDER.map((k) => [k, series.reduce((n, r) => n + (r[k] || 0), 0)])),
    [series]
  );
  const empty = !series.some((r) => r.total > 0 || r.calls > 0);
  const per = bucket === 'hour' ? 'hour' : bucket === 'week' ? 'week' : 'day';

  return (
    <Card className="p-[17px]">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div>
          <b className="text-sm">Credits per {per}</b>
          <div className="text-[11px] text-[#778092] mt-0.5">What each credit bought. Hover a column for the split.</div>
        </div>
        <GhostButton onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? 'Show chart' : 'Show table'}
        </GhostButton>
      </div>
      <Legend totals={totals} />
      <div className="mt-4">
        {asTable ? (
          <SeriesTable series={series} bucket={bucket} />
        ) : empty ? (
          <div className="h-[220px] grid place-items-center text-[11px] text-[#778092]">No DataVertex calls in this period.</div>
        ) : (
          <div className="h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%">
                <CartesianGrid vertical={false} stroke="#eef1f5" />
                <XAxis
                  dataKey="key"
                  tickFormatter={(k) => bucketLabel(k, bucket)}
                  tick={{ fontSize: 10, fill: '#778092' }}
                  tickLine={false}
                  axisLine={{ stroke: '#d5dbe5' }}
                  minTickGap={18}
                />
                <YAxis
                  tickFormatter={tick}
                  tick={{ fontSize: 10, fill: '#778092' }}
                  tickLine={false}
                  axisLine={false}
                  allowDecimals={false}
                  width={44}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(2, 75, 255, 0.05)' }}
                  content={(props) => <ChartTooltip {...props} bucket={bucket} />}
                  isAnimationActive={false}
                />
                {CATEGORIES.map((c) => (
                  <Bar
                    key={c.key}
                    dataKey={c.key}
                    name={c.label}
                    stackId="credits"
                    fill={c.color}
                    maxBarSize={24}
                    isAnimationActive={false}
                    shape={(props) => <Segment {...props} seriesKey={c.key} />}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </Card>
  );
};

const BalanceTooltip = ({ active, payload, bucket }) => {
  if (!active || !payload?.length) return null;
  const row = payload[0].payload;
  return (
    <div className="bg-white border border-[#e7ebf2] rounded-lg shadow-[0_8px_25px_#0002] px-2.5 py-1.5 text-[11px]">
      <b className="tabular-nums">{fmt(row.balance)}</b>
      <span className="text-[#778092]"> left · {bucketLabel(row.key, bucket, true)}</span>
    </div>
  );
};

/**
 * The balance at the end of each bucket, from the readings calls came back
 * with. The values are also in the chart's table view.
 */
export const BalanceSparkline = ({ series, bucket }) => {
  const points = series.filter((r) => r.balance != null);
  if (points.length < 2) return null;
  const last = points.length - 1;
  return (
    <div className="h-[56px] mt-3">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points} margin={{ top: 8, right: 8, bottom: 4, left: 8 }}>
          <YAxis hide domain={['dataMin', 'dataMax']} />
          <Tooltip
            cursor={{ stroke: '#c7d0de', strokeWidth: 1 }}
            content={(props) => <BalanceTooltip {...props} bucket={bucket} />}
            isAnimationActive={false}
          />
          <Line
            type="monotone"
            dataKey="balance"
            stroke="#024bff"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            isAnimationActive={false}
            dot={(p) =>
              p.index === last ? (
                <circle key="end" cx={p.cx} cy={p.cy} r={4} fill="#024bff" stroke="#ffffff" strokeWidth={2} />
              ) : (
                <g key={p.index} />
              )
            }
            activeDot={{ r: 4, fill: '#024bff', stroke: '#ffffff', strokeWidth: 2 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
};

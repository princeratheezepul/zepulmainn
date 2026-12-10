/**
 * The DataVertex usage report as an A4 PDF. Same approach as
 * utils/zepPrepGenerator.js: build a print-ready HTML document from the report
 * the server returns, open it in a new window and call window.print(), so the
 * browser's "Save as PDF" writes the file. Text stays text and the charts are
 * inline SVG, so the PDF is sharp and searchable.
 *
 * buildVertexReportHtml(report) is pure (no DOM), for tests and previews.
 */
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

const esc = (v) =>
  String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const METHOD_COLORS = { profile_first: '#f47230', contact_first: '#024bff' };

const table = (cols, rows, { foot, cls = '' } = {}) => `
  <table class="${cls}">
    <thead><tr>${cols.map((c) => `<th class="${c.right ? 'r' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows
      .map((row) => `<tr>${row.map((cell, j) => `<td class="${cols[j]?.right ? 'r' : ''}">${cell}</td>`).join('')}</tr>`)
      .join('')}</tbody>
    ${foot ? `<tfoot><tr>${foot.map((cell, j) => `<td class="${cols[j]?.right ? 'r' : ''}">${cell}</td>`).join('')}</tr></tfoot>` : ''}
  </table>`;

const section = (num, title, body, lead) => `
  <section>
    <h2><span class="num">${num}</span>${esc(title)}</h2>
    ${lead ? `<p class="lead">${lead}</p>` : ''}
    ${body}
  </section>`;

/* ---- Charts (inline SVG) ------------------------------------------------- */

const truncate = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Horizontal bars: credits per job, strong candidates at the right. */
const jobsChart = (jobs) => {
  const list = jobs.slice(0, 20);
  if (!list.length) return '';
  const max = Math.max(...list.map((j) => j.credits), 1);
  const lead = list[0];
  const x0 = 270, w = 290, y0 = 34, rh = 22;
  const H = y0 + list.length * rh + 8;
  const rows = list
    .map((j, i) => {
      const y = y0 + i * rh;
      const bw = Math.max(1, (j.credits / max) * w);
      const dry = j.strong === 0 && j.credits >= 100;
      const label = truncate(j.title, 34);
      const sub = truncate(j.company || 'no company', 18);
      return `
      <text x="${x0 - 8}" y="${y + 14}" text-anchor="end" class="t">${esc(label)}<tspan class="m"> · ${esc(sub)}</tspan></text>
      <rect x="${x0}" y="${y + 4}" width="${bw.toFixed(1)}" height="${rh - 8}" rx="2" fill="${j === lead ? '#024bff' : dry ? '#e8a0a0' : '#c3c8d0'}"/>
      <text x="${(x0 + bw + 5).toFixed(1)}" y="${y + 14}" class="t">${n0(j.credits)}</text>
      <text x="676" y="${y + 14}" text-anchor="end" class="${j.strong === 0 ? 'bad' : 't'}">${n0(j.strong)}</text>`;
    })
    .join('');
  return `
  <svg viewBox="0 0 680 ${H}" width="100%" role="img" aria-label="Credits by job">
    <text x="${x0}" y="20" class="m">Credits used</text>
    <text x="676" y="20" text-anchor="end" class="m">Strong candidates</text>
    <line x1="${x0}" x2="${x0}" y1="${y0}" y2="${y0 + list.length * rh}" stroke="#9aa3b2" stroke-width="0.6"/>
    ${rows}
  </svg>${jobs.length > list.length ? `<p class="small">Showing the top ${list.length} of ${jobs.length} jobs; all are in the table below.</p>` : ''}`;
};

/** Stacked bars per day, one colour per sourcing method. */
const dailyChart = (days, methods) => {
  if (!days.length) return '';
  const keys = methods.map((m) => m.key);
  const max = Math.max(...days.map((d) => d.credits), 1);
  const left = 34, right = 676, y0 = 26, base = 214;
  const band = (right - left) / days.length;
  const bw = Math.max(2, Math.min(34, band * 0.62));
  const every = Math.ceil(days.length / 16);
  const y = (v) => base - (v / max) * (base - y0);
  const peak = days.reduce((a, d) => (d.credits > a.credits ? d : a), days[0]);
  const bars = days
    .map((d, i) => {
      const x = left + i * band + (band - bw) / 2;
      let top = base;
      const segs = keys
        .map((k) => {
          const v = d[k] || 0;
          if (!v) return '';
          const h = (v / max) * (base - y0);
          top -= h;
          return `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${METHOD_COLORS[k]}"/>`;
        })
        .join('');
      const value = d.credits && (days.length <= 31 || d === peak) ? `<text x="${(x + bw / 2).toFixed(1)}" y="${(y(d.credits) - 4).toFixed(1)}" text-anchor="middle" class="${d === peak ? 'tb' : 't'}">${n0(d.credits)}</text>` : '';
      const label = i % every === 0 ? `<text x="${(x + bw / 2).toFixed(1)}" y="${base + 14}" text-anchor="middle" class="m">${esc(dayLabel(d.key))}</text>` : '';
      return segs + value + label;
    })
    .join('');
  const legend = keys
    .map((k, i) => `<rect x="${left + i * 120}" y="236" width="9" height="9" fill="${METHOD_COLORS[k]}"/><text x="${left + i * 120 + 14}" y="244" class="m">${esc(METHOD_SHORT[k])}</text>`)
    .join('');
  return `
  <svg viewBox="0 0 680 252" width="100%" role="img" aria-label="Credits per day">
    <line x1="${left}" x2="${right}" y1="${base}" y2="${base}" stroke="#9aa3b2" stroke-width="0.6"/>
    ${bars}
    ${legend}
  </svg>`;
};

/* ---- Sections ------------------------------------------------------------ */

const summary = (r) => {
  const { account: acc, accounting: a, totals, range } = r;
  const tz = range.tz;
  const rows = [];
  if (a) {
    rows.push([`Bought on ${esc(dateLabel(a.since, tz))}`, n0(a.credits)]);
    if (a.laterPurchases) rows.push(['Bought in later purchases', n0(a.laterPurchases)]);
  }
  if (Number.isFinite(acc?.purchased)) rows.push(['Bought in total, all time', n0(acc.purchased)]);
  if (Number.isFinite(acc?.remaining)) rows.push([`Left now (DataVertex, ${esc(dateTimeLabel(acc.checkedAt || r.generatedAt, tz))} ${esc(tzShort(tz))})`, n0(acc.remaining)]);
  if (a) rows.push([`Used since ${esc(dateLabel(a.since, tz))}`, span(a.used)]);
  rows.push(['Traced to sourcing runs in our database', n0(totals.credits)]);
  if (totals.revealCredits) rows.push(['Phone reveals (credit log)', n0(totals.revealCredits)]);
  if (totals.otherCredits) rows.push(['Other logged calls', n0(totals.otherCredits)]);
  if (a) rows.push(['Not traced in our records', span(a.untraced)]);
  return section(
    1,
    'Summary',
    `${table([{ label: 'Measure' }, { label: 'Credits', right: true }], rows, { cls: 'narrow' })}
     <p>${esc(boughtSentence(r))}</p>
     ${a && !a.exact ? `<p class="small">Used is a range because the balance just before the purchase wasn't recorded: up to ${n0(a.leftover.high)} credits may have been left from earlier purchases.</p>` : ''}`,
    esc(leadSentence(r)),
  );
};

const flagsSection = (r) =>
  r.flags.length
    ? section(2, 'What to look at', `<ul class="flags">${r.flags.map((f) => `<li class="${f.tone}">${esc(f.text)}</li>`).join('')}</ul>`)
    : '';

const usesSection = (r) => {
  const tz = r.range.tz;
  const rows = r.uses.map((u) => [
    `<b>${esc(u.label)}</b>${u.hint ? `<div class="small">${esc(u.hint)}</div>` : ''}`,
    u.from ? `${esc(dateLabel(u.from, tz))} – ${esc(dateLabel(u.to, tz))}` : '–',
    u.runs == null ? '–' : n0(u.runs),
    u.range ? span(u.range) : n0(u.credits),
    r.accounting ? pctSpan(u.shareOfBought) : '–',
  ]);
  return section(
    3,
    'Where the credits went',
    table([{ label: 'Use' }, { label: 'Dates' }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: r.accounting ? `Share of ${n0(r.accounting.bought)}` : 'Share', right: true }], rows),
    r.accounting
      ? `Sourcing used ${n0(r.totals.credits)} credits we can trace${r.accounting.untraced.high > 0 ? `; ${span(r.accounting.untraced)} more left the account with no record in our app` : ''}.`
      : `Sourcing used ${n0(r.totals.credits)} credits in this period.`,
  );
};

const searchesSection = (r) => {
  const ms = r.methods;
  const t = r.totals;
  if (!ms.length) return section(4, 'Searches and what each one cost', '<p>No sourcing runs in this period.</p>');
  const est = (m) => m.searchesEstimated === 0;
  const allExact = t.searchesEstimated === 0;
  const line = (label, f, total) => [esc(label), ...ms.map(f), total];
  const rows = [
    line('Sourcing runs', (m) => n0(m.runs), n0(t.runs)),
    line('Searches (requests that returned profiles)', (m) => approx(m.searches, est(m)), approx(t.searches, allExact)),
    line('Searches per run', (m) => approx(m.searchesPerRun, est(m), n1), approx(t.searchesPerRun, allExact, n1)),
    line('New profiles returned', (m) => n0(m.found), n0(t.found)),
    line('New profiles per search', (m) => approx(m.perSearch, est(m), n1), approx(t.perSearch, allExact, n1)),
    line('Price of one search', (m) => (m.key === 'contact_first' ? '2 credits new, 1 per next page' : '2 credits'), '–'),
    line('Credits spent on searches', (m) => approx(m.searchCredits, m.estimated === 0), approx(t.searchCredits, t.estimated === 0)),
    line('Average credits per search', (m) => approx(m.creditsPerSearch, m.estimated === 0, n1), approx(t.creditsPerSearch, t.estimated === 0, n1)),
    line('Full profiles bought', (m) => n0(m.profilesBought), n0(t.profilesBought)),
    line('Strong candidates', (m) => n0(m.strong), n0(t.strong)),
    line('Below-bar candidates returned', (m) => n0(m.partial), n0(t.partial)),
    line('Credits per strong candidate', (m) => n1(m.perStrong), n1(t.perStrong)),
  ];
  const cols = [{ label: 'Measure' }, ...ms.map((m) => ({ label: `${m.label}, ${dateLabel(m.firstAt, r.range.tz)} – ${dateLabel(m.lastAt, r.range.tz)}`, right: true })), { label: 'Total', right: true }];

  const typeCols = [{ label: 'Credits spent on' }, { label: 'Price each' }, ...ms.map((m) => ({ label: m.label, right: true })), { label: 'Total', right: true }, { label: 'Share', right: true }];
  const exact = t.estimated === 0;
  const total = r.types.reduce((n, x) => n + x.credits, 0);
  const typeRows = r.types.map((x) => [
    esc(x.label),
    esc(x.price || '–'),
    ...ms.map((m) => (x.byMethod[m.key] == null ? '–' : approx(x.byMethod[m.key], exact || x.key === 'profiles'))),
    approx(x.credits, exact || x.key === 'profiles' || x.key === 'reveals' || x.key === 'other'),
    pctText(x.share),
  ]);
  const perSearchProfiles = t.searches ? n1(t.profilesBought / t.searches) : '—';
  const perSearchStrong = t.searches ? n1(t.strong / t.searches) : '—';
  return section(
    4,
    'Searches and what each one cost',
    `${table(cols, rows)}
     <p class="small">A search returns up to 100 people. "New" leaves out people an earlier search in the same run had already returned.${allExact ? '' : ' Profile-first runs didn\'t record how many searches they made; ≈ figures are worked out from each run\'s credits.'}</p>
     <h3>Credits by type</h3>
     ${table(typeCols, typeRows, { foot: ['Total', '', ...ms.map((m) => n0(m.credits)), n0(total), '100%'] })}
     <p>On average, each search led to ${perSearchProfiles} full profiles bought and ${perSearchStrong} strong candidates.</p>`,
    `We ran ${approx(t.searches, allExact)} searches. Each returned about ${n1(t.perSearch)} new profiles and cost ${n1(t.creditsPerSearch)} credits on average, so searching was ${pctText(t.traced ? (t.searchCredits / t.traced) * 100 : null)} of traced spend.`,
  );
};

const dailySection = (r) => {
  const peak = r.days.reduce((a, d) => (d.credits > (a?.credits || 0) ? d : a), null);
  const active = r.days.filter((d) => d.credits > 0).length;
  const last = [...r.days].reverse().find((d) => d.credits > 0);
  return section(
    5,
    'Daily usage',
    `<div class="chart">
       ${peak ? `<div class="chart-title">Traced spend peaked at ${n0(peak.credits)} credits on ${esc(dayLabel(peak.key))}</div>` : ''}
       ${dailyChart(r.days, r.methods)}
       <p class="small">Credits per day (${esc(tzShort(r.range.tz))}) from saved sourcing runs. Untraced credits can't be dated, so they aren't shown.</p>
     </div>`,
    active
      ? `Traced credits were spent on ${active} day${active === 1 ? '' : 's'}${last ? `; the last sourcing run was on ${esc(dayLabel(last.key))}` : ''}.`
      : 'No traced spend in this period.',
  );
};

const jobsSection = (r) => {
  const top = r.jobs.slice(0, 5);
  const topShare = r.totals.credits ? Math.round((top.reduce((n, j) => n + j.credits, 0) / r.totals.credits) * 100) : 0;
  const jobRows = r.jobs.map((j) => [
    `<b>${esc(j.title)}</b><div class="small">${esc([j.company || 'No company', j.account].filter(Boolean).join(' · '))}</div>`,
    n0(j.runs),
    n0(j.credits),
    approx(j.searches, j.searchesEstimated === 0),
    n0(j.found),
    j.strong === 0 ? `<span class="bad">0</span>` : n0(j.strong),
    n0(j.partial),
  ]);
  const roll = (rows, nameOf) => {
    const total = rows.reduce((n, x) => n + x.credits, 0);
    return table(
      [{ label: 'Name' }, { label: 'Jobs', right: true }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: 'Share', right: true }, { label: 'Strong', right: true }],
      rows.map((x) => [esc(nameOf(x)), n0(x.jobs), n0(x.runs), n0(x.credits), pctText(total ? (x.credits / total) * 100 : null), n0(x.strong)]),
    );
  };
  return section(
    6,
    'Usage by job and account',
    `<div class="chart">${jobsChart(r.jobs)}</div>
     ${table([{ label: 'Job' }, { label: 'Runs', right: true }, { label: 'Credits', right: true }, { label: 'Searches', right: true }, { label: 'Results', right: true }, { label: 'Strong', right: true }, { label: 'Below bar', right: true }], jobRows)}
     <h3>By company</h3>${roll(r.companies, (x) => x.company || 'No company set')}
     <h3>By manager account</h3>${roll(r.accounts, (x) => x.account)}`,
    r.jobs.length > 5
      ? `The top ${top.length} of ${r.jobs.length} jobs used ${topShare}% of the traced credits.`
      : `${r.jobs.length} job${r.jobs.length === 1 ? '' : 's'} used the traced credits.`,
  );
};

const profilesSection = (r) => {
  const p = r.profiles;
  const rows = [
    ['Full profiles saved to ZepDB', n0(p.saved)],
    ['… with a personal email', n0(p.withEmail)],
    ['… with a phone number', n0(p.withPhone)],
    ['Added to jobs as candidates', n0(p.addedToJobs)],
    ...p.statuses.map((s) => [`… ${esc(statusLabel(s.status).toLowerCase())}`, n0(s.n)]),
  ];
  return section(7, 'Profiles fetched', table([{ label: 'Measure' }, { label: 'Profiles', right: true }], rows, { cls: 'narrow' }));
};

const runsSection = (r) => {
  const tz = r.range.tz;
  const e = (show) => (show ? '≈' : '');
  const rows = r.runs.map((x) => {
    const s = x.split;
    return [
      esc(dateTimeLabel(x.at, tz)),
      `${esc(x.title)}${x.outcome && x.outcome !== 'completed' ? `<div class="small">${esc(OUTCOME_LABELS[x.outcome] || x.outcome)}</div>` : ''}`,
      esc(METHOD_SHORT[x.method]),
      `${e(!s.searchesExact)}${n0(s.searches)}`,
      n0(x.found),
      s.searches ? `${e(!s.searchesExact)}${perSearchText(x.found, s.searches)}` : '–',
      `${e(!s.exact)}${n0(s.searchCredits)}`,
      `${e(!s.exact)}${n0(s.profilesBought)}`,
      `${e(!s.exact)}${n0(s.contactCredits)}`,
      `<b>${n0(x.credits)}</b>`,
      x.strong === 0 ? '<span class="bad">0</span>' : n0(x.strong),
    ];
  });
  return section(
    8,
    'Every run, newest first',
    table(
      [
        { label: `Date (${tzShort(tz)})` }, { label: 'Job' }, { label: 'Method' }, { label: 'Searches', right: true },
        { label: 'Results', right: true }, { label: 'Per search', right: true }, { label: 'Search cr.', right: true },
        { label: 'Profiles', right: true }, { label: 'Contact cr.', right: true }, { label: 'Credits', right: true }, { label: 'Strong', right: true },
      ],
      rows,
      { cls: 'dense' },
    ) + '<p class="small">≈ marks an estimate. Runs before the credit log have exact totals; their split into searches, profiles and contact details is estimated.</p>',
  );
};

const notesSection = (r) => {
  const p = r.config.prices;
  const prices = table(
    [{ label: 'DataVertex call' }, { label: 'Credits', right: true }, { label: 'Charged when' }],
    [
      ['Search by job description, first page (up to 100 results)', p.search, 'results come back'],
      ['Each further search page', p.page, 'results come back'],
      ['Personal email', p.email, 'an email is found'],
      ['Mobile phone', p.phone, 'a phone is found'],
      ['Detailed profile (needed to score a candidate)', p.profile, 'a profile is found'],
      ['Account balance', 0, 'never'],
    ].map(([a, b, c]) => [esc(a), n0(b), esc(c)]),
  );
  return section(
    9,
    'How the figures were worked out',
    `<ul class="notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
     <h3>DataVertex prices</h3>${prices}
     <p class="small">A sourcing run stops at 25 strong candidates, after 10 search pages, or at ${n0(r.config.runBudget)} credits.</p>`,
  );
};

const CSS = `
  @page { size: A4; margin: 15mm 14mm 16mm; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: #1d2430; font-size: 9.6pt; line-height: 1.45; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  header { border-bottom: 1.2pt solid #024bff; padding-bottom: 8pt; margin-bottom: 12pt; }
  .eyebrow { font-size: 7.6pt; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: #024bff; }
  h1 { font-size: 20pt; margin: 3pt 0 2pt; letter-spacing: -0.02em; }
  .meta { color: #667085; font-size: 8.4pt; }
  section { margin-top: 14pt; }
  h2 { font-size: 13pt; margin: 0 0 5pt; break-after: avoid; display: flex; align-items: baseline; gap: 7pt; }
  h2 .num { font-size: 9pt; color: #024bff; font-weight: 700; }
  h3 { font-size: 10pt; margin: 11pt 0 4pt; break-after: avoid; }
  p { margin: 5pt 0; }
  p.lead { font-weight: 600; font-size: 10.4pt; }
  .small { font-size: 7.8pt; color: #667085; }
  table { width: 100%; border-collapse: collapse; margin: 6pt 0; font-size: 8.4pt; }
  table.narrow { width: 70%; break-inside: avoid; }
  .chart { break-inside: avoid; }
  table.dense { font-size: 7.4pt; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th { text-align: left; font-weight: 600; color: #5d6676; background: #f3f5f8; border: 0.5pt solid #e1e5ec; padding: 4pt 5pt; font-size: 7.6pt; }
  td { border: 0.5pt solid #e1e5ec; padding: 3.5pt 5pt; vertical-align: top; }
  table.dense td, table.dense th { padding: 2.5pt 3.5pt; }
  .r { text-align: right; font-variant-numeric: tabular-nums; }
  tfoot td { font-weight: 700; background: #fafbfc; }
  .bad { color: #c03c3c; font-weight: 700; }
  ul.flags { list-style: none; padding: 0; margin: 4pt 0; }
  ul.flags li { padding: 4pt 0 4pt 12pt; position: relative; border-bottom: 0.5pt solid #eef0f4; }
  ul.flags li::before { content: ""; position: absolute; left: 0; top: 8.5pt; width: 6pt; height: 6pt; border-radius: 50%; background: #024bff; }
  ul.flags li.amber::before { background: #d88a00; }
  ul.flags li.red::before { background: #d84c4c; }
  ul.notes { padding-left: 14pt; margin: 4pt 0; }
  ul.notes li { margin: 2.5pt 0; }
  .chart-title { font-weight: 700; font-size: 10pt; margin: 4pt 0 2pt; }
  svg { display: block; margin: 4pt 0; break-inside: avoid; }
  svg text { font-family: inherit; font-size: 9px; fill: #1d2430; }
  svg text.m, svg tspan.m { fill: #778092; }
  svg text.tb { font-weight: 700; }
  svg text.bad { fill: #c03c3c; font-weight: 700; }
  footer { margin-top: 16pt; border-top: 0.5pt solid #e1e5ec; padding-top: 5pt; font-size: 7.6pt; color: #98a1b0; }
`;

/** The whole report as a print-ready HTML document. */
export const buildVertexReportHtml = (r) => {
  const tz = r.range.tz;
  const title = `DataVertex Credit Usage Report – ${dateLabel(r.range.from, tz)} to ${dateLabel(r.range.to, tz)}`;
  const body = `
    <header>
      <div class="eyebrow">Zepul · DataVertex sourcing credits</div>
      <h1>DataVertex Credit Usage Report</h1>
      <div class="meta">${esc(periodLabel(r))} · ${esc(dateLabel(r.range.from, tz))} – ${esc(dateLabel(r.range.to, tz))} · generated ${esc(stampLabel(r.generatedAt, tz))}</div>
    </header>
    ${summary(r)}
    ${flagsSection(r)}
    ${usesSection(r)}
    ${searchesSection(r)}
    ${dailySection(r)}
    ${jobsSection(r)}
    ${profilesSection(r)}
    ${runsSection(r)}
    ${notesSection(r)}
    <footer>Generated from the Zepul admin dashboard (DataVertex Usage → Usage report) on ${esc(stampLabel(r.generatedAt, tz))}. Balances from DataVertex; runs, profiles and calls from the Zepul production database.</footer>`;
  return {
    title,
    html: `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${esc(title)}</title>
    <style>${CSS}</style>
  </head>
  <body>${body}</body>
</html>`,
  };
};

/**
 * Open the report in a print window; the browser's "Save as PDF" writes the
 * file (named after the document title).
 */
export const downloadVertexReportPdf = (report) => {
  const { html } = buildVertexReportHtml(report);
  const win = window.open('', '_blank', 'width=960,height=760');
  if (!win) throw new Error('Allow pop-ups for this site to download the PDF.');
  win.document.open();
  win.document.write(html.replace('</body>', `<script>
      window.onload = function () {
        setTimeout(function () {
          window.print();
          setTimeout(function () { window.close(); }, 400);
        }, 350);
      };
    </script></body>`));
  win.document.close();
};

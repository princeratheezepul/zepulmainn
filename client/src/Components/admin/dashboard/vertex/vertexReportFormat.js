/**
 * Wording and number formats shared by the DataVertex usage report tab and its
 * PDF, so the page and the file say the same thing.
 */

export const n0 = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : Math.round(Number(n)).toLocaleString('en-US'));

export const n1 = (n) =>
  n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 });

/** Profiles per search: "<1" rather than "0" when a few searches found almost nobody new. */
export const perSearchText = (found, searches) => (!searches ? '—' : found > 0 && found / searches < 1 ? '<1' : n0(found / searches));

/** "≈52" for an estimate, "52" when exact. */
export const approx = (n, exact, f = n0) => (n == null ? '—' : `${exact ? '' : '≈'}${f(n)}`);

/** A { low, high } range: "4,690" or "4,690 – 5,014". */
export const span = (r, f = n0) => (!r ? '—' : r.low === r.high ? f(r.low) : `${f(r.low)} – ${f(r.high)}`);

export const pctText = (n) => (n == null ? '—' : `${Math.round(n)}%`);

/** A share that may be a range: "19%" or "19 – 25%". */
export const pctSpan = (r) => {
  if (r == null) return '—';
  if (typeof r === 'number') return pctText(r);
  return Math.round(r.low) === Math.round(r.high) ? pctText(r.low) : `${Math.round(r.low)} – ${Math.round(r.high)}%`;
};

const fmtIn = (tz, opts) => {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || undefined, ...opts });
  } catch {
    return new Intl.DateTimeFormat('en-GB', opts);
  }
};

/** "25 Nov 2026" in the report's zone. */
export const dateLabel = (iso, tz) => (iso ? fmtIn(tz, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)) : '—');

/** "3 Dec, 17:48" in the report's zone. */
export const dateTimeLabel = (iso, tz) =>
  iso ? fmtIn(tz, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)) : '—';

/** A day key ("2026-11-25") as "25 Nov". */
export const dayLabel = (key) => {
  if (!key) return '';
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
};

/** "Mon 7 Dec 2026, 14:31" for when the report was made. */
export const stampLabel = (iso, tz) =>
  iso ? fmtIn(tz, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)) : '—';

export const tzShort = (tz) => (tz === 'Asia/Kolkata' ? 'IST' : tz || 'UTC');

export const OUTCOME_LABELS = {
  completed: 'Completed',
  aborted: 'Page closed',
  out_of_credits: 'Out of credits',
  failed: 'Failed',
};

export const METHOD_SHORT = { profile_first: 'Profile-first', contact_first: 'Contact-first' };

export const STATUS_LABELS = {
  submitted: 'Submitted',
  shortlisted: 'Shortlisted',
  rejected: 'Rejected',
};

export const statusLabel = (s) => STATUS_LABELS[s] || String(s || 'Unknown').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** The period in words, e.g. "Since the 5,000-credit purchase on 25 Nov 2026". */
export const periodLabel = (report) => {
  if (!report) return '';
  const tz = report.range.tz;
  if (report.purchase) return `Since the ${n0(report.purchase.credits)}-credit purchase on ${dateLabel(report.purchase.at, tz)}`;
  return `${dateLabel(report.range.from, tz)} – ${dateLabel(report.range.to, tz)}`;
};

/** The report's opening sentence: the answer, with its numbers. */
export const leadSentence = (report) => {
  const { accounting: a, account, totals, range } = report;
  if (a) {
    const used = a.used.low === a.used.high ? `${n0(a.used.low)}` : `at least ${n0(a.used.low)}`;
    return `The DataVertex account has ${n0(a.remaining)} credits left, so ${used} of the ${n0(a.bought)} credits bought since ${dateLabel(a.since, range.tz)} are used (${pctText(a.usedPct.low)}${a.used.low === a.used.high ? '' : ' or more'}).`;
  }
  const left = Number.isFinite(account?.remaining) ? ` The account has ${n0(account.remaining)} credits left.` : '';
  return `${n0(totals.traced)} credits were traced to ${n0(totals.runs)} sourcing run${totals.runs === 1 ? '' : 's'} on ${n0(totals.jobs)} job${totals.jobs === 1 ? '' : 's'} between ${dateLabel(range.from, range.tz)} and ${dateLabel(range.to, range.tz)}.${left}`;
};

/** The second paragraph: what the credits bought. */
export const boughtSentence = (report) => {
  const { totals, profiles } = report;
  if (!totals.runs) return 'No sourcing runs in this period.';
  return `${n0(totals.runs)} sourcing runs on ${n0(totals.jobs)} jobs made ${approx(totals.searches, totals.searchesEstimated === 0)} searches, scanned ${n0(totals.found)} search results and bought ${n0(profiles.saved)} full profiles, now saved in ZepDB. ${n0(totals.strong)} candidates passed the quality bar with contact details; ${n0(totals.partial)} more came back below the bar.`;
};

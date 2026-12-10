/** Labels, formatters and the API helper shared by the DataVertex usage dashboard. */
import { API, readAuth } from '../../../dashboard/dashboardUtils';

/* ---- What the credits bought --------------------------------------------- */

// The chart's three cost groups, in stack order (bottom to top). Colours are
// categorical slots 1-3, checked with the dataviz palette validator against
// the white card surface (CVD-adjacent ΔE 12.6). Orange and aqua sit below 3:1
// contrast on white, so the chart always offers a table view.
export const CATEGORIES = [
  { key: 'contacts', label: 'Contact details', color: '#024bff', hint: 'Emails (3) and phones (6) bought while sourcing' },
  { key: 'search', label: 'Searches & profiles', color: '#f47230', hint: 'Search pages (1–2) and full profiles (1)' },
  { key: 'reveals', label: 'Phone reveals', color: '#00b894', hint: 'Numbers revealed from a shortlist (6)' },
];

export const OPS = {
  contact_lookup: { label: 'Contact lookups', hint: 'Email 3 + phone 6 credits, each only when found', hit: 'had email or phone' },
  search: { label: 'JD searches', hint: 'First page of a search: 2 credits when it returns profiles', hit: 'returned profiles' },
  search_page: { label: 'More search pages', hint: 'Each further page of 100 profiles: 1 credit', hit: 'returned profiles' },
  profile_lookup: { label: 'Profile lookups', hint: 'Full profile used to score a candidate: 1 credit', hit: 'profile found' },
  phone_lookup: { label: 'Phone reveals', hint: 'Phone number from a shortlist: 6 credits when found', hit: 'phone found' },
};

export const opLabel = (op) => OPS[op]?.label || op || '—';

export const FEATURES = { sourcing: 'Sourcing', reveal_phone: 'Phone reveal', other: 'Other' };

export const OUTCOMES = {
  completed: { label: 'Completed', tone: 'green' },
  aborted: { label: 'Page closed', tone: 'amber' },
  out_of_credits: { label: 'Out of credits', tone: 'red' },
  failed: { label: 'Failed', tone: 'red' },
  unrecorded: { label: 'No record', tone: 'grey' },
};

/** What a logged call came back with, in words. */
export const callResult = (c) => {
  if (!c.ok) return `Error${c.status ? ` ${c.status}` : ''}${c.error ? `: ${c.error}` : ''}`;
  const f = c.found || {};
  switch (c.op) {
    case 'search':
    case 'search_page':
      return `${fmt(f.profiles || 0)} profiles`;
    case 'contact_lookup':
      if (f.email && f.phone) return 'Email + phone';
      if (f.email) return 'Email';
      if (f.phone) return 'Phone';
      return 'Nothing found';
    case 'profile_lookup':
      return f.profile ? 'Profile' : 'Not found';
    case 'phone_lookup':
      return f.phone ? 'Phone found' : 'No phone';
    default:
      return '—';
  }
};

/* ---- Numbers and dates ---------------------------------------------------- */

export const fmt = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString());

const compactFormat = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
/** Axis ticks: in full under 10,000, compact above. */
export const tick = (n) => (Math.abs(n) >= 10000 ? compactFormat.format(n) : Number(n).toLocaleString());

export const percent = (n) => (n == null ? '—' : `${n}%`);

export const share = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

export const when = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

export const duration = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
};

const MONTH = { month: 'short', day: 'numeric' };

/** Axis / tooltip label for a series bucket key from the server. */
export const bucketLabel = (key, bucket, long = false) => {
  if (!key) return '';
  if (bucket === 'hour') {
    const [day, hour] = key.split('T');
    const d = new Date(`${day}T00:00:00`);
    const time = `${hour}:00`;
    return long ? `${d.toLocaleDateString(undefined, MONTH)}, ${time}` : time;
  }
  const d = new Date(`${key}T00:00:00`);
  const date = d.toLocaleDateString(undefined, MONTH);
  return bucket === 'week' ? (long ? `Week of ${date}` : date) : date;
};

/* ---- Range ---------------------------------------------------------------- */

export const RANGES = [
  { key: 'today', label: 'Today', days: 1 },
  { key: '7d', label: '7 days', days: 7 },
  { key: '30d', label: '30 days', days: 30 },
  { key: '90d', label: '90 days', days: 90 },
  { key: 'all', label: 'All time' },
];

/** From local midnight `days - 1` days ago until now; all time has no start. */
export const rangeBounds = (key, now = new Date()) => {
  const range = RANGES.find((r) => r.key === key);
  if (!range?.days) return { from: null, to: now };
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() - (range.days - 1));
  return { from, to: now };
};

export const timeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/* ---- API ------------------------------------------------------------------ */

export const usageQuery = (params) => {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v === null || v === undefined || v === '') return;
    q.set(k, v instanceof Date ? v.toISOString() : String(v));
  });
  return q.toString();
};

const BASE = `${API}/api/admin/vertex-usage`;

const authHeaders = () => {
  const { token } = readAuth();
  if (!token) throw new Error('Your admin session has ended. Sign in again.');
  return { Authorization: `Bearer ${token}` };
};

/** GET a dashboard endpoint; throws the server's message on failure. */
export const fetchUsage = async (path, params, signal) => {
  const res = await fetch(`${BASE}/${path}?${usageQuery(params)}`, { headers: authHeaders(), signal });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    throw new Error(body.message || (res.status === 401 ? 'Your admin session has ended. Sign in again.' : `Request failed (${res.status})`));
  }
  return body.data;
};

/** POST, PATCH or DELETE a dashboard endpoint; throws the server's message on failure. */
export const sendUsage = async (method, path, body) => {
  const res = await fetch(`${BASE}/${path}`, {
    method,
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.message || (res.status === 401 ? 'Your admin session has ended. Sign in again.' : `Request failed (${res.status})`));
  }
  return data.data;
};

/** Download the filtered call log as CSV. */
export const downloadUsageCsv = async (params) => {
  const res = await fetch(`${BASE}/calls.csv?${usageQuery(params)}`, { headers: authHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message || `Export failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `datavertex-usage-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

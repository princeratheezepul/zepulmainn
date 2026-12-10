/**
 * The DataVertex usage report: where the credits of a period (or of a purchase)
 * went, built from records every run leaves, not only the credit log:
 *  - Job.sourcingRuns: credits, search results, pages and candidates per run;
 *  - ResumeData (source "vertex"): one document per full profile bought, with
 *    the email and phone it carries;
 *  - VertexUsage (the credit log): exact per-call figures, for runs made since
 *    it shipped, and the only record of phone reveals;
 *  - GET /account and VertexPurchase: what was bought and what is left.
 *
 * A run made before the credit log has an exact total but no split into
 * searches, profiles and contact details; that split is estimated and every
 * estimate is flagged (`exact: false`). Pure functions only: the controller
 * does the reading.
 */
import {
    SEARCH_CREDITS,
    PAGE_CREDITS,
    LOOKUP_CREDITS,
    EMAIL_CREDITS,
    PHONE_CREDITS,
    VERTEX_MAX_SEARCHES,
    SEARCH_PAGE_SIZE,
    VERTEX_RUN_CREDIT_BUDGET,
} from "./vertex.service.js";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// A run is recorded when it ends; profiles saved up to this long before the
// end (and after the previous run) count as bought by it.
const MAX_RUN_MS = 2 * HOUR;

export const METHODS = {
    profile_first: {
        label: "Profile-first",
        hint: "Buys the full profile of promising results, then the email of strong matches",
    },
    contact_first: {
        label: "Contact-first",
        hint: "Buys email and phone first, then the profile only of people who have one",
    },
};

export const methodOf = (run) => (run.contactFirst ? "contact_first" : "profile_first");

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const ms = (d) => (d == null ? null : new Date(d).getTime());
const round1 = (n) => Math.round(n * 10) / 10;
const ratio = (n, d) => (d ? round1(n / d) : null);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

/**
 * The time span in which each run bought its profiles: from the end of the run
 * before it (or its own start, when recorded) to a minute after it was saved.
 * `runs` sorted oldest first; `prevAt` is when the run before the first ended.
 */
export const runWindows = (runs, prevAt = null) => {
    let last = prevAt ? ms(prevAt) + MIN : -Infinity;
    return runs.map((r) => {
        const end = ms(r.at) + MIN;
        const start = r.startedAt ? ms(r.startedAt) - 1000 : last;
        last = end;
        return { start: Math.max(start, end - MAX_RUN_MS), end };
    });
};

/**
 * Saved profiles per window: { profiles, emails, phones }. `docs` are
 * { c: created ms, e: has email, p: has phone }, sorted by `c`.
 */
export const savedInWindows = (docs, windows) => {
    return windows.map(({ start, end }) => {
        let profiles = 0, emails = 0, phones = 0;
        // Binary search for the first doc after `start`.
        let lo = 0, hi = docs.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (docs[mid].c <= start) lo = mid + 1; else hi = mid;
        }
        for (let i = lo; i < docs.length && docs[i].c <= end; i++) {
            profiles++;
            if (docs[i].e) emails++;
            if (docs[i].p) phones++;
        }
        return { profiles, emails, phones };
    });
};

/**
 * One run's credits split into searches, full profiles and contact details.
 *  - `log`: its credit-log rows by op ({ search: { calls, credits, hits, paid,
 *    email, phone }, ... }); when present the split is exact.
 *  - otherwise estimated from the run record and the profiles saved during it
 *    (`saved`): searches cost 2 credits (a JD search) or 1 (a further page),
 *    profiles 1, and what is left went on emails and phones.
 */
export const splitRun = (run, saved = { profiles: 0, emails: 0, phones: 0 }, log = null) => {
    const credits = Number(run.creditsUsed) || 0;
    if (log) {
        const s = log.search || {}, p = log.search_page || {}, pr = log.profile_lookup || {}, c = log.contact_lookup || {};
        return {
            exact: true,
            searchesExact: true,
            searches: (s.hits || 0) + (p.hits || 0),
            searchCredits: (s.credits || 0) + (p.credits || 0),
            profilesBought: pr.paid || 0,
            profileCredits: pr.credits || 0,
            contactCredits: c.credits || 0,
            emails: c.email || 0,
            phones: c.phone || 0,
        };
    }

    let searches;
    let searchCredits;
    let searchesExact;
    if (run.contactFirst) {
        // Pages that returned profiles are recorded. The first page of each
        // filter tier is a JD search (2 credits), later pages 1: a run that
        // never widened made one JD search, a widened one up to one per tier.
        const pages = Number(run.pages) || 0;
        searches = pages;
        searchesExact = true;
        const kMax = run.widened ? Math.min(pages, VERTEX_MAX_SEARCHES) : Math.min(pages, 1);
        searchCredits = pages
            ? Math.round(pages * PAGE_CREDITS + ((1 + kMax) / 2) * (SEARCH_CREDITS - PAGE_CREDITS))
            : 0;
    } else {
        // Profile-first runs made one JD search per filter tier (up to 4), each
        // returning up to 100 people, and didn't record how many. Work it out
        // from the credits left after profiles (1) and emails (3).
        const found = Number(run.found) || 0;
        const lo = found ? Math.max(1, Math.ceil(found / SEARCH_PAGE_SIZE)) : credits ? 1 : 0;
        const hi = Math.max(lo, run.widened ? VERTEX_MAX_SEARCHES : 1);
        const rest = credits - saved.profiles * LOOKUP_CREDITS - saved.emails * EMAIL_CREDITS;
        searches = clamp(Math.round(rest / SEARCH_CREDITS), lo, hi);
        searchesExact = lo === hi;
        searchCredits = searches * SEARCH_CREDITS;
    }
    searchCredits = Math.min(searchCredits, credits);
    const profileCredits = Math.min(saved.profiles * LOOKUP_CREDITS, credits - searchCredits);
    return {
        exact: false,
        searchesExact,
        searches,
        searchCredits,
        profilesBought: Math.round(profileCredits / LOOKUP_CREDITS),
        profileCredits,
        contactCredits: Math.max(0, credits - searchCredits - profileCredits),
        emails: saved.emails,
        phones: saved.phones,
    };
};

/**
 * Credits used since a purchase, from the live balance. `balanceBefore` on the
 * purchase makes it exact; without it the credits left over from before are
 * somewhere between none and (bought before − traced before), so used is a
 * range. Only meaningful when the period runs to now.
 */
export const accountingFor = ({ purchase, purchases = [], account, traced = 0, tracedBefore = 0 }) => {
    if (!purchase || !account || !Number.isFinite(account.remaining) || !Number.isFinite(account.purchased)) return null;
    const pAt = ms(purchase.at);
    const later = purchases
        .filter((p) => String(p._id) !== String(purchase._id) && ms(p.at) > pAt)
        .reduce((n, p) => n + (Number(p.credits) || 0), 0);
    const bought = (Number(purchase.credits) || 0) + later;
    const purchasedBefore = account.purchased - bought;
    const known = Number.isFinite(purchase.balanceBefore);
    const leftoverHigh = known ? purchase.balanceBefore : Math.max(0, purchasedBefore - tracedBefore);
    const leftoverLow = known ? purchase.balanceBefore : 0;
    const used = { low: leftoverLow + bought - account.remaining, high: leftoverHigh + bought - account.remaining };
    return {
        purchaseId: String(purchase._id),
        since: purchase.at,
        credits: Number(purchase.credits) || 0,
        laterPurchases: later,
        bought,
        purchasedBefore: Math.max(0, purchasedBefore),
        tracedBefore,
        leftover: { low: leftoverLow, high: leftoverHigh },
        exact: known || leftoverHigh === leftoverLow,
        remaining: account.remaining,
        used,
        usedPct: { low: pct(used.low, bought), high: pct(used.high, bought) },
        traced,
        untraced: { low: used.low - traced, high: used.high - traced },
        // DataVertex's lifetime total is below what's recorded as bought.
        mismatch: purchasedBefore < 0,
    };
};

const blankTotals = () => ({
    runs: 0, credits: 0, searches: 0, searchCredits: 0, profilesBought: 0, profileCredits: 0,
    contactCredits: 0, found: 0, strong: 0, partial: 0, emails: 0, phones: 0, estimated: 0,
    searchesEstimated: 0, phoneCredits: 0,
});

const addRun = (t, r) => {
    t.runs++;
    t.credits += r.credits;
    t.searches += r.split.searches;
    t.searchCredits += r.split.searchCredits;
    t.profilesBought += r.split.profilesBought;
    t.profileCredits += r.split.profileCredits;
    t.contactCredits += r.split.contactCredits;
    t.found += r.found;
    t.strong += r.strong;
    t.partial += r.partial;
    t.emails += r.split.emails;
    t.phones += r.split.phones;
    if (!r.split.exact) t.estimated++;
    if (!r.split.searchesExact) t.searchesEstimated++;
    // Phones bought: exact from the log; otherwise the profiles saved with a
    // phone, for contact-first runs only (profile-first runs never bought one).
    if (r.split.exact || r.method === "contact_first") t.phoneCredits += r.split.phones * PHONE_CREDITS;
    if (!t.firstAt || r.at < t.firstAt) t.firstAt = r.at;
    if (!t.lastAt || r.at > t.lastAt) t.lastAt = r.at;
};

const withRatios = (t) => ({
    ...t,
    perSearch: ratio(t.found, t.searches),
    creditsPerSearch: ratio(t.searchCredits, t.searches),
    searchesPerRun: ratio(t.searches, t.runs),
    perStrong: ratio(t.credits, t.strong),
    creditsPerRun: ratio(t.credits, t.runs),
});

const groupBy = (rows, keyOf, extra) => {
    const map = new Map();
    for (const r of rows) {
        const k = keyOf(r);
        if (!map.has(k)) map.set(k, { key: k, ...extra(r), ...blankTotals(), jobIds: new Set() });
        const g = map.get(k);
        addRun(g, r);
        g.jobIds.add(r.jobId);
    }
    return [...map.values()]
        .map(({ jobIds, ...g }) => withRatios({ ...g, jobs: jobIds.size }))
        .sort((a, b) => b.credits - a.credits);
};

/**
 * The whole report. Inputs (all plain data, read by the controller):
 *  - range { from, to, zone, toIsNow }, dayKeys (bucket keys of the range)
 *  - runs: sourcing runs in the range, oldest first, each
 *    { jobId, at, startedAt, creditsUsed, found, strong, partial, pages,
 *      noContact, contactFirst, widened, auto, outcome, runId, startedBy, filters }
 *  - prevRunAt: when the run before the range ended
 *  - docs: saved profiles around the runs ({ c, e, p }, sorted)
 *  - logByRun: runId -> credit-log rows by op
 *  - reveals: { calls, credits, phones } phone reveals in the range (credit log)
 *  - otherLogged: { calls, credits } logged calls tied to no run and no reveal
 *  - profiles: { saved, withEmail, withPhone, statuses: [{ status, n }] }
 *  - account, accountError, purchases, purchase, tracedBefore
 *  - jobs: Map jobId -> { title, company, managerId }; users: Map id -> { name, email }
 *  - logStartedAt, dayKeyOf (instant -> day key in zone)
 */
export const buildReport = (input) => {
    const {
        range, dayKeys = [], runs = [], prevRunAt = null, docs = [], logByRun = new Map(),
        reveals = { calls: 0, credits: 0, phones: 0 }, otherLogged = { calls: 0, credits: 0 },
        profiles = { saved: 0, withEmail: 0, withPhone: 0, statuses: [] },
        account = null, accountError = null, purchases = [], purchase = null, tracedBefore = 0,
        jobs = new Map(), users = new Map(), logStartedAt = null, dayKeyOf = (d) => new Date(d).toISOString().slice(0, 10),
        now = new Date(),
    } = input;

    const windows = runWindows(runs, prevRunAt);
    const saved = savedInWindows(docs, windows);

    const rows = runs.map((run, i) => {
        const job = jobs.get(String(run.jobId)) || {};
        const manager = job.managerId ? users.get(String(job.managerId)) : null;
        const log = run.runId ? logByRun.get(run.runId) : null;
        const split = splitRun(run, saved[i], log);
        return {
            jobId: String(run.jobId),
            title: (job.title || "Deleted job").trim(),
            company: (job.company || "").trim(),
            account: manager?.name || manager?.email || (job.managerId ? "Unknown account" : "No account"),
            startedBy: run.startedBy?.name || null,
            at: new Date(run.at).toISOString(),
            day: dayKeyOf(new Date(run.at)),
            method: methodOf(run),
            outcome: run.outcome || null,
            auto: Boolean(run.auto),
            widened: Boolean(run.widened),
            filters: run.filters || "",
            credits: Number(run.creditsUsed) || 0,
            found: Number(run.found) || 0,
            strong: Number(run.strong) || 0,
            partial: Number(run.partial) || 0,
            pages: Number(run.pages) || 0,
            noContact: Number(run.noContact) || 0,
            runId: run.runId || null,
            split,
        };
    });

    const totals = withRatios(rows.reduce((t, r) => (addRun(t, r), t), blankTotals()));
    totals.jobs = new Set(rows.map((r) => r.jobId)).size;
    totals.autoRuns = rows.filter((r) => r.auto).length;
    totals.cappedRuns = rows.filter((r) => r.credits >= VERTEX_RUN_CREDIT_BUDGET * 0.95).length;
    totals.revealCredits = reveals.credits || 0;
    totals.otherCredits = otherLogged.credits || 0;
    totals.traced = totals.credits + totals.revealCredits + totals.otherCredits;

    const methods = Object.keys(METHODS)
        .map((key) => {
            const own = rows.filter((r) => r.method === key);
            if (!own.length) return null;
            const t = withRatios(own.reduce((acc, r) => (addRun(acc, r), acc), blankTotals()));
            return { key, ...METHODS[key], ...t };
        })
        .filter(Boolean);

    const accounting = range.toIsNow
        ? accountingFor({ purchase, purchases, account, traced: totals.traced, tracedBefore })
        : null;

    const share = (n) => pct(n, totals.traced);
    const types = [
        { key: "searches", label: "Searches", price: "2 per JD search, 1 per further page", credits: totals.searchCredits },
        { key: "profiles", label: "Full profiles", price: "1 each", credits: totals.profileCredits },
        { key: "contacts", label: "Emails and phones (sourcing)", price: "3 per email, 6 per phone", credits: totals.contactCredits },
        { key: "reveals", label: "Phone reveals (shortlist)", price: "6 per phone found", credits: totals.revealCredits },
        { key: "other", label: "Other logged calls", price: "", credits: totals.otherCredits },
    ]
        .filter((t) => t.credits > 0 || t.key === "searches" || t.key === "profiles" || t.key === "contacts")
        .map((t) => ({
            ...t,
            byMethod: Object.fromEntries(methods.map((m) => {
                const own = rows.filter((r) => r.method === m.key);
                const sum = (f) => own.reduce((n, r) => n + f(r), 0);
                const v = t.key === "searches" ? sum((r) => r.split.searchCredits)
                    : t.key === "profiles" ? sum((r) => r.split.profileCredits)
                        : t.key === "contacts" ? sum((r) => r.split.contactCredits)
                            : null;
                return [m.key, v];
            })),
            share: share(t.credits),
        }));

    // Where the credits went: each method, reveals, untraced, and what's left.
    const uses = [
        ...methods.map((m) => ({ key: m.key, label: `Sourcing, ${m.label.toLowerCase()}`, hint: m.hint, runs: m.runs, credits: m.credits, from: m.firstAt, to: m.lastAt })),
        ...(totals.revealCredits ? [{ key: "reveals", label: "Phone reveals on shortlisted candidates", runs: null, credits: totals.revealCredits }] : []),
        ...(totals.otherCredits ? [{ key: "other", label: "Other logged calls", runs: null, credits: totals.otherCredits }] : []),
    ];
    if (accounting) {
        uses.push({ key: "untraced", label: "Not traced in our records", runs: null, credits: null, range: accounting.untraced });
        uses.push({ key: "remaining", label: "Left in the account", runs: null, credits: accounting.remaining });
    }
    const base = accounting ? accounting.bought : null;
    for (const u of uses) {
        u.shareOfBought = base ? (u.range ? { low: pct(u.range.low, base), high: pct(u.range.high, base) } : pct(u.credits, base)) : null;
    }

    const jobsList = groupBy(rows, (r) => r.jobId, (r) => ({ jobId: r.jobId, title: r.title, company: r.company, account: r.account }));
    const companies = groupBy(rows, (r) => r.company || "", (r) => ({ company: r.company || "" }));
    const accounts = groupBy(rows, (r) => r.account, (r) => ({ account: r.account }));

    // Days: every day of the range, with a split by method.
    const byDay = new Map(dayKeys.map((k) => [k, { key: k, credits: 0, profile_first: 0, contact_first: 0, runs: 0, strong: 0, searches: 0, found: 0 }]));
    for (const r of rows) {
        if (!byDay.has(r.day)) byDay.set(r.day, { key: r.day, credits: 0, profile_first: 0, contact_first: 0, runs: 0, strong: 0, searches: 0, found: 0 });
        const d = byDay.get(r.day);
        d.credits += r.credits;
        d[r.method] += r.credits;
        d.runs++;
        d.strong += r.strong;
        d.searches += r.split.searches;
        d.found += r.found;
    }
    const days = [...byDay.values()].sort((a, b) => (a.key < b.key ? -1 : 1));

    const statuses = profiles.statuses || [];
    const profileStats = {
        saved: profiles.saved || 0,
        withEmail: profiles.withEmail || 0,
        withPhone: profiles.withPhone || 0,
        addedToJobs: statuses.reduce((n, s) => n + s.n, 0),
        statuses: [...statuses].sort((a, b) => b.n - a.n),
    };

    const report = {
        generatedAt: now.toISOString(),
        range: {
            from: range.from ? new Date(range.from).toISOString() : null,
            to: new Date(range.to).toISOString(),
            tz: range.zone,
            toIsNow: Boolean(range.toIsNow),
            days: days.length,
        },
        purchase: purchase ? {
            id: String(purchase._id), at: purchase.at, credits: purchase.credits,
            balanceBefore: Number.isFinite(purchase.balanceBefore) ? purchase.balanceBefore : null, note: purchase.note || "",
        } : null,
        account: account
            ? {
                ...account,
                checkedAt: utcIso(account.checkedAt) || now.toISOString(),
                used: Number.isFinite(account.purchased) && Number.isFinite(account.remaining) ? account.purchased - account.remaining : null,
            }
            : { error: accountError || "Balance unavailable" },
        accounting,
        totals,
        profiles: profileStats,
        methods,
        types,
        uses,
        jobs: jobsList,
        companies,
        accounts,
        days,
        runs: [...rows].reverse(),
        config: {
            runBudget: VERTEX_RUN_CREDIT_BUDGET,
            prices: { search: SEARCH_CREDITS, page: PAGE_CREDITS, profile: LOOKUP_CREDITS, email: EMAIL_CREDITS, phone: PHONE_CREDITS },
            pageSize: SEARCH_PAGE_SIZE,
            maxSearchesProfileFirst: VERTEX_MAX_SEARCHES,
        },
        logStartedAt: logStartedAt ? new Date(logStartedAt).toISOString() : null,
    };
    report.flags = flagsFor(report);
    report.notes = notesFor(report);
    return report;
};

const n0 = (n) => Number(n || 0).toLocaleString("en-US");

// DataVertex timestamps carry no zone ("2026-12-07T09:01:37.25"); they're UTC.
const utcIso = (v) => {
    if (!v) return null;
    const s = String(v);
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const span = (r) => (r.low === r.high ? n0(r.low) : `${n0(r.low)}–${n0(r.high)}`);

/** Things worth acting on, most urgent first: { tone: red|amber|blue, text }. */
export const flagsFor = (report) => {
    const flags = [];
    const { account, totals, accounting, config, jobs, methods } = report;

    if (Number.isFinite(account?.remaining)) {
        const recent = report.runs.filter((r) => r.credits > 0).slice(0, 10);
        const avg = recent.length ? Math.round(recent.reduce((n, r) => n + r.credits, 0) / recent.length) : null;
        const capRuns = Math.floor(account.remaining / config.runBudget);
        const avgRuns = avg ? Math.floor(account.remaining / avg) : null;
        flags.push({
            tone: capRuns < 1 ? "red" : capRuns < 3 ? "amber" : "blue",
            text: `${n0(account.remaining)} credits left: ${avgRuns != null ? `about ${avgRuns} run${avgRuns === 1 ? "" : "s"} at the recent average of ${n0(avg)} credits, or ` : ""}${capRuns} at the ${config.runBudget}-credit cap.`,
        });
    }
    if (accounting && accounting.untraced.high > 0) {
        const share = accounting.used.low ? Math.round((accounting.untraced.low / accounting.used.low) * 100) : 0;
        if (accounting.untraced.low > 0 && share >= 5) {
            flags.push({ tone: "amber", text: `${span(accounting.untraced)} credits used since the purchase aren't traced to any run or logged call (about ${share}% of the spend).` });
        }
    }
    const dry = jobs.filter((j) => j.strong === 0 && j.credits >= 100);
    if (dry.length) {
        const list = dry.slice(0, 3).map((j) => `${j.title} (${n0(j.credits)} credits, ${j.runs} run${j.runs === 1 ? "" : "s"})`).join("; ");
        flags.push({ tone: "amber", text: `${dry.length} job${dry.length === 1 ? "" : "s"} spent 100+ credits with no strong candidates: ${list}.` });
    }
    if (totals.cappedRuns) {
        flags.push({ tone: "blue", text: `${totals.cappedRuns} of ${totals.runs} runs reached the ${config.runBudget}-credit cap.` });
    }
    const cf = methods.find((m) => m.key === "contact_first");
    if (cf && cf.credits && cf.phoneCredits) {
        flags.push({ tone: "blue", text: `Phone numbers took about ${Math.round((cf.phoneCredits / cf.credits) * 100)}% of contact-first credits (${n0(cf.phones)} phones at 6 credits each).` });
    }
    if (totals.searchCredits && totals.traced) {
        flags.push({ tone: "blue", text: `Searches were ${Math.round((totals.searchCredits / totals.traced) * 100)}% of traced credits; the rest went on profiles and contact details bought after each search.` });
    }
    return flags;
};

/** How each figure was arrived at, in plain sentences. */
export const notesFor = (report) => {
    const notes = [];
    const { account, totals, accounting, purchase, logStartedAt, range } = report;
    if (Number.isFinite(account?.remaining)) {
        notes.push(`Bought and remaining credits come from DataVertex (read ${new Date(account.checkedAt || report.generatedAt).toISOString().replace("T", " ").slice(0, 16)} UTC): ${n0(account.purchased)} bought in total, ${n0(account.remaining)} left. DataVertex keeps no per-call history.`);
    } else {
        notes.push(`The DataVertex balance couldn't be read (${account?.error || "no answer"}), so bought, remaining and untraced credits are missing.`);
    }
    notes.push("Credits per run are what DataVertex reported on each call of the run, saved with the job's sourcing record. A run that crashes before it finishes isn't saved.");
    if (totals.estimated) {
        notes.push(`${totals.estimated} of ${totals.runs} runs predate the credit log, so their split into searches, profiles and contact details is estimated (marked ≈); their totals are exact. Profile-first runs didn't record their search count: it's worked out as (credits − 1 per profile saved − 3 per email saved) ÷ 2, kept between ⌈results ÷ 100⌉ and 4.`);
    }
    if (!logStartedAt || (range.from && new Date(range.from) < new Date(logStartedAt))) {
        notes.push(`Phone reveals on shortlisted candidates (6 credits each) are recorded only in the credit log${logStartedAt ? `, which starts ${logStartedAt.slice(0, 10)}` : ", which has no entries yet"}.`);
    }
    if (accounting && !accounting.exact) {
        notes.push(`Credits used since the purchase is a range: the balance just before it wasn't recorded. Up to ${n0(accounting.leftover.high)} credits may have been left from earlier purchases (${n0(accounting.purchasedBefore)} bought before, ${n0(accounting.tracedBefore)} traced before). Add the balance before to the purchase to get one number.`);
    }
    if (accounting?.mismatch) {
        notes.push("The purchases recorded here add up to more than DataVertex's lifetime total: check their amounts.");
    }
    if (!purchase && range.toIsNow) {
        notes.push("Pick a purchase as the period to see credits used and untraced against the balance.");
    }
    if (accounting && accounting.untraced.high > 0) {
        notes.push("Credits can go untraced when a run crashes before it's saved (for example a server restart during a deploy), when calls are made outside the app with the same API key, or when DataVertex charges differ from what each call reported.");
    }
    notes.push(`Days are in ${range.tz}.`);
    return notes;
};

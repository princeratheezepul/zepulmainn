/**
 * Admin dashboard for DataVertex credits. Reads the credit log (VertexUsage),
 * the balance readings (VertexBalance), the sourcing runs recorded on jobs, and
 * the live balance from DataVertex (GET /account, which is free).
 *
 * Every endpoint takes the same filters: from, to (ISO dates; no `from` means
 * all time), tz (IANA zone for day buckets), env, feature, userId, jobId, and
 * provider: DataVertex unless provider=coresignal, so DataVertex figures never
 * include Coresignal spend.
 */
import mongoose from "mongoose";
import { VertexUsage, VertexBalance } from "../models/vertexUsage.model.js";
import { Job } from "../models/job.model.js";
import { User } from "../models/user.model.js";
import Resume from "../models/resume.model.js";
import {
    getAccount,
    VERTEX_RUN_CREDIT_BUDGET,
    VERTEX_SOURCE_LIMIT,
    VERTEX_MAX_PAGES,
    SEARCH_CREDITS,
    PAGE_CREDITS,
    LOOKUP_CREDITS,
    EMAIL_CREDITS,
    PHONE_CREDITS,
} from "../services/vertex.service.js";
import { providerKey, keyFingerprint, runtimeEnv, runtimeHost, spendAllowed } from "../services/vertexUsage.service.js";
import {
    getAccount as getCoresignalAccount,
    CS_RUN_CREDIT_BUDGET,
    CS_MAX_PAGES,
    CS_PROFILE_CREDITS,
    CS_EMAIL_CREDITS,
} from "../services/coresignal.service.js";
import { SOURCE_LIMIT } from "../services/sourcingMatch.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;

export const OPS = ["search", "search_page", "contact_lookup", "profile_lookup", "phone_lookup"];
const FEATURES = ["sourcing", "reveal_phone", "other"];
const OUTCOMES = ["completed", "aborted", "out_of_credits", "failed"];

// The chart's cost groups: contact details bought during sourcing, the
// searches and profiles sourcing reads, and phone reveals on a shortlist.
export const CATEGORY_OF = {
    contact_lookup: "contacts",
    search: "search",
    search_page: "search",
    profile_lookup: "search",
    phone_lookup: "reveals",
};
export const CATEGORIES = ["contacts", "search", "reveals"];

/* ---- Filters ------------------------------------------------------------ */

const HEX_ID = /^[a-f0-9]{24}$/i;
const objectId = (v) => (typeof v === "string" && HEX_ID.test(v) ? new mongoose.Types.ObjectId(v) : null);

const validDate = (v) => {
    if (!v) return null;
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d;
};

/** An IANA zone the server knows, else UTC. */
export const zoneOf = (tz) => {
    if (!tz) return "UTC";
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: String(tz) });
        return String(tz);
    } catch {
        return "UTC";
    }
};

/** Whose credits a request is about: DataVertex unless it asks for Coresignal. */
export const providerOf = (q = {}) => (q.provider === "coresignal" ? "coresignal" : "vertex");
// Rows logged before providers were tracked have none: they're DataVertex's.
export const providerMatch = (provider) => (provider === "coresignal" ? "coresignal" : { $ne: "coresignal" });

/** The credit-log $match for a request's filters, and its range. */
export const usageFilter = (q = {}) => {
    const to = validDate(q.to) || new Date();
    const from = validDate(q.from);
    const match = { at: from ? { $gte: from, $lte: to } : { $lte: to }, provider: providerMatch(providerOf(q)) };
    if (q.env) match.env = String(q.env);
    if (FEATURES.includes(q.feature)) match.feature = q.feature;
    const userId = objectId(q.userId);
    if (userId) match["user.id"] = userId;
    const jobId = objectId(q.jobId);
    if (jobId) match.jobId = jobId;
    return { match, from, to, zone: zoneOf(q.tz) };
};

const pageOf = (q, max = 100) => {
    const limit = Math.min(max, Math.max(1, Number.parseInt(q.limit, 10) || 25));
    const page = Math.max(1, Number.parseInt(q.page, 10) || 1);
    return { limit, page, skip: (page - 1) * limit };
};

/* ---- Time buckets ------------------------------------------------------- */

/** Hours for a range up to two days, weeks past 120 days, days otherwise. */
export const bucketFor = (from, to) => {
    const span = to - from;
    if (span <= 2 * DAY) return "hour";
    if (span > 120 * DAY) return "week";
    return "day";
};

// Weeks are rolled up from day buckets, so Mongo only ever groups by day or hour.
const mongoFormat = (bucket) => (bucket === "hour" ? "%Y-%m-%dT%H" : "%Y-%m-%d");
const bucketExpr = (bucket, zone) => ({ $dateToString: { format: mongoFormat(bucket), date: "$at", timezone: zone } });

/** Formats an instant as its bucket key in `zone`, matching $dateToString. */
export const keyFormatter = (bucket, zone) => {
    const f = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        ...(bucket === "hour" ? { hour: "2-digit", hourCycle: "h23" } : {}),
    });
    return (date) => {
        const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
        return bucket === "hour" ? `${p.year}-${p.month}-${p.day}T${p.hour}` : `${p.year}-${p.month}-${p.day}`;
    };
};

/** The Monday of a "YYYY-MM-DD" day key's week, as a day key. */
export const weekOf = (dayKey) => {
    const d = new Date(`${dayKey}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
};

/** Every bucket key from `from` to `to` in `zone`, in order. */
export const bucketKeys = (from, to, bucket, zone) => {
    const key = keyFormatter(bucket === "week" ? "day" : bucket, zone);
    // Hours step by the hour; days by three hours, which lands in every day
    // even across a daylight-saving change.
    const step = bucket === "hour" ? HOUR : 3 * HOUR;
    const keys = [];
    const seen = new Set();
    const add = (k) => {
        const kk = bucket === "week" ? weekOf(k) : k;
        if (!seen.has(kk)) {
            seen.add(kk);
            keys.push(kk);
        }
    };
    for (let t = from.getTime(); t <= to.getTime(); t += step) add(key(new Date(t)));
    add(key(to));
    return keys;
};

/**
 * The chart series: one row per bucket with credits per cost group, calls, and
 * the balance at the end of the bucket. `rows` is the series facet
 * ({ _id: { b, op }, credits, calls }); `balances` the balance facet
 * ({ _id: b, balance, at }).
 */
export const shapeSeries = ({ rows, balances, keys, bucket }) => {
    const toKey = (b) => (bucket === "week" ? weekOf(b) : b);
    const byKey = new Map(keys.map((k) => [k, { key: k, contacts: 0, search: 0, reveals: 0, total: 0, calls: 0, balance: null }]));
    for (const r of rows || []) {
        const slot = byKey.get(toKey(r._id?.b));
        const cat = CATEGORY_OF[r._id?.op];
        if (!slot || !cat) continue;
        slot[cat] += r.credits || 0;
        slot.total += r.credits || 0;
        slot.calls += r.calls || 0;
    }
    // The last reading in each bucket (a week takes its last day's).
    const lastAt = new Map();
    for (const b of balances || []) {
        const k = toKey(b._id);
        const slot = byKey.get(k);
        if (!slot) continue;
        const at = new Date(b.at).getTime();
        if (!lastAt.has(k) || at > lastAt.get(k)) {
            lastAt.set(k, at);
            slot.balance = b.balance;
        }
    }
    return [...byKey.values()];
};

/* ---- Shaping ------------------------------------------------------------ */

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

/** Per-operation rows with hit rates; every operation is listed, used or not. */
export const shapeOps = (rows) => {
    const byOp = new Map((rows || []).map((r) => [r._id, r]));
    return OPS.map((op) => {
        const r = byOp.get(op) || {};
        const calls = r.calls || 0;
        const answered = calls - (r.failed || 0);
        const hits = op === "contact_lookup" ? r.contact
            : op === "phone_lookup" ? r.phone
                : op === "profile_lookup" ? r.profile
                    : r.paidCalls;
        return {
            op,
            calls,
            credits: r.credits || 0,
            paidCalls: r.paidCalls || 0,
            failed: r.failed || 0,
            email: r.email || 0,
            phone: r.phone || 0,
            contact: r.contact || 0,
            profile: r.profile || 0,
            profiles: r.profiles || 0,
            hitRate: pct(hits || 0, answered),
            avgCredits: calls ? Math.round(((r.credits || 0) / calls) * 10) / 10 : 0,
            avgMs: r.avgMs != null ? Math.round(r.avgMs) : null,
        };
    });
};

/** Sourcing from search to strong candidates, from the per-operation rows and run records. */
export const shapeFunnel = (ops, runs) => {
    const op = (name) => ops.find((o) => o.op === name) || {};
    const sourcingCredits = ["search", "search_page", "contact_lookup", "profile_lookup"]
        .reduce((n, name) => n + (op(name).credits || 0), 0);
    const contacts = op("contact_lookup");
    return {
        profilesReturned: (op("search").profiles || 0) + (op("search_page").profiles || 0),
        contactChecks: (contacts.calls || 0) - (contacts.failed || 0),
        withContact: contacts.contact || 0,
        emails: contacts.email || 0,
        phones: contacts.phone || 0,
        profilesRead: op("profile_lookup").profile || 0,
        strong: runs.strong,
        sourcingCredits,
        perContact: contacts.contact ? Math.round((sourcingCredits / contacts.contact) * 10) / 10 : null,
        perStrong: runs.strong ? Math.round((sourcingCredits / runs.strong) * 10) / 10 : null,
    };
};

/** Run outcomes from the job records, plus runs the log has that no record does. */
export const shapeRunOutcomes = (rows, loggedRuns) => {
    const out = { runs: loggedRuns, completed: 0, aborted: 0, out_of_credits: 0, failed: 0, unrecorded: 0, strong: 0, partial: 0, found: 0 };
    let recorded = 0;
    for (const r of rows || []) {
        // Runs recorded before outcomes existed were completed (or aborted, which can't be told apart).
        const outcome = OUTCOMES.includes(r._id) ? r._id : "completed";
        out[outcome] += r.runs || 0;
        recorded += r.runs || 0;
        out.strong += r.strong || 0;
        out.partial += r.partial || 0;
        out.found += r.found || 0;
    }
    out.unrecorded = Math.max(0, loggedRuns - recorded);
    return out;
};

/**
 * What DataVertex charged since the first balance reading against what the log
 * holds for the same key. With purchase totals, top-ups don't distort it.
 */
export const reconciliation = ({ baseline, account, tracked }) => {
    const withPurchases = Number.isFinite(baseline.purchased) && Number.isFinite(account.purchased);
    const spent = withPurchases
        ? (account.purchased - account.remaining) - (baseline.purchased - baseline.remaining)
        : baseline.remaining - account.remaining;
    return { since: baseline.at, spent, tracked, untracked: spent - tracked, approximate: !withPurchases };
};

const idList = (rows, field = "_id") => [...new Set((rows || []).map((r) => r[field]).filter(Boolean).map(String))];

const jobsById = async (ids) => {
    if (!ids.length) return new Map();
    const jobs = await Job.find({ _id: { $in: ids } }).select("jobtitle company").lean();
    return new Map(jobs.map((j) => [String(j._id), j]));
};

/* ---- Endpoints ---------------------------------------------------------- */

// @route GET /api/admin/vertex-usage/overview
export const getVertexOverview = async (req, res) => {
    try {
        const { match, from: fromQuery, to, zone } = usageFilter(req.query);
        const provider = providerOf(req.query);
        const { key, keyVar } = providerKey(provider);
        const keyId = keyFingerprint(key);

        // The live balance first: reading it also stores the reconciliation baseline.
        let account = null;
        let accountError = null;
        try {
            account = provider === "coresignal"
                ? await getCoresignalAccount({ timeoutMs: 8000, fresh: true })
                : await getAccount({ timeoutMs: 8000 });
        } catch (e) {
            accountError = e.message;
        }

        // All time starts at the first logged call.
        let from = fromQuery;
        if (!from) {
            const first = await VertexUsage.findOne(match).sort({ at: 1 }).select("at").lean();
            from = first?.at || new Date(to.getTime() - 6 * DAY);
        }
        const bucket = bucketFor(from, to);
        const b = bucketExpr(bucket, zone);
        const anyContact = { $or: ["$found.email", "$found.phone"] };
        const countIf = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
        const isReveal = { $eq: ["$op", "phone_lookup"] };

        const [facets = {}] = await VertexUsage.aggregate([
            { $match: match },
            { $sort: { at: 1 } },
            {
                $facet: {
                    totals: [{
                        $group: {
                            _id: null,
                            credits: { $sum: "$credits" },
                            calls: { $sum: 1 },
                            paidCalls: countIf({ $gt: ["$credits", 0] }),
                            failedCalls: countIf({ $eq: ["$ok", false] }),
                            firstAt: { $min: "$at" },
                            lastAt: { $max: "$at" },
                        },
                    }],
                    runIds: [{ $match: { runId: { $type: "string" } } }, { $group: { _id: "$runId" } }],
                    byOp: [{
                        $group: {
                            _id: "$op",
                            calls: { $sum: 1 },
                            credits: { $sum: "$credits" },
                            paidCalls: countIf({ $gt: ["$credits", 0] }),
                            failed: countIf({ $eq: ["$ok", false] }),
                            email: countIf("$found.email"),
                            phone: countIf("$found.phone"),
                            contact: countIf(anyContact),
                            profile: countIf("$found.profile"),
                            profiles: { $sum: "$found.profiles" },
                            avgMs: { $avg: "$durationMs" },
                        },
                    }],
                    byFeature: [{ $group: { _id: "$feature", calls: { $sum: 1 }, credits: { $sum: "$credits" } } }],
                    byEnv: [
                        {
                            $group: {
                                _id: { env: "$env", host: "$host", keyId: "$keyId", keyVar: "$keyVar" },
                                calls: { $sum: 1 },
                                credits: { $sum: "$credits" },
                                firstAt: { $min: "$at" },
                                lastAt: { $max: "$at" },
                            },
                        },
                        { $sort: { credits: -1, calls: -1 } },
                        { $limit: 20 },
                    ],
                    byUser: [
                        { $match: { "user.id": { $type: "objectId" } } },
                        {
                            $group: {
                                _id: "$user.id",
                                role: { $last: "$user.role" },
                                name: { $last: "$user.name" },
                                email: { $last: "$user.email" },
                                credits: { $sum: "$credits" },
                                calls: { $sum: 1 },
                                runIds: { $addToSet: "$runId" },
                                reveals: countIf(isReveal),
                                revealCredits: { $sum: { $cond: [isReveal, "$credits", 0] } },
                                lastAt: { $max: "$at" },
                            },
                        },
                        { $sort: { credits: -1, calls: -1 } },
                        { $limit: 25 },
                    ],
                    byJob: [
                        { $match: { jobId: { $type: "objectId" } } },
                        {
                            $group: {
                                _id: "$jobId",
                                credits: { $sum: "$credits" },
                                calls: { $sum: 1 },
                                runIds: { $addToSet: "$runId" },
                                reveals: countIf(isReveal),
                                revealCredits: { $sum: { $cond: [isReveal, "$credits", 0] } },
                                lastAt: { $max: "$at" },
                            },
                        },
                        { $sort: { credits: -1, calls: -1 } },
                        { $limit: 25 },
                    ],
                    byPool: [
                        { $group: { _id: "$licensePartnerId", credits: { $sum: "$credits" }, calls: { $sum: 1 } } },
                        { $sort: { credits: -1 } },
                        { $limit: 20 },
                    ],
                    series: [{ $group: { _id: { b, op: "$op" }, credits: { $sum: "$credits" }, calls: { $sum: 1 } } }],
                    balance: [
                        { $match: { keyId, balanceAfter: { $type: "number" } } },
                        { $group: { _id: b, balance: { $last: "$balanceAfter" }, at: { $max: "$at" } } },
                    ],
                    errors: [
                        { $match: { ok: false } },
                        {
                            $group: {
                                _id: { status: "$status", error: "$error" },
                                count: { $sum: 1 },
                                lastAt: { $max: "$at" },
                                ops: { $addToSet: "$op" },
                            },
                        },
                        { $sort: { count: -1 } },
                        { $limit: 10 },
                    ],
                },
            },
        ]).allowDiskUse(true);

        const totals = facets.totals?.[0] || { credits: 0, calls: 0, paidCalls: 0, failedCalls: 0 };
        const runIds = idList(facets.runIds);

        const prevFrom = fromQuery ? new Date(fromQuery.getTime() - (to.getTime() - fromQuery.getTime())) : null;
        const [previousRows, runRows, baseline, jobs, pools] = await Promise.all([
            prevFrom
                ? VertexUsage.aggregate([
                    { $match: { ...match, at: { $gte: prevFrom, $lt: fromQuery } } },
                    { $group: { _id: null, credits: { $sum: "$credits" }, calls: { $sum: 1 } } },
                ])
                : [],
            runIds.length
                ? Job.aggregate([
                    { $match: { "sourcingRuns.runId": { $in: runIds } } },
                    { $unwind: "$sourcingRuns" },
                    { $match: { "sourcingRuns.runId": { $in: runIds } } },
                    {
                        $group: {
                            _id: "$sourcingRuns.outcome",
                            runs: { $sum: 1 },
                            strong: { $sum: "$sourcingRuns.strong" },
                            partial: { $sum: "$sourcingRuns.partial" },
                            found: { $sum: "$sourcingRuns.found" },
                        },
                    },
                ])
                : [],
            keyId ? VertexBalance.findOne({ keyId }).sort({ at: 1 }).lean() : null,
            jobsById(idList(facets.byJob)),
            (async () => {
                const ids = idList(facets.byPool);
                if (!ids.length) return new Map();
                const users = await User.find({ _id: { $in: ids } }).select("fullname email").lean();
                return new Map(users.map((u) => [String(u._id), u]));
            })(),
        ]);

        let reconcile = null;
        if (account && Number.isFinite(account.remaining) && baseline) {
            const [row] = await VertexUsage.aggregate([
                { $match: { keyId, at: { $gte: baseline.at } } },
                { $group: { _id: null, credits: { $sum: "$credits" } } },
            ]);
            reconcile = reconciliation({ baseline, account, tracked: row?.credits || 0 });
        }

        const ops = shapeOps(facets.byOp);
        const runs = shapeRunOutcomes(runRows, runIds.length);
        const keys = bucketKeys(from, to, bucket, zone);

        res.status(200).json({
            success: true,
            data: {
                range: { from, to, bucket, zone, allTime: !fromQuery },
                account: account
                    ? { ...account, used: Number.isFinite(account.purchased) ? account.purchased - account.remaining : null }
                    : { error: accountError },
                reconciliation: reconcile,
                config: provider === "coresignal"
                    ? {
                        provider,
                        env: runtimeEnv(),
                        host: runtimeHost(),
                        keyVar,
                        keyId,
                        unusedKeyVar: null,
                        spendAllowed: spendAllowed(),
                        runBudget: CS_RUN_CREDIT_BUDGET,
                        candidateTarget: SOURCE_LIMIT,
                        maxPages: CS_MAX_PAGES,
                        prices: { search: 0, page: 0, profile: CS_PROFILE_CREDITS, email: CS_EMAIL_CREDITS, phone: 0 },
                    }
                    : {
                        provider,
                        env: runtimeEnv(),
                        host: runtimeHost(),
                        keyVar,
                        keyId,
                        // Both names set: the second is ignored, which is easy to miss.
                        unusedKeyVar: process.env.VERTEX_API_KEY && process.env.DATAVERTEX_API_KEY ? "DATAVERTEX_API_KEY" : null,
                        spendAllowed: spendAllowed(),
                        runBudget: VERTEX_RUN_CREDIT_BUDGET,
                        candidateTarget: VERTEX_SOURCE_LIMIT,
                        maxPages: VERTEX_MAX_PAGES,
                        prices: { search: SEARCH_CREDITS, page: PAGE_CREDITS, profile: LOOKUP_CREDITS, email: EMAIL_CREDITS, phone: PHONE_CREDITS },
                    },
                totals: {
                    credits: totals.credits || 0,
                    calls: totals.calls || 0,
                    paidCalls: totals.paidCalls || 0,
                    failedCalls: totals.failedCalls || 0,
                    firstAt: totals.firstAt || null,
                    lastAt: totals.lastAt || null,
                },
                previous: prevFrom
                    ? { from: prevFrom, credits: previousRows[0]?.credits || 0, calls: previousRows[0]?.calls || 0 }
                    : null,
                runs,
                funnel: shapeFunnel(ops, runs),
                ops,
                features: (facets.byFeature || []).map((f) => ({ feature: f._id || "other", calls: f.calls, credits: f.credits })),
                envs: (facets.byEnv || []).map((e) => ({ ...e._id, calls: e.calls, credits: e.credits, firstAt: e.firstAt, lastAt: e.lastAt })),
                users: (facets.byUser || []).map((u) => ({
                    id: u._id,
                    role: u.role || null,
                    name: u.name || null,
                    email: u.email || null,
                    credits: u.credits,
                    calls: u.calls,
                    runs: (u.runIds || []).filter(Boolean).length,
                    reveals: u.reveals,
                    revealCredits: u.revealCredits,
                    lastAt: u.lastAt,
                })),
                jobs: (facets.byJob || []).map((j) => {
                    const job = jobs.get(String(j._id));
                    return {
                        id: j._id,
                        title: job?.jobtitle || null,
                        company: job?.company || null,
                        credits: j.credits,
                        calls: j.calls,
                        runs: (j.runIds || []).filter(Boolean).length,
                        reveals: j.reveals,
                        revealCredits: j.revealCredits,
                        lastAt: j.lastAt,
                    };
                }),
                pools: (facets.byPool || []).map((p) => {
                    const owner = p._id ? pools.get(String(p._id)) : null;
                    return {
                        id: p._id || null,
                        name: p._id ? owner?.fullname || owner?.email || "License partner" : "Zepul",
                        credits: p.credits,
                        calls: p.calls,
                    };
                }),
                series: shapeSeries({ rows: facets.series, balances: facets.balance, keys, bucket }),
                errors: (facets.errors || []).map((e) => ({
                    status: e._id?.status ?? null,
                    error: e._id?.error || null,
                    count: e.count,
                    lastAt: e.lastAt,
                    ops: e.ops || [],
                })),
            },
        });
    } catch (error) {
        console.error("DataVertex overview error:", error);
        res.status(500).json({ success: false, message: "Could not load DataVertex usage." });
    }
};

// @route GET /api/admin/vertex-usage/runs  (+ runId for one run, page, limit)
export const getVertexRuns = async (req, res) => {
    try {
        const { match } = usageFilter(req.query);
        const { limit, skip, page } = pageOf(req.query, 50);
        const isContact = { $eq: ["$op", "contact_lookup"] };
        const runId = typeof req.query.runId === "string" && req.query.runId ? req.query.runId.slice(0, 64) : null;
        // One run is looked up whatever the date range.
        if (runId) delete match.at;

        const [result = {}] = await VertexUsage.aggregate([
            { $match: { ...match, runId: runId || { $type: "string" } } },
            {
                $group: {
                    _id: "$runId",
                    start: { $min: "$at" },
                    end: { $max: "$at" },
                    credits: { $sum: "$credits" },
                    calls: { $sum: 1 },
                    failed: { $sum: { $cond: [{ $eq: ["$ok", false] }, 1, 0] } },
                    contactChecks: { $sum: { $cond: [isContact, 1, 0] } },
                    withContact: { $sum: { $cond: [{ $and: [isContact, { $or: ["$found.email", "$found.phone"] }] }, 1, 0] } },
                    pages: { $sum: { $cond: [{ $in: ["$op", ["search", "search_page"]] }, 1, 0] } },
                    jobId: { $first: "$jobId" },
                    user: { $first: "$user" },
                    env: { $first: "$env" },
                    host: { $first: "$host" },
                    auto: { $first: "$auto" },
                },
            },
            { $sort: { start: -1 } },
            { $facet: { rows: [...(skip ? [{ $skip: skip }] : []), { $limit: limit }], total: [{ $count: "n" }] } },
        ]).allowDiskUse(true);

        const rows = result.rows || [];
        const ids = rows.map((r) => r._id);
        const [jobs, records] = await Promise.all([
            jobsById(idList(rows, "jobId")),
            ids.length
                ? Job.aggregate([
                    { $match: { "sourcingRuns.runId": { $in: ids } } },
                    { $unwind: "$sourcingRuns" },
                    { $match: { "sourcingRuns.runId": { $in: ids } } },
                    { $replaceRoot: { newRoot: "$sourcingRuns" } },
                ])
                : [],
        ]);
        const recordOf = new Map(records.map((r) => [r.runId, r]));

        res.status(200).json({
            success: true,
            data: {
                page,
                limit,
                total: result.total?.[0]?.n || 0,
                budget: VERTEX_RUN_CREDIT_BUDGET,
                runs: rows.map((r) => {
                    const record = recordOf.get(r._id);
                    const job = r.jobId ? jobs.get(String(r.jobId)) : null;
                    return {
                        runId: r._id,
                        start: r.start,
                        end: record?.at || r.end,
                        credits: r.credits,
                        calls: r.calls,
                        failed: r.failed,
                        contactChecks: r.contactChecks,
                        withContact: r.withContact,
                        pages: r.pages,
                        job: r.jobId ? { id: r.jobId, title: job?.jobtitle || null, company: job?.company || null } : null,
                        user: r.user || null,
                        env: r.env || null,
                        host: r.host || null,
                        auto: Boolean(r.auto),
                        // No record: the server stopped (restart, deploy) before the run finished.
                        outcome: record ? record.outcome || "completed" : "unrecorded",
                        error: record?.error || null,
                        filters: record?.filters || null,
                        widened: Boolean(record?.widened),
                        found: record?.found ?? null,
                        strong: record?.strong ?? null,
                        partial: record?.partial ?? null,
                        noContact: record?.noContact ?? null,
                        recordedCredits: record?.creditsUsed ?? null,
                    };
                }),
            },
        });
    } catch (error) {
        console.error("DataVertex runs error:", error);
        res.status(500).json({ success: false, message: "Could not load sourcing runs." });
    }
};

/** The call-log query: the shared filters plus op, runId and ok/paid. */
const callFilter = (q) => {
    const { match } = usageFilter(q);
    if (OPS.includes(q.op)) match.op = q.op;
    if (typeof q.runId === "string" && q.runId) {
        // A run's calls are listed whole, whatever the date range.
        match.runId = q.runId.slice(0, 64);
        delete match.at;
    }
    if (q.status === "failed") match.ok = false;
    if (q.status === "paid") match.credits = { $gt: 0 };
    return match;
};

const callRow = (c, jobs, resumes) => {
    const job = c.jobId ? jobs.get(String(c.jobId)) : null;
    const resume = c.resumeId ? resumes.get(String(c.resumeId)) : null;
    return {
        id: c._id,
        at: c.at,
        op: c.op,
        feature: c.feature,
        credits: c.credits || 0,
        balanceAfter: c.balanceAfter ?? null,
        ok: c.ok,
        status: c.status ?? null,
        error: c.error || null,
        durationMs: c.durationMs ?? null,
        found: c.found || {},
        runId: c.runId || null,
        job: c.jobId ? { id: c.jobId, title: job?.jobtitle || null } : null,
        candidate: c.resumeId ? { id: c.resumeId, name: resume?.name || null } : null,
        user: c.user || null,
        auto: Boolean(c.auto),
        env: c.env || null,
        host: c.host || null,
        keyId: c.keyId || null,
        keyVar: c.keyVar || null,
    };
};

const joinCalls = async (calls) => {
    const resumeIds = idList(calls, "resumeId");
    const [jobs, resumes] = await Promise.all([
        jobsById(idList(calls, "jobId")),
        resumeIds.length
            ? Resume.find({ _id: { $in: resumeIds } }).select("name").lean()
                .then((list) => new Map(list.map((r) => [String(r._id), r])))
            : new Map(),
    ]);
    return calls.map((c) => callRow(c, jobs, resumes));
};

// @route GET /api/admin/vertex-usage/calls  (+ op, status=paid|failed, runId, page, limit)
export const getVertexCalls = async (req, res) => {
    try {
        const match = callFilter(req.query);
        const { limit, skip, page } = pageOf(req.query, 200);
        const [calls, total] = await Promise.all([
            VertexUsage.find(match).sort({ at: -1 }).skip(skip).limit(limit).lean(),
            VertexUsage.countDocuments(match),
        ]);
        res.status(200).json({ success: true, data: { page, limit, total, calls: await joinCalls(calls) } });
    } catch (error) {
        console.error("DataVertex calls error:", error);
        res.status(500).json({ success: false, message: "Could not load the call log." });
    }
};

const CSV_MAX_ROWS = 50000;

// Quote every cell, and defuse ones a spreadsheet would run as a formula.
export const csvCell = (value) => {
    let s = value == null ? "" : value instanceof Date ? value.toISOString() : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
};

const CSV_COLUMNS = [
    ["time", (c) => c.at],
    ["operation", (c) => c.op],
    ["feature", (c) => c.feature],
    ["credits", (c) => c.credits],
    ["balance_after", (c) => c.balanceAfter],
    ["ok", (c) => c.ok],
    ["http_status", (c) => c.status],
    ["error", (c) => c.error],
    ["email_found", (c) => c.found?.email],
    ["phone_found", (c) => c.found?.phone],
    ["profile_found", (c) => c.found?.profile],
    ["profiles_returned", (c) => c.found?.profiles],
    ["run_id", (c) => c.runId],
    ["job_id", (c) => c.job?.id],
    ["job_title", (c) => c.job?.title],
    ["candidate", (c) => c.candidate?.name],
    ["user_name", (c) => c.user?.name],
    ["user_role", (c) => c.user?.role],
    ["user_email", (c) => c.user?.email],
    ["auto_started", (c) => c.auto],
    ["environment", (c) => c.env],
    ["host", (c) => c.host],
    ["key_id", (c) => c.keyId],
    ["key_var", (c) => c.keyVar],
    ["duration_ms", (c) => c.durationMs],
];

export const toCsv = (rows) => [
    CSV_COLUMNS.map(([name]) => csvCell(name)).join(","),
    ...rows.map((r) => CSV_COLUMNS.map(([, get]) => csvCell(get(r))).join(",")),
].join("\r\n");

// @route GET /api/admin/vertex-usage/calls.csv  (same filters as /calls)
export const exportVertexCalls = async (req, res) => {
    try {
        const match = callFilter(req.query);
        const calls = await VertexUsage.find(match).sort({ at: -1 }).limit(CSV_MAX_ROWS).lean();
        const csv = toCsv(await joinCalls(calls));
        res.set("Cache-Control", "no-store");
        res.attachment(`datavertex-usage-${new Date().toISOString().slice(0, 10)}.csv`);
        res.type("text/csv; charset=utf-8");
        return res.send(`﻿${csv}`);
    } catch (error) {
        console.error("DataVertex export error:", error);
        res.status(500).json({ success: false, message: "Could not export the call log." });
    }
};

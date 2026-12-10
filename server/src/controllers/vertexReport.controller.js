/**
 * The DataVertex usage report (admin dashboard "Usage report" tab and its PDF)
 * and the credit purchases it measures against. The shaping lives in
 * services/vertexReport.service.js; this file only reads. Coresignal runs and
 * calls are left out: their credits are a different currency.
 *
 * GET    /api/admin/vertex-usage/report?purchaseId= | from=&to=  &tz=
 * GET    /api/admin/vertex-usage/purchases
 * POST   /api/admin/vertex-usage/purchases          { at, credits, balanceBefore?, note? }
 * PATCH  /api/admin/vertex-usage/purchases/:id      same fields
 * DELETE /api/admin/vertex-usage/purchases/:id
 */
import mongoose from "mongoose";
import { VertexUsage, VertexPurchase } from "../models/vertexUsage.model.js";
import { Job } from "../models/job.model.js";
import { User } from "../models/user.model.js";
import Resume from "../models/resume.model.js";
import ResumeData from "../models/resumeData.model.js";
import { getAccount } from "../services/vertex.service.js";
import { buildReport } from "../services/vertexReport.service.js";
import { zoneOf, keyFormatter, bucketKeys } from "./vertexUsage.controller.js";

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const MAX_RUN_MS = 2 * 60 * MIN;
const MAX_RUNS = 5000;

const validDate = (v) => {
    if (!v) return null;
    const d = new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d;
};

const fail = (res, status, message) => res.status(status).json({ success: false, message });

const hasText = (field) => ({ $gt: [{ $strLenCP: { $toString: { $ifNull: [field, ""] } } }, 0] });

// Runs and log rows recorded before providers were tracked have none: DataVertex.
const DV_RUN = { "sourcingRuns.provider": { $ne: "coresignal" } };
const DV_LOG = { provider: { $ne: "coresignal" } };

/** DataVertex sourcing runs with their job id, oldest first. */
const runsBetween = (from, to, limit = MAX_RUNS) => Job.aggregate([
    { $match: { "sourcingRuns.0": { $exists: true } } },
    { $unwind: "$sourcingRuns" },
    { $match: { "sourcingRuns.at": { $lte: to, ...(from ? { $gte: from } : {}) }, ...DV_RUN } },
    { $sort: { "sourcingRuns.at": 1 } },
    { $limit: limit },
    { $replaceRoot: { newRoot: { $mergeObjects: ["$sourcingRuns", { jobId: "$_id" }] } } },
]);

/** Credit-log rows of the given runs, by run and op. */
const logForRuns = async (runIds) => {
    if (!runIds.length) return new Map();
    const rows = await VertexUsage.aggregate([
        { $match: { runId: { $in: runIds } } },
        {
            $group: {
                _id: { runId: "$runId", op: "$op" },
                calls: { $sum: 1 },
                credits: { $sum: "$credits" },
                paid: { $sum: { $cond: [{ $gt: ["$credits", 0] }, 1, 0] } },
                hits: { $sum: { $cond: [{ $gt: ["$found.profiles", 0] }, 1, 0] } },
                email: { $sum: { $cond: ["$found.email", 1, 0] } },
                phone: { $sum: { $cond: ["$found.phone", 1, 0] } },
            },
        },
    ]);
    const map = new Map();
    for (const r of rows) {
        if (!map.has(r._id.runId)) map.set(r._id.runId, {});
        map.get(r._id.runId)[r._id.op] = r;
    }
    return map;
};

const sumOf = async (pipeline) => (await (pipeline))[0] || {};

// @route GET /api/admin/vertex-usage/report
export const getVertexReport = async (req, res) => {
    try {
        const now = new Date();
        const zone = zoneOf(req.query.tz);
        const purchases = await VertexPurchase.find().sort({ at: 1 }).lean();

        let purchase = null;
        let from = validDate(req.query.from);
        let to = validDate(req.query.to) || now;
        if (req.query.purchaseId) {
            purchase = purchases.find((p) => String(p._id) === String(req.query.purchaseId));
            if (!purchase) return fail(res, 404, "That purchase no longer exists.");
            from = new Date(purchase.at);
            to = now;
        }
        if (to > now) to = now;
        if (from && from > to) return fail(res, 400, "The period starts after it ends.");
        // Balance-based figures only make sense for a period that runs to now.
        const toIsNow = now - to < DAY;

        let account = null;
        let accountError = null;
        try {
            account = await getAccount({ timeoutMs: 8000 });
        } catch (e) {
            accountError = e.message;
        }

        const runs = await runsBetween(from, to);
        // All time starts at the first run.
        if (!from) from = runs.length ? new Date(runs[0].at) : new Date(to.getTime() - 6 * DAY);
        const range = { from, to, zone, toIsNow };

        const runIds = runs.map((r) => r.runId).filter(Boolean);
        const periodMatch = { at: { $gte: from, $lte: to }, ...DV_LOG };
        const [prev] = await Job.aggregate([
            { $match: { "sourcingRuns.at": { $lt: from } } },
            { $unwind: "$sourcingRuns" },
            { $match: { "sourcingRuns.at": { $lt: from }, ...DV_RUN } },
            { $sort: { "sourcingRuns.at": -1 } },
            { $limit: 1 },
            { $project: { _id: 0, at: "$sourcingRuns.at" } },
        ]);

        // Profiles saved during the runs (for the per-run split), from just
        // before the first run's window to a minute after the last run.
        const firstAt = runs.length ? new Date(runs[0].at).getTime() : to.getTime();
        const windowFrom = new Date(Math.max(prev?.at ? new Date(prev.at).getTime() : 0, firstAt - MAX_RUN_MS) - MIN);
        const windowTo = new Date(to.getTime() + MIN);

        const [
            logByRun, docs, profileTotals, profileIds, reveals, otherLogged, before, firstLog, jobs,
        ] = await Promise.all([
            logForRuns(runIds),
            runs.length
                ? ResumeData.aggregate([
                    { $match: { source: "vertex", createdAt: { $gt: windowFrom, $lte: windowTo } } },
                    { $project: { _id: 0, c: "$createdAt", e: hasText("$emailId"), p: hasText("$phone") } },
                    { $sort: { c: 1 } },
                ])
                : [],
            sumOf(ResumeData.aggregate([
                { $match: { source: "vertex", createdAt: { $gte: from, $lte: to } } },
                {
                    $group: {
                        _id: null,
                        saved: { $sum: 1 },
                        withEmail: { $sum: { $cond: [hasText("$emailId"), 1, 0] } },
                        withPhone: { $sum: { $cond: [hasText("$phone"), 1, 0] } },
                    },
                },
            ])),
            ResumeData.find({ source: "vertex", createdAt: { $gte: from, $lte: to } }).select("_id").lean(),
            sumOf(VertexUsage.aggregate([
                { $match: { ...periodMatch, op: "phone_lookup" } },
                { $group: { _id: null, calls: { $sum: 1 }, credits: { $sum: "$credits" }, phones: { $sum: { $cond: ["$found.phone", 1, 0] } } } },
            ])),
            // Logged calls tied to no run and no reveal (e.g. a run that never got saved).
            sumOf(VertexUsage.aggregate([
                { $match: { ...periodMatch, op: { $ne: "phone_lookup" }, ...(runIds.length ? { runId: { $nin: runIds } } : {}) } },
                { $group: { _id: null, calls: { $sum: 1 }, credits: { $sum: "$credits" } } },
            ])),
            // Traced before the period: bounds the credits left over at a purchase.
            purchase
                ? Promise.all([
                    sumOf(Job.aggregate([
                        { $match: { "sourcingRuns.at": { $lt: from } } },
                        { $unwind: "$sourcingRuns" },
                        { $match: { "sourcingRuns.at": { $lt: from }, ...DV_RUN } },
                        { $group: { _id: null, credits: { $sum: "$sourcingRuns.creditsUsed" } } },
                    ])),
                    sumOf(VertexUsage.aggregate([
                        { $match: { at: { $lt: from }, op: "phone_lookup", ...DV_LOG } },
                        { $group: { _id: null, credits: { $sum: "$credits" } } },
                    ])),
                ])
                : [{}, {}],
            VertexUsage.findOne(DV_LOG).sort({ at: 1 }).select("at").lean(),
            Job.find({ _id: { $in: [...new Set(runs.map((r) => String(r.jobId)))] } }).select("jobtitle company managerId").lean(),
        ]);

        const managerIds = [...new Set(jobs.map((j) => j.managerId).filter(Boolean).map(String))];
        const [users, statuses] = await Promise.all([
            managerIds.length ? User.find({ _id: { $in: managerIds } }).select("fullname email").lean() : [],
            profileIds.length
                ? Resume.aggregate([
                    { $match: { resumeDataId: { $in: profileIds.map((p) => p._id) } } },
                    { $group: { _id: "$status", n: { $sum: 1 } } },
                ])
                : [],
        ]);

        const report = buildReport({
            range,
            dayKeys: bucketKeys(from, to, "day", zone),
            runs,
            prevRunAt: prev?.at || null,
            docs: docs.map((d) => ({ c: new Date(d.c).getTime(), e: Boolean(d.e), p: Boolean(d.p) })),
            logByRun,
            reveals: { calls: reveals.calls || 0, credits: reveals.credits || 0, phones: reveals.phones || 0 },
            otherLogged: { calls: otherLogged.calls || 0, credits: otherLogged.credits || 0 },
            profiles: {
                saved: profileTotals.saved || 0,
                withEmail: profileTotals.withEmail || 0,
                withPhone: profileTotals.withPhone || 0,
                statuses: statuses.map((s) => ({ status: s._id || "unknown", n: s.n })),
            },
            account,
            accountError,
            purchases,
            purchase,
            tracedBefore: (before[0]?.credits || 0) + (before[1]?.credits || 0),
            jobs: new Map(jobs.map((j) => [String(j._id), { title: j.jobtitle, company: j.company, managerId: j.managerId }])),
            users: new Map(users.map((u) => [String(u._id), { name: u.fullname, email: u.email }])),
            logStartedAt: firstLog?.at || null,
            dayKeyOf: keyFormatter("day", zone),
            now,
        });
        report.purchases = purchases.map(purchaseOut);
        report.truncated = runs.length >= MAX_RUNS;

        return res.status(200).json({ success: true, data: report });
    } catch (error) {
        console.error("DataVertex report error:", error);
        return fail(res, 500, "Couldn't build the DataVertex report.");
    }
};

/* ---- Purchases ------------------------------------------------------------ */

const purchaseOut = (p) => ({
    id: String(p._id),
    at: p.at,
    credits: p.credits,
    balanceBefore: Number.isFinite(p.balanceBefore) ? p.balanceBefore : null,
    note: p.note || "",
    addedBy: p.addedBy?.name || p.addedBy?.email || null,
    createdAt: p.createdAt,
});

/** The fields of a purchase from a request body, or { error }. `partial` for PATCH. */
export const purchaseFields = (body = {}, { partial = false, now = new Date() } = {}) => {
    const out = {};
    if (!partial || body.at !== undefined) {
        const at = validDate(body.at);
        if (!at) return { error: "Give the date of the purchase." };
        if (at.getTime() > now.getTime() + DAY) return { error: "The purchase date is in the future." };
        out.at = at;
    }
    if (!partial || body.credits !== undefined) {
        const credits = Number(body.credits);
        if (!Number.isInteger(credits) || credits < 1 || credits > 10_000_000) return { error: "Credits must be a whole number above zero." };
        out.credits = credits;
    }
    if (body.balanceBefore !== undefined) {
        if (body.balanceBefore === null || body.balanceBefore === "") out.balanceBefore = null;
        else {
            const b = Number(body.balanceBefore);
            if (!Number.isInteger(b) || b < 0 || b > 10_000_000) return { error: "The balance before must be a whole number, zero or more." };
            out.balanceBefore = b;
        }
    }
    if (body.note !== undefined) out.note = String(body.note || "").trim().slice(0, 200);
    return { fields: out };
};

// @route GET /api/admin/vertex-usage/purchases
export const listVertexPurchases = async (req, res) => {
    try {
        const purchases = await VertexPurchase.find().sort({ at: -1 }).lean();
        return res.status(200).json({ success: true, data: purchases.map(purchaseOut) });
    } catch (error) {
        console.error("DataVertex purchases error:", error);
        return fail(res, 500, "Couldn't load the purchases.");
    }
};

// @route POST /api/admin/vertex-usage/purchases
export const addVertexPurchase = async (req, res) => {
    try {
        const { fields, error } = purchaseFields(req.body);
        if (error) return fail(res, 400, error);
        const purchase = await VertexPurchase.create({
            ...fields,
            addedBy: { id: req.user?._id, name: req.user?.fullname, email: req.user?.email },
        });
        return res.status(201).json({ success: true, data: purchaseOut(purchase.toObject()) });
    } catch (error) {
        console.error("DataVertex purchase add error:", error);
        return fail(res, 500, "Couldn't save the purchase.");
    }
};

// @route PATCH /api/admin/vertex-usage/purchases/:id
export const updateVertexPurchase = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "Invalid purchase id.");
        const { fields, error } = purchaseFields(req.body, { partial: true });
        if (error) return fail(res, 400, error);
        const purchase = await VertexPurchase.findByIdAndUpdate(req.params.id, { $set: fields }, { new: true, runValidators: true }).lean();
        if (!purchase) return fail(res, 404, "That purchase no longer exists.");
        return res.status(200).json({ success: true, data: purchaseOut(purchase) });
    } catch (error) {
        console.error("DataVertex purchase update error:", error);
        return fail(res, 500, "Couldn't update the purchase.");
    }
};

// @route DELETE /api/admin/vertex-usage/purchases/:id
export const deleteVertexPurchase = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "Invalid purchase id.");
        const gone = await VertexPurchase.findByIdAndDelete(req.params.id).lean();
        if (!gone) return fail(res, 404, "That purchase no longer exists.");
        return res.status(200).json({ success: true, data: { id: req.params.id } });
    } catch (error) {
        console.error("DataVertex purchase delete error:", error);
        return fail(res, 500, "Couldn't delete the purchase.");
    }
};

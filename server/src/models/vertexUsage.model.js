import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

/**
 * Sourcing credit log: one document per paid-endpoint call (search or lookup),
 * whether it cost anything or not, written by services/vertex.service.js and
 * services/coresignal.service.js. Says what was asked, what it cost, who asked,
 * for which job, and from which server and API key. The admin DataVertex
 * dashboard reads it (DataVertex rows only unless asked for another provider).
 */
const VertexUsageSchema = new mongoose.Schema({
    at: { type: Date, default: Date.now },
    // Who was paid. Rows written before Coresignal was added have none: DataVertex.
    provider: { type: String, enum: ["vertex", "coresignal"], default: "vertex" },
    // DataVertex: search: JD search page 1 (2 credits); search_page: a later page (1);
    // contact_lookup: email + phone during sourcing (3 + 6, each only when found);
    // profile_lookup: detailed profile (1); phone_lookup: phone reveal on a shortlist (6).
    // Coresignal: search / search_page: free ID searches; contact_lookup: email
    // (10, only when found); profile_lookup: Core profile collect (10).
    op: {
        type: String,
        enum: ["search", "search_page", "contact_lookup", "profile_lookup", "phone_lookup"],
        required: true,
    },
    // The app feature that made the call.
    feature: { type: String, enum: ["sourcing", "reveal_phone", "other"], default: "other" },
    credits: { type: Number, default: 0 },   // credits.used on the response
    balanceAfter: Number,                    // credits.remaining on the response
    ok: { type: Boolean, default: true },
    status: Number,                          // HTTP status; 0 when no answer came back
    error: String,
    durationMs: Number,
    // What came back, for hit rates.
    found: {
        email: { type: Boolean, default: false },
        phone: { type: Boolean, default: false },
        profile: { type: Boolean, default: false },
        profiles: { type: Number, default: 0 }, // profiles a search page returned
    },

    // What it was for and who asked.
    runId: String,                           // sourcing run; matches Job.sourcingRuns[].runId
    jobId: { type: ObjectId, ref: "Job" },
    resumeId: { type: ObjectId, ref: "Resume" },
    user: {
        id: ObjectId,
        role: String,                        // manager | recruiter
        name: String,
        email: String,
    },
    licensePartnerId: ObjectId,              // candidate pool: unset for Zepul's own
    auto: { type: Boolean, default: false }, // sourcing started by the post-create countdown

    // Where it ran.
    env: String,                             // production, local, or VERTEX_ENV_LABEL
    host: String,                            // Render service name or machine hostname
    keyId: String,                           // fingerprint of the API key, never the key
    keyVar: String,                          // env var the key was read from
}, { versionKey: false });

VertexUsageSchema.index({ at: -1 });
VertexUsageSchema.index({ runId: 1 }, { sparse: true });
VertexUsageSchema.index({ jobId: 1, at: -1 });
VertexUsageSchema.index({ "user.id": 1, at: -1 });

/**
 * Balance readings (DataVertex GET /account, Coresignal's x-credits-remaining
 * header on a free search), kept whenever the balance changes. The first one
 * per key is the baseline the dashboard reconciles the credit log against:
 * anything the provider charged that the log doesn't hold was spent somewhere
 * that doesn't log.
 */
const VertexBalanceSchema = new mongoose.Schema({
    at: { type: Date, default: Date.now },
    provider: { type: String, enum: ["vertex", "coresignal"], default: "vertex" },
    remaining: Number,
    purchased: Number,
    keyId: String,
    env: String,
    host: String,
}, { versionKey: false });

VertexBalanceSchema.index({ keyId: 1, at: 1 });

/**
 * A DataVertex credit purchase, entered by an admin. DataVertex reports only a
 * lifetime total, so this is what lets the usage report answer "how much of the
 * credits we bought on <date> is gone". `balanceBefore` (credits left just
 * before the purchase) is optional: without it, credits used since the purchase
 * is shown as a range.
 */
const VertexPurchaseSchema = new mongoose.Schema({
    at: { type: Date, required: true },
    credits: { type: Number, required: true, min: 1 },
    balanceBefore: { type: Number, min: 0, default: null },
    note: { type: String, maxlength: 200, default: "" },
    addedBy: {
        id: ObjectId,
        name: String,
        email: String,
    },
}, { timestamps: true, versionKey: false });

VertexPurchaseSchema.index({ at: 1 });

export const VertexUsage = mongoose.models.VertexUsage || mongoose.model("VertexUsage", VertexUsageSchema);
export const VertexBalance = mongoose.models.VertexBalance || mongoose.model("VertexBalance", VertexBalanceSchema);
export const VertexPurchase = mongoose.models.VertexPurchase || mongoose.model("VertexPurchase", VertexPurchaseSchema);

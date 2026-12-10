/**
 * Where sourcing credits go, for every provider (DataVertex and Coresignal):
 * the server identity and API key each call is logged against, the guard that
 * keeps non-production servers from spending, and the writers for the credit
 * log (VertexUsage) and balance readings (VertexBalance). Rows carry the
 * provider they were spent with. See models/vertexUsage.model.js.
 */
import os from "os";
import crypto from "crypto";
import mongoose from "mongoose";
import { VertexUsage, VertexBalance } from "../models/vertexUsage.model.js";

/**
 * The DataVertex API key and the env var it came from. VERTEX_API_KEY is the
 * one to set; DATAVERTEX_API_KEY is an older name, still read so a server set
 * up with it keeps working. The dashboard shows which one a server uses.
 */
export const vertexKey = () => {
    if (process.env.VERTEX_API_KEY) return { key: process.env.VERTEX_API_KEY, keyVar: "VERTEX_API_KEY" };
    if (process.env.DATAVERTEX_API_KEY) return { key: process.env.DATAVERTEX_API_KEY, keyVar: "DATAVERTEX_API_KEY" };
    return { key: null, keyVar: null };
};

/** The Coresignal API key and the env var it came from. */
export const coresignalKey = () =>
    process.env.CORESIGNAL_API_KEY
        ? { key: process.env.CORESIGNAL_API_KEY, keyVar: "CORESIGNAL_API_KEY" }
        : { key: null, keyVar: null };

export const SOURCING_PROVIDERS = ["vertex", "coresignal"];

/** The API key a provider's calls are made, and logged, with. */
export const providerKey = (provider) => (provider === "coresignal" ? coresignalKey() : vertexKey());

/** A short fingerprint that tells keys apart without storing one. */
export const keyFingerprint = (key) =>
    key ? crypto.createHash("sha256").update(key).digest("hex").slice(0, 8) : null;

// Render sets RENDER=true on deployed services. Anything else is a developer
// machine, unless VERTEX_ENV_LABEL names it (e.g. "staging").
export const runtimeEnv = () => process.env.VERTEX_ENV_LABEL || (process.env.RENDER ? "production" : "local");
export const runtimeHost = () => process.env.RENDER_SERVICE_NAME || os.hostname();

/**
 * Paid calls run on the deployed server. A local server shares production's
 * sourcing accounts (server/.env holds the live keys), so it spends only when
 * SOURCING_ALLOW_LOCAL_SPEND=true (VERTEX_ALLOW_LOCAL_SPEND, the older name,
 * still works).
 */
export const spendAllowed = () =>
    Boolean(process.env.RENDER)
    || process.env.SOURCING_ALLOW_LOCAL_SPEND === "true"
    || process.env.VERTEX_ALLOW_LOCAL_SPEND === "true";

export const SPEND_DISABLED = "VERTEX_SPEND_DISABLED";

export const spendDisabledError = () => {
    const err = new Error(
        "Candidate sourcing is turned off on this server, so no credits were spent. "
        + "It runs on the deployed server; to allow it here, set SOURCING_ALLOW_LOCAL_SPEND=true in server/.env."
    );
    err.status = 503;
    err.code = SPEND_DISABLED;
    return err;
};

/** Who made a request, for the credit log. Works for manager and recruiter tokens. */
export const actorOf = (req) => {
    const u = req?.user || {};
    return {
        id: u._id || req?.id || null,
        role: req?.role || u.type || null,
        name: u.fullname || u.name || null,
        email: u.email || null,
    };
};

const clip = (value, max) => (value == null || value === "" ? undefined : String(value).slice(0, max));
const idOrUndefined = (value) => (value && mongoose.isValidObjectId(value) ? value : undefined);

/**
 * Log one paid-endpoint call (Coresignal's free searches are logged too, at 0
 * credits). `ctx` says what it was for:
 * { feature, runId, jobId, resumeId, user, licensePartnerId, auto }.
 * Never throws: a call that went through must not fail because its log line didn't.
 */
export const recordUsage = async ({ provider = "vertex", op, ctx = {}, ok, status, credits, balanceAfter, error, durationMs, found }) => {
    const { key, keyVar } = providerKey(provider);
    const user = ctx.user
        ? {
            id: idOrUndefined(ctx.user.id),
            role: clip(ctx.user.role, 40),
            name: clip(ctx.user.name, 120),
            email: clip(ctx.user.email, 160),
        }
        : undefined;
    try {
        await VertexUsage.create({
            provider,
            op,
            feature: ctx.feature || "other",
            credits: Number(credits) || 0,
            balanceAfter: Number.isFinite(balanceAfter) ? balanceAfter : undefined,
            ok: Boolean(ok),
            status,
            error: clip(error, 300),
            durationMs,
            found,
            runId: clip(ctx.runId, 64),
            jobId: idOrUndefined(ctx.jobId),
            resumeId: idOrUndefined(ctx.resumeId),
            user,
            licensePartnerId: idOrUndefined(ctx.licensePartnerId),
            auto: Boolean(ctx.auto),
            env: runtimeEnv(),
            host: runtimeHost(),
            keyId: keyFingerprint(key),
            keyVar: keyVar || undefined,
        });
    } catch (e) {
        console.error(`Sourcing usage (${provider}) not logged:`, e.message);
    }
};

// Last balance written per key, so readings are stored when they change (or
// every few hours) rather than on every estimate.
const lastReading = new Map();
const READING_EVERY_MS = 6 * 60 * 60 * 1000;

/** Store a balance reading (DataVertex GET /account, Coresignal's balance header). Never throws. */
export const recordBalance = async ({ remaining, purchased, provider = "vertex" }) => {
    if (!Number.isFinite(remaining)) return;
    const keyId = keyFingerprint(providerKey(provider).key);
    const now = Date.now();
    const last = lastReading.get(keyId);
    if (last && last.remaining === remaining && last.purchased === purchased && now - last.at < READING_EVERY_MS) return;
    lastReading.set(keyId, { remaining, purchased, at: now });
    try {
        await VertexBalance.create({
            provider,
            remaining,
            purchased: Number.isFinite(purchased) ? purchased : undefined,
            keyId,
            env: runtimeEnv(),
            host: runtimeHost(),
        });
    } catch (e) {
        lastReading.delete(keyId);
        console.error(`Sourcing balance (${provider}) not logged:`, e.message);
    }
};

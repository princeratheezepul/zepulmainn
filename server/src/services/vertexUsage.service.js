/**
 * Where DataVertex credits go: the server identity and API key every call is
 * logged against, the guard that keeps non-production servers from spending,
 * and the writers for the credit log (VertexUsage) and balance readings
 * (VertexBalance). See models/vertexUsage.model.js.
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

/** A short fingerprint that tells keys apart without storing one. */
export const keyFingerprint = (key) =>
    key ? crypto.createHash("sha256").update(key).digest("hex").slice(0, 8) : null;

// Render sets RENDER=true on deployed services. Anything else is a developer
// machine, unless VERTEX_ENV_LABEL names it (e.g. "staging").
export const runtimeEnv = () => process.env.VERTEX_ENV_LABEL || (process.env.RENDER ? "production" : "local");
export const runtimeHost = () => process.env.RENDER_SERVICE_NAME || os.hostname();

/**
 * Paid calls run on the deployed server. A local server shares production's
 * DataVertex account (server/.env holds the live key), so it spends only when
 * VERTEX_ALLOW_LOCAL_SPEND=true.
 */
export const spendAllowed = () => Boolean(process.env.RENDER) || process.env.VERTEX_ALLOW_LOCAL_SPEND === "true";

export const SPEND_DISABLED = "VERTEX_SPEND_DISABLED";

export const spendDisabledError = () => {
    const err = new Error(
        "DataVertex sourcing is turned off on this server, so no credits were spent. "
        + "It runs on the deployed server; to allow it here, set VERTEX_ALLOW_LOCAL_SPEND=true in server/.env."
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
 * Log one DataVertex call. `ctx` says what it was for:
 * { feature, runId, jobId, resumeId, user, licensePartnerId, auto }.
 * Never throws: a call that went through must not fail because its log line didn't.
 */
export const recordUsage = async ({ op, ctx = {}, ok, status, credits, balanceAfter, error, durationMs, found }) => {
    const { key, keyVar } = vertexKey();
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
        console.error("DataVertex usage not logged:", e.message);
    }
};

// Last balance written per key, so readings are stored when they change (or
// every few hours) rather than on every estimate.
const lastReading = new Map();
const READING_EVERY_MS = 6 * 60 * 60 * 1000;

/** Store a balance reading from GET /account. Never throws. */
export const recordBalance = async ({ remaining, purchased }) => {
    if (!Number.isFinite(remaining)) return;
    const keyId = keyFingerprint(vertexKey().key);
    const now = Date.now();
    const last = lastReading.get(keyId);
    if (last && last.remaining === remaining && last.purchased === purchased && now - last.at < READING_EVERY_MS) return;
    lastReading.set(keyId, { remaining, purchased, at: now });
    try {
        await VertexBalance.create({
            remaining,
            purchased: Number.isFinite(purchased) ? purchased : undefined,
            keyId,
            env: runtimeEnv(),
            host: runtimeHost(),
        });
    } catch (e) {
        lastReading.delete(keyId);
        console.error("DataVertex balance not logged:", e.message);
    }
};

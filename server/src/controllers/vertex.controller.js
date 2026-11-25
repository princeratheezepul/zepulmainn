import ResumeData from "../models/resumeData.model.js";
import Resume from "../models/resume.model.js";
import { Job } from "../models/job.model.js";
import { zepDBAnalysisFor } from "./zepdb.controller.js";
import {
    VERTEX_SOURCE_LIMIT,
    VERTEX_MIN_RELEVANCE,
    VERTEX_MIN_SCORE,
    VERTEX_MIN_SKILL_MATCH,
    lookupCap,
    VERTEX_LOOKUP_BUDGET,
    VERTEX_LOOKUP_MIN_BATCH,
    VERTEX_MAX_SEARCHES,
    SEARCH_CREDITS,
    LOOKUP_CREDITS,
    maxSourcingCredits,
    getCreditsRemaining,
    searchProfiles,
    lookupProfile,
    lookupEmail,
    profileToResumeData,
    searchTiersForJob,
    jdTextForJob,
    relevanceScore,
    scorable,
    hitScore,
    hitTier,
} from "../services/vertex.service.js";

// Candidates belong to one pool: Zepul's (null) or a single License Partner's.
// A recruiter carries the partner on their record; a manager who is itself a
// License Partner is that pool's owner.
export const poolIdFor = (req) =>
    req.role === "manager"
        ? (req.user?.isLicensePartner ? req.user._id : null)
        : (req.user?.licensePartnerId || null);

const toCandidate = (doc, existing, relevance) => ({
    id: doc._id,
    name: doc.name,
    role: doc.role || "N/A",
    experienceYears: doc.experienceYears || 0,
    skills: doc.skills?.points || [],
    email: doc.emailId || "",
    existing,
    relevance,
});

// What a search usually costs: the median spend of the most recent runs that
// spent anything, rounded up to the nearest 10. Null until there's enough history.
const TYPICAL_RUNS = 20;
const typicalSourcingCredits = async () => {
    const runs = await Job.aggregate([
        { $match: { "sourcingRuns.creditsUsed": { $gt: 0 } } },
        { $unwind: "$sourcingRuns" },
        { $match: { "sourcingRuns.creditsUsed": { $gt: 0 } } },
        { $sort: { "sourcingRuns.at": -1 } },
        { $limit: TYPICAL_RUNS },
        { $project: { _id: 0, credits: "$sourcingRuns.creditsUsed" } },
    ]);
    if (runs.length < 3) return null;
    const sorted = runs.map((r) => r.credits).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.min(maxSourcingCredits(), Math.ceil(median / 10) * 10);
};

// Shown before a search runs, so the recruiter knows what it will cost.
export const getSourcingEstimate = async (req, res) => {
    let creditsRemaining = null;
    try {
        creditsRemaining = await getCreditsRemaining();
    } catch (error) {
        console.error("Sourcing balance error:", error.message);
    }
    const maxCredits = maxSourcingCredits();
    let typicalCredits = null;
    try {
        typicalCredits = await typicalSourcingCredits();
    } catch (error) {
        console.error("Sourcing typical cost error:", error.message);
    }
    res.status(200).json({
        success: true,
        data: {
            maxCredits,
            typicalCredits,
            searchCredits: SEARCH_CREDITS,
            perProfileCredits: LOOKUP_CREDITS,
            candidateLimit: VERTEX_SOURCE_LIMIT,
            creditsRemaining,
            enoughCredits: creditsRemaining === null ? true : creditsRemaining >= maxCredits,
        },
    });
};

/** A short human label for the filters a search used. */
const describeSearch = (criteria, job) => {
    if (!criteria) return job.jobtitle || "Search";
    const places = (criteria.location || []).map((p) => String(p).split("::")[0]);
    return [
        criteria.current_title?.[0] || job.jobtitle,
        criteria.keywords?.length ? criteria.keywords.join(", ") : null,
        places.length ? places.join(", ") : null,
        criteria.years_experience?.[0] ? `${criteria.years_experience[0]} yrs` : null,
    ].filter(Boolean).join(" · ");
};

// Scoring calls OpenAI once per candidate. Firing a whole batch at once trips
// its rate limit, and a candidate that couldn't be scored must not pass for a
// weak one, so scoring runs a few at a time and retries once.
const SCORE_CONCURRENCY = 5;
// Once this many looked-up profiles have been scored and fewer than
// VERTEX_MIN_YIELD of them cleared the bar, stop paying for more lookups:
// more of the same search rarely does better.
const FAIL_FAST_LOOKUPS = 60;
const VERTEX_MIN_YIELD = 0.05;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isCreditError = (e) => (e?.status === 403 || e?.status === 402) && /credit/i.test(e?.message || "");

const mapLimit = async (items, limit, fn) => {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    }));
    return out;
};

export const sourceCandidatesForJob = async (req, res) => {
    // With ?stream=1 the response is newline-delimited JSON: progress lines while
    // the run works, then one result (or error) line, so the page can show how
    // many candidates have been found so far.
    let streaming = false;
    const send = (line) => {
        if (!res.writableEnded) res.write(`${JSON.stringify(line)}\n`);
    };
    const finish = (status, body) => {
        if (!streaming) return res.status(status).json(body);
        send(body.success ? { type: "result", ...body } : { type: "error", status, ...body });
        res.end();
    };
    // Closing the page stops the run: nothing would submit the candidates, so
    // further lookups would only waste credits.
    let aborted = false;
    res.on("close", () => {
        if (!res.writableEnded) aborted = true;
    });

    try {
        const licensePartnerId = poolIdFor(req);
        const job = await Job.findById(req.params.jobId).lean();
        if (!job) return finish(404, { success: false, message: "Job not found" });

        if (req.query.stream === "1") {
            res.status(200).set({
                "Content-Type": "application/x-ndjson; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
            });
            res.flushHeaders();
            streaming = true;
        }

        const jd = jdTextForJob(job);
        let creditsUsed = 0;
        let usedCriteria = null;
        let tierIndex = -1;
        let searched = 0; // profiles returned across all searches
        let lookups = 0; // paid lookups so far
        let lookupScored = 0; // of those, how many were scored
        let lookupQualified = 0; // ... and cleared the bar
        let lookupHits = 0; // ... and have an email (ready to hand back)
        let scoreFailures = 0;
        let outOfCredits = false;
        let stoppedEarly = false;
        const tiers = searchTiersForJob(job).slice(0, VERTEX_MAX_SEARCHES);
        const seenUrls = new Set();
        const seenIds = new Set();
        const pool = [];
        const queue = []; // hits worth a lookup
        const weakQueue = []; // poor title fit: looked up only once no search is left

        const rank = (c) => (c.score >= VERTEX_MIN_RELEVANCE ? 1000 : 0) + c.score + (c.open ? 10 : 0);
        // Unscored candidates (scoring failed) fall back to local relevance.
        const order = (c) => (c.ats ?? c.score * 0.8) + c.skillMatch * 10 + (c.open ? 2 : 0);
        const ready = () => pool.filter((c) => c.qualified && c.doc.emailId);

        const progress = (stage) => {
            if (!streaming) return;
            send({
                type: "progress",
                stage,
                target: VERTEX_SOURCE_LIMIT,
                found: Math.min(ready().length, VERTEX_SOURCE_LIMIT),
                qualified: pool.filter((c) => c.qualified).length,
                checked: pool.length,
                scanned: searched,
                creditsUsed,
            });
        };

        // Score a candidate the way the scorecard will (no sourcing credits).
        // The analysis is cached, so submitting shows the same score.
        const assess = async (c) => {
            for (let attempt = 0; attempt < 2 && !c.scored; attempt++) {
                try {
                    const analysis = await zepDBAnalysisFor(c.doc, job, { relevance: c.score });
                    c.ats = Number(analysis.ats_score) || 0;
                    const skills = Array.isArray(analysis.skillScores) ? analysis.skillScores : [];
                    c.skillMatch = skills.length ? skills.filter((s) => Number(s.score) >= 50).length / skills.length : 0;
                    c.scored = true;
                } catch (e) {
                    if (attempt) {
                        console.error("Sourcing pre-score failed:", e.message);
                        scoreFailures++;
                    } else {
                        await sleep(1500);
                    }
                }
            }
            if (!c.scored) {
                c.ats = null;
                c.skillMatch = 0;
            }
            c.qualified = Boolean(c.scored) && c.ats > VERTEX_MIN_SCORE && c.skillMatch >= VERTEX_MIN_SKILL_MATCH;
            return c;
        };
        const assessAll = (list) => mapLimit(list, SCORE_CONCURRENCY, assess);

        // Profiles sourced before are already stored, so they cost nothing to
        // reuse; ones already submitted to this job don't take a slot again.
        const addProfiles = async (profiles) => {
            const urls = profiles.map((p) => p.linkedin_url).filter(Boolean);
            const stored = urls.length ? await ResumeData.find({ linkedinUrl: { $in: urls }, licensePartnerId }) : [];
            const submitted = stored.length
                ? await Resume.find({ jobId: job._id, resumeDataId: { $in: stored.map((d) => d._id) } }).select("resumeDataId").lean()
                : [];
            const submittedIds = new Set(submitted.map((r) => String(r.resumeDataId)));
            const storedUrls = new Set(stored.map((d) => d.linkedinUrl));
            const reusable = stored
                .filter((doc) => !submittedIds.has(String(doc._id)) && !seenIds.has(String(doc._id)))
                .map((doc) => ({ doc, score: relevanceScore(scorable(doc), job), open: false }));
            reusable.forEach((c) => seenIds.add(String(c.doc._id)));
            reusable.sort((a, b) => rank(b) - rank(a));
            pool.push(...reusable);
            await assessAll(reusable);

            // Lookups cost a credit each, so rank the rest of the page by title,
            // employer and location and look up the best first. Hits at excluded
            // employers are never paid for.
            for (const hit of profiles) {
                if (hit.linkedin_url && storedUrls.has(hit.linkedin_url)) continue;
                const tier = hitTier(hit, job);
                if (tier === "excluded") continue;
                (tier === "strong" ? queue : weakQueue).push({ hit, pre: hitScore(hit, job) });
            }
            queue.sort((x, y) => y.pre - x.pre);
            weakQueue.sort((x, y) => y.pre - x.pre);
        };

        // Strictest filters first; each looser tier is only searched when the
        // previous page runs out before enough candidates are found. An empty
        // search is not charged.
        const nextSearch = async () => {
            while (tierIndex + 1 < tiers.length && !aborted) {
                tierIndex++;
                const criteria = tiers[tierIndex];
                let result;
                try {
                    result = await searchProfiles(criteria, jd);
                } catch (e) {
                    // Out of credits mid-run: keep what's been paid for.
                    if (isCreditError(e) && pool.length) {
                        outOfCredits = true;
                        return false;
                    }
                    throw e;
                }
                creditsUsed += result.creditsUsed;
                const fresh = result.profiles.filter((p) => {
                    const key = p.linkedin_url || `id:${p.id}`;
                    if (seenUrls.has(key)) return false;
                    seenUrls.add(key);
                    return true;
                });
                if (!fresh.length) continue;
                usedCriteria = criteria;
                searched += fresh.length;
                await addProfiles(fresh);
                return true;
            }
            return false;
        };

        // Reveal the email of the best qualified candidates that don't have one
        // yet (3 credits each, only when found), no more than are still needed,
        // and save it so it's never paid for twice.
        const revealEmails = async () => {
            while (!aborted && !outOfCredits) {
                const need = VERTEX_SOURCE_LIMIT - ready().length;
                if (need <= 0) return;
                const pending = pool
                    .filter((c) => c.qualified && !c.doc.emailId && !c.emailTried && c.doc.linkedinUrl)
                    .sort((a, b) => order(b) - order(a))
                    .slice(0, need);
                if (!pending.length) return;
                await Promise.all(pending.map(async (c) => {
                    c.emailTried = true;
                    try {
                        const { email, creditsUsed: used } = await lookupEmail(c.doc.linkedinUrl);
                        creditsUsed += used;
                        if (email) {
                            c.doc.emailId = email;
                            await ResumeData.updateOne({ _id: c.doc._id }, { $set: { emailId: email } });
                        }
                    } catch (e) {
                        if (isCreditError(e)) outOfCredits = true;
                        else console.error("Sourcing email lookup failed:", e.message);
                    }
                }));
                progress("emails");
            }
        };

        progress("searching");
        await nextSearch();
        progress("searched");
        await revealEmails();

        // Look up the queue a batch at a time, widening the search when a page
        // runs out, until enough qualified candidates with an email are found.
        // Every candidate still has to clear the same quality bar; this only
        // decides which profiles are worth paying to check.
        const maxLookups = lookupCap();

        // The first batch is full size. After that, look up only about as many
        // as the yield so far says are needed (plus a margin), so the last
        // batches don't overshoot. The yield is smoothed so one bad batch
        // doesn't blow up the next.
        const batchSize = (need) => {
            if (!lookups) return VERTEX_LOOKUP_BUDGET;
            const yieldRate = (lookupHits + 1) / (lookups + 2);
            const size = Math.ceil((need / yieldRate) * 1.25);
            return Math.max(VERTEX_LOOKUP_MIN_BATCH, Math.min(VERTEX_LOOKUP_BUDGET, size));
        };

        for (let guard = 0; guard < 100 && ready().length < VERTEX_SOURCE_LIMIT && lookups < maxLookups; guard++) {
            if (aborted || outOfCredits) break;
            // Hardly anything qualifies (or scoring is down): stop buying profiles.
            if (lookups >= FAIL_FAST_LOOKUPS
                && (lookupScored === 0 || lookupQualified / lookupScored < VERTEX_MIN_YIELD)) {
                stoppedEarly = true;
                break;
            }
            // Out of strong hits: a fresh page (2 credits) before any weak lookup.
            if (!queue.length && tierIndex + 1 < tiers.length) {
                progress("searching");
                await nextSearch();
                await revealEmails();
                continue;
            }
            const source = queue.length ? queue : weakQueue;
            if (!source.length) break;
            const need = VERTEX_SOURCE_LIMIT - ready().length;
            const batch = source.splice(0, Math.min(batchSize(need), maxLookups - lookups));
            lookups += batch.length;
            progress("checking");
            const results = await Promise.all(
                batch.map(({ hit }) => lookupProfile(hit).then((r) => ({ hit, ...r })).catch((e) => {
                    if (isCreditError(e)) outOfCredits = true;
                    else console.error("Sourcing lookup failed:", e.message);
                    return null;
                }))
            );
            const fresh = [];
            for (const r of results.filter(Boolean)) {
                creditsUsed += r.creditsUsed;
                if (!r.profile) continue;
                const body = profileToResumeData(r.profile, r.hit);
                if (!body.name) continue;
                // Saved even if not picked: the lookup is paid for, so a later search reuses it free.
                const doc = await ResumeData.create({ ...body, licensePartnerId });
                seenIds.add(String(doc._id));
                fresh.push({ doc, score: relevanceScore(scorable(doc), job), open: r.profile.open_to_job_opportunities === true });
            }
            pool.push(...fresh);
            progress("scoring");
            await assessAll(fresh);
            lookupScored += fresh.filter((c) => c.scored).length;
            lookupQualified += fresh.filter((c) => c.qualified).length;
            await revealEmails();
            lookupHits += fresh.filter((c) => c.qualified && c.doc.emailId).length;
            progress("checking");
        }

        // Candidates that cleared the bar and have an email come first, highest
        // score first. Profiles already paid for are never thrown away: when
        // fewer than the target cleared the bar, the best of the rest fill the
        // list, marked as below the bar with their real score. No email credits
        // are spent on those.
        const byOrder = (a, b) => order(b) - order(a);
        const strong = ready().sort(byOrder).slice(0, VERTEX_SOURCE_LIMIT);
        const strongIds = new Set(strong.map((c) => String(c.doc._id)));
        const below = pool
            .filter((c) => !strongIds.has(String(c.doc._id)))
            .sort(byOrder)
            .slice(0, VERTEX_SOURCE_LIMIT - strong.length);
        const picked = [...strong.map((c) => ({ c, fit: "strong" })), ...below.map((c) => ({ c, fit: "below" }))];

        // Keep a record of the search for the job's Sourcing & outreach page.
        // Never fails the request: the candidates are what the caller needs.
        await Job.updateOne({ _id: job._id }, {
            $push: {
                sourcingRuns: {
                    at: new Date(),
                    filters: describeSearch(usedCriteria, job),
                    widened: tierIndex > 0,
                    auto: req.query.auto === "1",
                    found: searched,
                    strong: strong.length,
                    partial: below.length,
                    creditsUsed,
                },
            },
        }).catch((e) => console.error("Sourcing run not recorded:", e.message));

        if (aborted) return;
        finish(200, {
            success: true,
            data: {
                job: { title: job.jobtitle, id: job._id },
                candidates: picked.map(({ c, fit }) => ({
                    ...toCandidate(c.doc, null, c.ats ?? undefined),
                    fit,
                    qualified: Boolean(c.qualified),
                })),
                creditsUsed,
                summary: {
                    strong: strong.length,
                    below: below.length,
                    checked: pool.length,
                    stoppedEarly,
                    outOfCredits,
                    scoringFailed: scoreFailures,
                },
            },
        });
    } catch (error) {
        console.error("Sourcing error:", error);
        if (aborted) return;
        const insufficient = isCreditError(error);
        finish(insufficient ? 402 : 500, {
            success: false,
            message: insufficient ? "Not enough sourcing credits for this search." : "Failed to search ZepDB",
        });
    }
};

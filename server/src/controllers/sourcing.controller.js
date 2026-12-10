import { randomUUID } from "crypto";
import mongoose from "mongoose";
import ResumeData from "../models/resumeData.model.js";
import Resume from "../models/resume.model.js";
import { Job } from "../models/job.model.js";
import VertexContactMiss from "../models/vertexContactMiss.model.js";
import { zepDBAnalysisFor } from "./zepdb.controller.js";
import { actorOf, spendAllowed, SPEND_DISABLED } from "../services/vertexUsage.service.js";
import {
    VERTEX_SOURCE_LIMIT,
    VERTEX_MIN_SCORE,
    VERTEX_MIN_SKILL_MATCH,
    VERTEX_LOOKUP_BUDGET,
    VERTEX_LOOKUP_MIN_BATCH,
    VERTEX_RUN_CREDIT_BUDGET,
    VERTEX_MAX_PAGES,
    VERTEX_MAX_SEARCHES,
    SEARCH_PAGE_SIZE,
    SEARCH_CREDITS,
    PAGE_CREDITS,
    LOOKUP_CREDITS,
    EMAIL_CREDITS,
    PHONE_CREDITS,
    CANDIDATE_MAX_CREDITS,
    maxSourcingCredits,
    getCreditsRemaining,
    searchProfiles,
    searchNextPage,
    identifierFor,
    lookupProfile,
    lookupContacts,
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
    phone: doc.phone ? `+${doc.countryCode || "91"} ${doc.phone}` : "",
    existing,
    relevance,
});

// What a search usually costs: the median spend of the most recent runs that
// spent anything, rounded up to the nearest 10. Only contact-first runs count,
// since they pay for contact details as they go, and runs an error cut short
// don't. Null until there's enough history.
const TYPICAL_RUNS = 20;
const typicalSourcingCredits = async () => {
    const runs = await Job.aggregate([
        { $match: { "sourcingRuns.contactFirst": true } },
        { $unwind: "$sourcingRuns" },
        { $match: { "sourcingRuns.contactFirst": true, "sourcingRuns.creditsUsed": { $gt: 0 }, "sourcingRuns.outcome": { $ne: "failed" } } },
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
            pageCredits: PAGE_CREDITS,
            perProfileCredits: LOOKUP_CREDITS,
            emailCredits: EMAIL_CREDITS,
            phoneCredits: PHONE_CREDITS,
            candidateLimit: VERTEX_SOURCE_LIMIT,
            creditsRemaining,
            enoughCredits: creditsRemaining === null ? true : creditsRemaining >= maxCredits,
            // False on a server that may not spend credits (a local one), so the
            // page doesn't start a search that would be refused.
            spendAllowed: spendAllowed(),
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
// DataVertex looks up one person per request and suggests about 10 at a time.
const LOOKUP_CONCURRENCY = 10;
// Once the list can be filled with candidates who have contact details, and
// this many of them have been scored with fewer than VERTEX_MIN_YIELD clearing
// the bar, stop spending: more of the same search rarely does better.
const FAIL_FAST_SCORED = 40;
const VERTEX_MIN_YIELD = 0.05;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isCreditError = (e) => (e?.status === 403 || e?.status === 402) && /credit/i.test(e?.message || "");

// Runs fn over items, `limit` at a time. When a call throws, no new item
// starts (onError hears it at once); calls already in flight finish, then the
// first error is thrown, so what they spent is counted before the run is recorded.
const mapLimit = async (items, limit, fn, { onError } = {}) => {
    const out = new Array(items.length);
    let next = 0;
    let failed = false;
    let firstError;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (!failed && next < items.length) {
            const i = next++;
            try {
                out[i] = await fn(items[i], i);
            } catch (e) {
                if (!failed) {
                    failed = true;
                    firstError = e;
                    onError?.(e);
                }
            }
        }
    }));
    if (failed) throw firstError;
    return out;
};

const hasContact = (doc) => Boolean(doc.emailId || doc.phone);
const contactKey = (hit) => hit.linkedin_url || (hit.id != null ? `id:${hit.id}` : null);
const contactUpdate = ({ email, phone }) => ({
    ...(email ? { emailId: email } : {}),
    ...(phone ? { phone: phone.phone, countryCode: phone.countryCode || "91" } : {}),
});
// Remembered so later runs skip the profile instead of asking DataVertex again.
const rememberNoContact = (key) => {
    if (!key) return;
    VertexContactMiss.updateOne({ key }, { $set: { checkedAt: new Date() } }, { upsert: true })
        .catch((e) => console.error("Sourcing no-contact mark not saved:", e.message));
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
    // Set once the run starts: records it on the job whatever the outcome, so
    // what a run that fails part-way spent is still counted.
    let recordRun = null;
    // An error ends the run: lookups still queued must not spend after it.
    let halted = false;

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

        // Every DataVertex call the run makes is logged with this context, so
        // its credits can be traced to the run, the job and whoever started it.
        const runId = randomUUID();
        const startedAt = new Date();
        const startedBy = actorOf(req);
        const auto = req.query.auto === "1";
        const ctx = { feature: "sourcing", runId, jobId: job._id, user: startedBy, licensePartnerId, auto };

        const jd = jdTextForJob(job);
        const target = VERTEX_SOURCE_LIMIT;
        const budget = VERTEX_RUN_CREDIT_BUDGET;
        let creditsUsed = 0;
        let usedCriteria = null;
        let tierIndex = -1;
        let paging = null; // the current tier's later pages: { continuation, nextStart, total }
        let pages = 0; // search pages that returned profiles
        let searched = 0; // profiles returned across all pages
        let examined = 0; // profiles whose contact details were checked or already known
        let contactChecks = 0; // contact lookups made
        let noContact = 0; // profiles skipped for having neither an email nor a phone
        let scoreFailures = 0;
        let outOfCredits = false;
        let budgetReached = false;
        let stoppedEarly = false;
        const tiers = searchTiersForJob(job).slice(0, VERTEX_MAX_SEARCHES);
        const seenUrls = new Set();
        const seenIds = new Set();
        const pool = []; // candidates with an email or phone, scored against the job
        const stored = []; // profiles sourced before with no contact on file
        const queue = []; // new search hits with a good title fit, best first
        const weakQueue = []; // poor title fit: checked only once no search is left

        // Unscored candidates (scoring failed) fall back to local relevance.
        const order = (c) => (c.ats ?? c.score * 0.8) + c.skillMatch * 10 + (c.open ? 2 : 0);
        const strongOnes = () => pool.filter((c) => c.qualified);
        const spendable = () => budget - creditsUsed;
        const candidate = (doc, open = false) => ({ doc, score: relevanceScore(scorable(doc), job), open });
        const byPre = (x, y) => y.pre - x.pre;

        // One record per run on the job (the Sourcing & outreach page reads
        // them), whatever the outcome. Never fails the request.
        let recorded = false;
        recordRun = async (outcome, extra = {}) => {
            if (recorded) return;
            recorded = true;
            await Job.updateOne({ _id: job._id }, {
                $push: {
                    sourcingRuns: {
                        at: new Date(),
                        startedAt,
                        runId,
                        outcome,
                        startedBy: {
                            id: mongoose.isValidObjectId(startedBy.id) ? startedBy.id : null,
                            role: startedBy.role,
                            name: startedBy.name,
                        },
                        filters: describeSearch(usedCriteria, job),
                        widened: tierIndex > 0,
                        auto,
                        found: searched,
                        strong: 0,
                        partial: 0,
                        creditsUsed,
                        contactFirst: true,
                        pages,
                        noContact,
                        ...extra,
                    },
                },
            }).catch((e) => console.error("Sourcing run not recorded:", e.message));
        };

        const progress = (stage) => {
            if (!streaming) return;
            send({
                type: "progress",
                stage,
                target,
                found: Math.min(strongOnes().length, target),
                qualified: strongOnes().length,
                withContact: pool.length,
                checked: examined,
                noContact,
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

        // Profiles sourced before are already stored: those with contact details
        // are reused and scored free; those without get a contact lookup (but no
        // profile lookup) before they're scored. Ones already submitted to this
        // job don't take a slot again, and profiles recently found to have no
        // contact details are skipped without asking again.
        const addProfiles = async (profiles) => {
            const urls = profiles.map((p) => p.linkedin_url).filter(Boolean);
            const docs = urls.length ? await ResumeData.find({ linkedinUrl: { $in: urls }, licensePartnerId }) : [];
            const submitted = docs.length
                ? await Resume.find({ jobId: job._id, resumeDataId: { $in: docs.map((d) => d._id) } }).select("resumeDataId").lean()
                : [];
            const submittedIds = new Set(submitted.map((r) => String(r.resumeDataId)));
            const storedUrls = new Set(docs.map((d) => d.linkedinUrl));
            const keys = profiles.map(contactKey).filter(Boolean);
            const known = keys.length ? await VertexContactMiss.find({ key: { $in: keys } }).select("key").lean() : [];
            const noContactKeys = new Set(known.map((m) => m.key));

            const reusable = [];
            for (const doc of docs) {
                const id = String(doc._id);
                if (submittedIds.has(id) || seenIds.has(id)) continue;
                seenIds.add(id);
                if (hasContact(doc)) {
                    examined++;
                    reusable.push(candidate(doc));
                } else if (noContactKeys.has(doc.linkedinUrl)) {
                    examined++;
                    noContact++;
                } else {
                    stored.push({ doc, pre: relevanceScore(scorable(doc), job) });
                }
            }

            // Rank the rest of the page by title, employer and location so the
            // best are checked first. Hits at excluded employers are never paid for.
            for (const hit of profiles) {
                if (hit.linkedin_url && storedUrls.has(hit.linkedin_url)) continue;
                if (noContactKeys.has(contactKey(hit))) {
                    examined++;
                    noContact++;
                    continue;
                }
                const tier = hitTier(hit, job);
                if (tier === "excluded") continue;
                (tier === "strong" ? queue : weakQueue).push({ hit, pre: hitScore(hit, job) });
            }
            stored.sort(byPre);
            queue.sort(byPre);
            weakQueue.sort(byPre);

            pool.push(...reusable);
            await assessAll(reusable);
        };

        // More profiles: the next 100 of the current search (1 credit) while it
        // has more, otherwise the next, looser filter tier (a JD search, 2
        // credits). A search that returns nothing isn't charged.
        const nextSearch = async () => {
            while (!aborted && !outOfCredits && pages < VERTEX_MAX_PAGES) {
                const more = Boolean(paging) && paging.nextStart <= paging.total;
                if (!more && tierIndex + 1 >= tiers.length) return false;
                if (spendable() < (more ? PAGE_CREDITS : SEARCH_CREDITS)) {
                    budgetReached = true;
                    return false;
                }
                let result;
                try {
                    if (more) {
                        result = await searchNextPage(paging.continuation, paging.nextStart, ctx);
                        paging.nextStart += SEARCH_PAGE_SIZE;
                    } else {
                        tierIndex++;
                        result = await searchProfiles(tiers[tierIndex], jd, ctx);
                        paging = { continuation: result.continuation, nextStart: 1 + SEARCH_PAGE_SIZE, total: result.total };
                    }
                } catch (e) {
                    // Out of credits mid-run: keep what's been paid for.
                    if (isCreditError(e) && (pool.length || stored.length || queue.length || weakQueue.length)) {
                        outOfCredits = true;
                        return false;
                    }
                    throw e;
                }
                creditsUsed += result.creditsUsed;
                if (!result.profiles.length) {
                    paging.total = 0; // this search has run out
                    continue;
                }
                pages++;
                const fresh = result.profiles.filter((p) => {
                    const key = p.linkedin_url || `id:${p.id}`;
                    if (seenUrls.has(key)) return false;
                    seenUrls.add(key);
                    return true;
                });
                if (!fresh.length) continue;
                usedCriteria = tiers[tierIndex];
                searched += fresh.length;
                await addProfiles(fresh);
                return true;
            }
            return false;
        };

        // Contact details come first: one lookup reveals the email and the phone,
        // each charged only when found. A profile with neither is skipped (and
        // remembered); one with either gets its full profile (1 credit) and is
        // then scored.
        const checkHit = async ({ hit }) => {
            if (aborted || outOfCredits || halted) return null;
            let contact;
            try {
                contact = await lookupContacts(identifierFor(hit), ctx);
            } catch (e) {
                if (isCreditError(e)) outOfCredits = true;
                else console.error("Sourcing contact lookup failed:", e.message);
                return null;
            }
            contactChecks++;
            examined++;
            creditsUsed += contact.creditsUsed;
            if (!contact.email && !contact.phone) {
                noContact++;
                if (contact.none) rememberNoContact(contactKey(hit));
                return null;
            }
            let profile = null;
            // A run that ended while this lookup was in flight (page closed,
            // error, credits gone) doesn't pay for the profile too.
            if (!aborted && !halted && !outOfCredits) {
                try {
                    const r = await lookupProfile(hit, ctx);
                    creditsUsed += r.creditsUsed;
                    profile = r.profile;
                } catch (e) {
                    if (isCreditError(e)) outOfCredits = true;
                    else console.error("Sourcing lookup failed:", e.message);
                }
            }
            // The contact is paid for either way, so a candidate whose full
            // profile couldn't be had is kept and scored on what the search returned.
            const body = { ...profileToResumeData(profile || {}, hit), ...contactUpdate(contact) };
            if (!body.name) return null;
            // Saved even if not picked: it's paid for, so a later search reuses it free.
            const doc = await ResumeData.create({ ...body, licensePartnerId });
            seenIds.add(String(doc._id));
            return candidate(doc, profile?.open_to_job_opportunities === true);
        };

        const checkStored = async ({ doc }) => {
            if (aborted || outOfCredits || halted) return null;
            let contact;
            try {
                contact = await lookupContacts({ linkedin_url: doc.linkedinUrl }, ctx);
            } catch (e) {
                if (isCreditError(e)) outOfCredits = true;
                else console.error("Sourcing contact lookup failed:", e.message);
                return null;
            }
            contactChecks++;
            examined++;
            creditsUsed += contact.creditsUsed;
            if (!contact.email && !contact.phone) {
                noContact++;
                if (contact.none) rememberNoContact(doc.linkedinUrl);
                return null;
            }
            const update = contactUpdate(contact);
            await ResumeData.updateOne({ _id: doc._id }, { $set: update });
            Object.assign(doc, update);
            return candidate(doc);
        };

        // The first batch is full size. After that, check about as many profiles
        // as the yield so far says are needed (plus a margin), so the last batches
        // don't overshoot, and never more than the remaining budget could pay
        // for if every one had an email, a phone and a profile.
        const batchSize = (need) => {
            let size = VERTEX_LOOKUP_BUDGET;
            if (contactChecks) {
                const yieldRate = (strongOnes().length + 1) / (contactChecks + 2);
                size = Math.max(VERTEX_LOOKUP_MIN_BATCH, Math.min(VERTEX_LOOKUP_BUDGET, Math.ceil((need / yieldRate) * 1.25)));
            }
            return Math.min(size, Math.floor(spendable() / CANDIDATE_MAX_CREDITS));
        };

        progress("searching");
        await nextSearch();
        progress("searched");

        // Check profiles a batch at a time, best first, paging on when the
        // current list runs out, until enough candidates with contact details
        // clear the bar or the run's budget is spent. Every candidate still has
        // to clear the same quality bar; contact details only decide who is
        // worth scoring.
        for (let guard = 0; guard < 200; guard++) {
            if (aborted || outOfCredits) break;
            const strongCount = strongOnes().length;
            if (strongCount >= target) break;
            const scored = pool.filter((c) => c.scored).length;
            if (pool.length >= target && pool.length >= FAIL_FAST_SCORED
                && (scored === 0 || strongCount / scored < VERTEX_MIN_YIELD)) {
                stoppedEarly = true;
                break;
            }
            // Stored profiles first (no profile lookup needed), then good title
            // fits; the next page (1-2 credits) before any poor title fit.
            let source = stored.length ? stored : queue.length ? queue : null;
            if (!source) {
                progress("searching");
                if (await nextSearch()) continue;
                if (aborted || outOfCredits || budgetReached) break;
                source = weakQueue.length ? weakQueue : null;
                if (!source) break;
            }
            const size = batchSize(target - strongCount);
            if (size <= 0) {
                budgetReached = true;
                break;
            }
            const batch = source.splice(0, size);
            progress("contacts");
            const found = (await mapLimit(batch, LOOKUP_CONCURRENCY, source === stored ? checkStored : checkHit, {
                onError: () => { halted = true; },
            })).filter(Boolean);
            if (found.length) {
                pool.push(...found);
                progress("scoring");
                await assessAll(found);
            }
            progress("contacts");
        }

        // Candidates that cleared the bar come first, highest score first. Every
        // candidate in the pool has an email or a phone, so when fewer than the
        // target cleared the bar, the best of the rest fill the list, marked as
        // below the bar with their real score.
        const byOrder = (a, b) => order(b) - order(a);
        const strong = strongOnes().sort(byOrder).slice(0, target);
        const strongIds = new Set(strong.map((c) => String(c.doc._id)));
        const below = pool
            .filter((c) => !strongIds.has(String(c.doc._id)))
            .sort(byOrder)
            .slice(0, target - strong.length);
        const picked = [...strong.map((c) => ({ c, fit: "strong" })), ...below.map((c) => ({ c, fit: "below" }))];

        await recordRun(aborted ? "aborted" : outOfCredits ? "out_of_credits" : "completed", {
            strong: strong.length,
            partial: below.length,
        });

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
                    checked: examined,
                    withContact: pool.length,
                    noContact,
                    pages,
                    stoppedEarly,
                    outOfCredits,
                    budgetReached,
                    budget,
                    scoringFailed: scoreFailures,
                },
            },
        });
    } catch (error) {
        console.error("Sourcing error:", error);
        halted = true;
        const insufficient = isCreditError(error);
        // A server that may not spend refuses before any call, so there is no run to record.
        const refused = error?.code === SPEND_DISABLED;
        if (recordRun && !refused) {
            await recordRun(insufficient ? "out_of_credits" : "failed", {
                error: String(error?.message || error).slice(0, 300),
            });
        }
        if (aborted) return;
        if (refused) return finish(503, { success: false, message: error.message });
        finish(insufficient ? 402 : 500, {
            success: false,
            message: insufficient ? "Not enough sourcing credits for this search." : "Failed to search ZepDB",
        });
    }
};

/**
 * ZepDB sourcing: finds candidates for a job outside the uploaded-resume pool
 * with the active sourcing provider (Coresignal or DataVertex, see
 * services/sourcingProviders.js), pays for contact details first, then the
 * profile, scores each candidate against the job and hands back the best.
 */
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import ResumeData from "../models/resumeData.model.js";
import Resume from "../models/resume.model.js";
import { Job } from "../models/job.model.js";
import VertexContactMiss from "../models/vertexContactMiss.model.js";
import { zepDBAnalysisFor } from "./zepdb.controller.js";
import { actorOf, spendAllowed, spendDisabledError, SPEND_DISABLED } from "../services/vertexUsage.service.js";
import {
    SOURCE_LIMIT,
    MIN_SCORE,
    MIN_SKILL_MATCH,
    LOOKUP_BATCH,
    LOOKUP_MIN_BATCH,
    relevanceScore,
    scorable,
} from "../services/sourcingMatch.js";
import { sourcingProvider, isSourcedProfile } from "../services/sourcingProviders.js";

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
// spent anything, rounded up to the nearest 10. Only contact-first runs with
// the same provider count (credits aren't comparable across providers), since
// they pay for contact details as they go, and runs an error cut short don't.
// Runs recorded before providers were tracked were DataVertex. Null until
// there's enough history.
const TYPICAL_RUNS = 20;
const typicalSourcingCredits = async (provider) => {
    const sameProvider = provider.name === "vertex" ? { $in: [null, "vertex"] } : provider.name;
    const runs = await Job.aggregate([
        { $match: { "sourcingRuns.contactFirst": true } },
        { $unwind: "$sourcingRuns" },
        {
            $match: {
                "sourcingRuns.contactFirst": true,
                "sourcingRuns.provider": sameProvider,
                "sourcingRuns.creditsUsed": { $gt: 0 },
                "sourcingRuns.outcome": { $ne: "failed" },
            },
        },
        { $sort: { "sourcingRuns.at": -1 } },
        { $limit: TYPICAL_RUNS },
        { $project: { _id: 0, credits: "$sourcingRuns.creditsUsed" } },
    ]);
    if (runs.length < 3) return null;
    const sorted = runs.map((r) => r.credits).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.min(provider.runBudget, Math.ceil(median / 10) * 10);
};

// Shown before a search runs, so the recruiter knows what it will cost.
export const getSourcingEstimate = async (req, res) => {
    const provider = sourcingProvider();
    let creditsRemaining = null;
    try {
        creditsRemaining = await provider.getCreditsRemaining();
    } catch (error) {
        console.error(`Sourcing balance error (${provider.name}):`, error.message);
    }
    const maxCredits = provider.runBudget;
    let typicalCredits = null;
    try {
        typicalCredits = await typicalSourcingCredits(provider);
    } catch (error) {
        console.error("Sourcing typical cost error:", error.message);
    }
    res.status(200).json({
        success: true,
        data: {
            provider: provider.name,
            providerLabel: provider.label,
            maxCredits,
            typicalCredits,
            searchCredits: provider.costs.search,
            pageCredits: provider.costs.page,
            perProfileCredits: provider.costs.profile,
            emailCredits: provider.costs.email,
            phoneCredits: provider.costs.phone,
            candidateLimit: SOURCE_LIMIT,
            creditsRemaining,
            enoughCredits: creditsRemaining === null ? true : creditsRemaining >= maxCredits,
            // False on a server that may not spend credits (a local one), so the
            // page doesn't start a search that would be refused.
            spendAllowed: spendAllowed(),
        },
    });
};

// Scoring calls OpenAI once per candidate. Firing a whole batch at once trips
// its rate limit, and a candidate that couldn't be scored must not pass for a
// weak one, so scoring runs a few at a time and retries once.
const SCORE_CONCURRENCY = 5;
// Once the list can be filled with candidates who have contact details, and
// this many of them have been scored with fewer than MIN_YIELD clearing
// the bar, stop spending: more of the same search rarely does better.
const FAIL_FAST_SCORED = 40;
const MIN_YIELD = 0.05;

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
const contactUpdate = ({ email, phone }) => ({
    ...(email ? { emailId: email } : {}),
    ...(phone ? { phone: phone.phone, countryCode: phone.countryCode || "91" } : {}),
});
// Remembered so later runs skip the profile instead of asking the provider again.
const rememberNoContact = (key) => {
    if (!key) return;
    VertexContactMiss.updateOne({ key }, { $set: { checkedAt: new Date() } }, { upsert: true })
        .catch((e) => console.error("Sourcing no-contact mark not saved:", e.message));
};

// The spellings one LinkedIn profile URL is stored under (scheme, www,
// trailing slash, case), so a person sourced before through another provider
// is found again.
const linkedinVariants = (url) => {
    const m = String(url || "").match(/linkedin\.com\/in\/([^/?#\s]+)/i);
    if (!m) return url ? [url] : [];
    let slug = m[1];
    try {
        slug = decodeURIComponent(slug);
    } catch {
        // keep it as it came
    }
    const slugs = [...new Set([slug, slug.toLowerCase()])];
    const hosts = ["https://www.linkedin.com", "https://linkedin.com", "http://www.linkedin.com", "http://linkedin.com", "www.linkedin.com", "linkedin.com"];
    return [...new Set([url, ...slugs.flatMap((sl) => hosts.flatMap((h) => [`${h}/in/${sl}`, `${h}/in/${sl}/`]))])];
};

// What a newly bought profile replaces on a stored sourced profile of the same
// person. Contact details on file are kept; uploaded resumes are never overwritten.
const PROFILE_FIELDS = ["name", "role", "experienceYears", "experience", "education", "skills", "searchableSkills", "searchableText", "achievements", "projects", "summary"];
const refreshOf = (existing, body) => {
    const update = {};
    if (isSourcedProfile(existing.source)) {
        for (const field of PROFILE_FIELDS) if (body[field] !== undefined) update[field] = body[field];
    }
    if (body.coresignalId && !existing.coresignalId) update.coresignalId = body.coresignalId;
    if (!existing.emailId && body.emailId) update.emailId = body.emailId;
    if (!existing.phone && body.phone) {
        update.phone = body.phone;
        update.countryCode = body.countryCode || "91";
    }
    return update;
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

        // Every provider call the run makes is logged with this context, so
        // its credits can be traced to the run, the job and whoever started it.
        const runId = randomUUID();
        const startedAt = new Date();
        const startedBy = actorOf(req);
        const auto = req.query.auto === "1";
        const ctx = { feature: "sourcing", runId, jobId: job._id, user: startedBy, licensePartnerId, auto };

        const provider = sourcingProvider();
        const run = provider.forJob(job, ctx);
        const target = SOURCE_LIMIT;
        const budget = provider.runBudget;
        let creditsUsed = 0;
        let usedCriteria = null;
        let tierIndex = -1;
        let paging = null; // the current tier's later pages, as the provider pages them ({ hasMore, ... })
        let pages = 0; // search pages that returned profiles
        let searched = 0; // profiles returned across all pages
        let examined = 0; // profiles whose contact details were checked or already known
        let contactChecks = 0; // contact lookups made
        let noContact = 0; // profiles skipped for having neither an email nor a phone
        let scoreFailures = 0;
        let outOfCredits = false;
        let searchError = null; // a later search failed; the run finishes with what it has
        let budgetReached = false;
        let stoppedEarly = false;
        const tiers = run.tiers;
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
                        filters: usedCriteria ? run.describe(usedCriteria) : job.jobtitle || "Search",
                        widened: tierIndex > 0,
                        auto,
                        found: searched,
                        strong: 0,
                        partial: 0,
                        creditsUsed,
                        contactFirst: true,
                        provider: provider.name,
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
            c.qualified = Boolean(c.scored) && c.ats > MIN_SCORE && c.skillMatch >= MIN_SKILL_MATCH;
            return c;
        };
        const assessAll = (list) => mapLimit(list, SCORE_CONCURRENCY, assess);

        // Profiles sourced before are already stored: those with contact details
        // are reused and scored free; those without get a contact lookup (but no
        // profile lookup) before they're scored. Ones already submitted to this
        // job don't take a slot again, and profiles recently found to have no
        // contact details are skipped without asking again.
        const addProfiles = async (profiles) => {
            const docs = await run.findStored(profiles, licensePartnerId);
            const submitted = docs.length
                ? await Resume.find({ jobId: job._id, resumeDataId: { $in: docs.map((d) => d._id) } }).select("resumeDataId").lean()
                : [];
            const submittedIds = new Set(submitted.map((r) => String(r.resumeDataId)));
            const storedKeys = new Set(docs.map(run.docKey).filter(Boolean));
            const keys = profiles.map(run.hitKey).filter(Boolean);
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
                } else if (noContactKeys.has(run.docKey(doc))) {
                    examined++;
                    noContact++;
                } else {
                    stored.push({ doc, pre: relevanceScore(scorable(doc), job) });
                }
            }

            // Rank the rest of the page so the best are checked first (DataVertex
            // by title, employer and location; Coresignal in its relevance
            // order). Hits at excluded employers are never paid for.
            for (const hit of profiles) {
                const key = run.hitKey(hit);
                if (key && storedKeys.has(key)) continue;
                if (noContactKeys.has(key)) {
                    examined++;
                    noContact++;
                    continue;
                }
                const tier = run.tierOf(hit);
                if (tier === "excluded") continue;
                (tier === "strong" ? queue : weakQueue).push({ hit, pre: run.preScore(hit) });
            }
            stored.sort(byPre);
            queue.sort(byPre);
            weakQueue.sort(byPre);

            pool.push(...reusable);
            await assessAll(reusable);
        };

        // More profiles: the next page of the current search while it has more,
        // otherwise the next, looser filter tier. DataVertex charges for a
        // search page (a JD search 2 credits, a later page 1); Coresignal
        // searches are free. A search that returns nothing isn't charged.
        const nextSearch = async () => {
            while (!aborted && !outOfCredits && !searchError && pages < provider.maxPages) {
                const more = Boolean(paging) && paging.hasMore;
                if (!more && tierIndex + 1 >= tiers.length) return false;
                if (spendable() < (more ? provider.costs.page : provider.costs.search)) {
                    budgetReached = true;
                    return false;
                }
                let result;
                try {
                    if (more) {
                        result = await run.nextPage(paging);
                    } else {
                        tierIndex++;
                        result = await run.firstPage(tiers[tierIndex]);
                    }
                    paging = result.paging;
                } catch (e) {
                    const haveSome = pool.length || stored.length || queue.length || weakQueue.length;
                    // Out of credits mid-run: keep what's been paid for.
                    if (isCreditError(e) && haveSome) {
                        outOfCredits = true;
                        return false;
                    }
                    // A later search failing doesn't undo the candidates already
                    // found (and paid for): stop searching and finish with them.
                    if (haveSome) {
                        console.error("Sourcing search failed mid-run:", e.message);
                        searchError = String(e.message || e).slice(0, 300);
                        return false;
                    }
                    throw e;
                }
                creditsUsed += result.creditsUsed;
                if (!result.profiles.length) continue; // this search has run out (paging.hasMore is false)
                pages++;
                const fresh = result.profiles.filter((p) => {
                    const key = run.hitKey(p) || `id:${p.id}`;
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

        // A bought profile is saved even if not picked: it's paid for, so a
        // later search reuses it free. One already in the pool under the same
        // LinkedIn URL (sourced before, perhaps through the other provider) is
        // refreshed rather than saved twice. It isn't handed back if it's
        // already in this run or on this job; the refresh still records its
        // provider id, so later runs skip it without paying again.
        const saveSourced = async (body) => {
            const urls = linkedinVariants(body.linkedinUrl);
            const existing = urls.length ? await ResumeData.findOne({ linkedinUrl: { $in: urls }, licensePartnerId }).lean() : null;
            if (!existing) return ResumeData.create({ ...body, licensePartnerId });
            if (seenIds.has(String(existing._id))) return null;
            const update = refreshOf(existing, body);
            if (Object.keys(update).length) await ResumeData.updateOne({ _id: existing._id }, { $set: update });
            if (await Resume.exists({ jobId: job._id, resumeDataId: existing._id })) return null;
            return { ...existing, ...update };
        };

        // Contact details come first: one lookup reveals what the provider has
        // (DataVertex: email and phone, each charged only when found;
        // Coresignal: email only). A profile with neither is skipped (and
        // remembered); one with either gets its full profile and is then scored.
        const checkHit = async ({ hit }) => {
            if (aborted || outOfCredits || halted) return null;
            let contact;
            try {
                contact = await run.lookupContacts(hit);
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
                if (contact.none) rememberNoContact(run.hitKey(hit));
                return null;
            }
            let profile = null;
            // A run that ended while this lookup was in flight (page closed,
            // error, credits gone) doesn't pay for the profile too.
            if (!aborted && !halted && !outOfCredits) {
                try {
                    const r = await run.lookupProfile(hit);
                    creditsUsed += r.creditsUsed;
                    profile = r.profile;
                } catch (e) {
                    if (isCreditError(e)) outOfCredits = true;
                    else console.error("Sourcing lookup failed:", e.message);
                }
            }
            // The contact is paid for either way, so a candidate whose full
            // profile couldn't be had is kept and scored on what the search
            // returned (DataVertex hits carry a name and title; Coresignal's don't).
            const body = { ...run.toResumeData(profile, hit), ...contactUpdate(contact) };
            if (!body.name) return null;
            const doc = await saveSourced(body);
            if (!doc) return null;
            seenIds.add(String(doc._id));
            // Someone currently at an excluded company that the search let
            // through stays in ZepDB for other jobs, but isn't handed back here.
            if (profile && run.isExcluded(profile)) return null;
            return candidate(doc, run.isOpenToWork(profile));
        };

        const checkStored = async ({ doc }) => {
            if (aborted || outOfCredits || halted) return null;
            let contact;
            try {
                contact = await run.lookupStoredContacts(doc);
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
                if (contact.none) rememberNoContact(run.docKey(doc));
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
            let size = LOOKUP_BATCH;
            if (contactChecks) {
                const yieldRate = (strongOnes().length + 1) / (contactChecks + 2);
                size = Math.max(LOOKUP_MIN_BATCH, Math.min(LOOKUP_BATCH, Math.ceil((need / yieldRate) * 1.25)));
            }
            return Math.min(size, Math.floor(spendable() / provider.costs.candidateMax));
        };

        // A server that may not spend refuses before any call.
        if (!spendAllowed()) throw spendDisabledError();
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
                && (scored === 0 || strongCount / scored < MIN_YIELD)) {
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
            const found = (await mapLimit(batch, provider.lookupConcurrency, source === stored ? checkStored : checkHit, {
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
            ...(searchError ? { error: `Search stopped early: ${searchError}` } : {}),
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

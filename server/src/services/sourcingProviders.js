/**
 * The sourcing providers behind "Upload Resume from ZepDB": DataVertex and
 * Coresignal. The run in controllers/sourcing.controller.js is the same for
 * both (search, contact details first, then the profile, then scoring); this
 * file is what differs: what each charges, how it pages, how a hit is
 * identified and how its profile becomes ResumeData.
 *
 * SOURCING_PROVIDER picks one ("coresignal" or "vertex"). Left unset, a server
 * with CORESIGNAL_API_KEY sources from Coresignal, otherwise from DataVertex.
 */

import ResumeData from "../models/resumeData.model.js";
import * as dv from "./vertex.service.js";
import * as cs from "./coresignal.service.js";
import { hitTier, hitScore, companyMatches, MAX_SEARCHES } from "./sourcingMatch.js";
import { coresignalKey } from "./vertexUsage.service.js";

// ResumeData.source of a sourced (outside) profile, as opposed to an uploaded resume.
export const SOURCED_PROFILE_SOURCES = ["vertex", "coresignal"];
export const isSourcedProfile = (source) => SOURCED_PROFILE_SOURCES.includes(source);

export const activeProviderName = () => {
    const named = String(process.env.SOURCING_PROVIDER || "").trim().toLowerCase();
    if (named === "coresignal") return "coresignal";
    if (named === "vertex" || named === "datavertex") return "vertex";
    return coresignalKey().key ? "coresignal" : "vertex";
};

/* ---- DataVertex ------------------------------------------------------------ */

/** A short human label for the filters a DataVertex search used. */
const describeVertexSearch = (criteria, job) => {
    const places = (criteria.location || []).map((p) => String(p).split("::")[0]);
    return [
        criteria.current_title?.[0] || job.jobtitle,
        criteria.keywords?.length ? criteria.keywords.join(", ") : null,
        places.length ? places.join(", ") : null,
        criteria.years_experience?.[0] ? `${criteria.years_experience[0]} yrs` : null,
    ].filter(Boolean).join(" · ");
};

// Search hits carry title, employer and location, so they're ranked and the
// weak ones held back before any lookup is paid for.
const vertex = {
    name: "vertex",
    label: "DataVertex",
    runBudget: dv.VERTEX_RUN_CREDIT_BUDGET,
    maxPages: dv.VERTEX_MAX_PAGES,
    // DataVertex looks up one person per request and suggests about 10 at a time.
    lookupConcurrency: 10,
    costs: {
        search: dv.SEARCH_CREDITS,
        page: dv.PAGE_CREDITS,
        profile: dv.LOOKUP_CREDITS,
        email: dv.EMAIL_CREDITS,
        phone: dv.PHONE_CREDITS,
        candidateMax: dv.CANDIDATE_MAX_CREDITS,
    },
    getCreditsRemaining: dv.getCreditsRemaining,

    forJob(job, ctx) {
        const jd = dv.jdTextForJob(job);
        // A page's `paging` says whether the search has more: { continuation, nextStart, total, hasMore }.
        const pagingAfter = (r, nextStart, total) => ({
            continuation: r.continuation,
            nextStart,
            total,
            hasMore: r.profiles.length > 0 && nextStart <= total,
        });
        return {
            tiers: dv.searchTiersForJob(job).slice(0, MAX_SEARCHES),
            describe: (criteria) => describeVertexSearch(criteria, job),
            // A JD search (2 credits), then standard searches for its later pages (1 each).
            async firstPage(criteria) {
                const r = await dv.searchProfiles(criteria, jd, ctx);
                return { profiles: r.profiles, creditsUsed: r.creditsUsed, paging: pagingAfter(r, 1 + dv.SEARCH_PAGE_SIZE, r.total) };
            },
            async nextPage(paging) {
                const r = await dv.searchNextPage(paging.continuation, paging.nextStart, ctx);
                const page = { ...r, continuation: paging.continuation };
                return { profiles: r.profiles, creditsUsed: r.creditsUsed, paging: pagingAfter(page, paging.nextStart + dv.SEARCH_PAGE_SIZE, paging.total) };
            },
            // Profiles are matched to stored ones, and remembered as having no
            // contact details, by LinkedIn URL (or "id:<DataVertex id>" without one).
            hitKey: (hit) => hit.linkedin_url || (hit.id != null ? `id:${hit.id}` : null),
            docKey: (doc) => doc.linkedinUrl,
            findStored(hits, licensePartnerId) {
                const urls = hits.map((p) => p.linkedin_url).filter(Boolean);
                return urls.length ? ResumeData.find({ linkedinUrl: { $in: urls }, licensePartnerId }) : [];
            },
            tierOf: (hit) => hitTier(hit, job),
            preScore: (hit) => hitScore(hit, job),
            lookupContacts: (hit) => dv.lookupContacts(dv.identifierFor(hit), ctx),
            lookupStoredContacts: (doc) => dv.lookupContacts({ linkedin_url: doc.linkedinUrl }, ctx),
            lookupProfile: (hit) => dv.lookupProfile(hit, ctx),
            // A hit whose profile couldn't be had is kept on what the search returned.
            toResumeData: (profile, hit) => dv.profileToResumeData(profile || {}, hit),
            isOpenToWork: (profile) => profile?.open_to_job_opportunities === true,
            // Excluded employers are dropped from the search hits, before any lookup.
            isExcluded: () => false,
        };
    },
};

/* ---- Coresignal ------------------------------------------------------------ */

// Searches are free and return ids only, best match first: the query itself
// filters and ranks, so hits are checked in that order.
const coresignal = {
    name: "coresignal",
    label: "Coresignal",
    runBudget: cs.CS_RUN_CREDIT_BUDGET,
    maxPages: cs.CS_MAX_PAGES,
    // Calls are rate-limited in the service; more workers would only queue.
    lookupConcurrency: 5,
    costs: {
        search: 0,
        page: 0,
        profile: cs.CS_PROFILE_CREDITS,
        email: cs.CS_EMAIL_CREDITS,
        phone: 0,
        candidateMax: cs.CS_CANDIDATE_MAX_CREDITS,
    },
    getCreditsRemaining: cs.getCreditsRemaining,

    forJob(job, ctx) {
        let rank = 0;
        const page = (r, query) => ({
            profiles: r.ids.map((id) => ({ id, rank: rank++ })),
            creditsUsed: r.creditsUsed,
            paging: { query, after: r.next, hasMore: Boolean(r.next) },
        });
        const excluded = job.intake?.conditional?.excludedCompanies;
        return {
            tiers: cs.searchTiersForJob(job).slice(0, MAX_SEARCHES),
            describe: (tier) => tier.label,
            async firstPage(tier) {
                return page(await cs.searchEmployees(tier.query, { ctx }), tier.query);
            },
            // A later page Coresignal refuses ends this tier; the run moves on to the next one.
            async nextPage(paging) {
                try {
                    return page(await cs.searchEmployees(paging.query, { after: paging.after, ctx }), paging.query);
                } catch (e) {
                    if (e.status !== 400 && e.status !== 422) throw e;
                    console.warn(`Coresignal paging stopped (${e.message}); cursor ${paging.after}`);
                    return { profiles: [], creditsUsed: 0, paging: { ...paging, hasMore: false } };
                }
            },
            // Matched to stored profiles, and remembered as having no email, by Coresignal id.
            hitKey: (hit) => `cs:${hit.id}`,
            docKey: (doc) => (doc.coresignalId ? `cs:${doc.coresignalId}` : null),
            findStored(hits, licensePartnerId) {
                const ids = hits.map((h) => h.id);
                return ids.length ? ResumeData.find({ coresignalId: { $in: ids }, licensePartnerId }) : [];
            },
            tierOf: () => "strong",
            preScore: (hit) => -hit.rank,
            lookupContacts: (hit) => cs.lookupEmail(hit.id, ctx),
            lookupStoredContacts: (doc) => cs.lookupEmail(doc.coresignalId, ctx),
            lookupProfile: (hit) => cs.collectProfile(hit.id, ctx),
            // Without the profile there is nothing to save: the hit is only an id.
            toResumeData: (profile) => (profile ? cs.profileToResumeData(profile) : {}),
            isOpenToWork: () => false,
            // The query leaves excluded employers out; this catches a name it missed.
            isExcluded: (profile) => companyMatches(cs.currentEmployerOf(profile), excluded),
        };
    },
};

const PROVIDERS = { vertex, coresignal };

/** The provider sourcing runs use now (or the one named). */
export const sourcingProvider = (name = activeProviderName()) => PROVIDERS[name] || vertex;

/**
 * Coresignal candidate sourcing (https://docs.coresignal.com/).
 *
 * One of the sourcing providers behind "Upload Resume from ZepDB" (see
 * sourcingProviders.js; DataVertex is the other). Sourced candidates are saved
 * as ResumeData, so everything after sourcing is the normal ZepDB flow.
 *
 * Endpoints used, all with the header `apikey: <CORESIGNAL_API_KEY>`:
 *  - search: POST /cdapi/v2/employee_multi_source/search/es_dsl with an
 *    Elasticsearch query. Free. Returns employee ids only, best match first, a
 *    page at a time; the next page is the same POST with
 *    ?after=<x-next-page-after header>.
 *  - email: GET /enrichment/contacts?member_id=<id>. 10 credits when an email
 *    is found. Coresignal has no phone numbers.
 *  - profile: GET /cdapi/v2/employee_multi_source/collect/<id>?bundle=core_employee_data,
 *    the Core employee bundle. 10 credits.
 * Every response carries x-credits-remaining, so a free search reads the
 * balance (there is no balance endpoint).
 *
 * Sourcing looks the email up first and only pays for, and scores, the profile
 * of candidates who have one. Every call is written to the credit log
 * (VertexUsage, provider "coresignal") with what it cost and the `ctx` its
 * caller passes. Outside production paid calls are refused unless the server
 * is allowed to spend (see vertexUsage.service.js).
 */

import {
    coresignalKey,
    spendAllowed,
    spendDisabledError,
    recordUsage,
    recordBalance,
} from "./vertexUsage.service.js";
import {
    text,
    norm,
    STOP,
    ALIASES,
    placesFromLocation,
    effectiveSkills,
} from "./sourcingMatch.js";

const API = "https://api.coresignal.com";
const EMPLOYEE = `${API}/cdapi/v2/employee_multi_source`;
const CONTACTS = `${API}/enrichment/contacts`;

// Core bundle profile. The pricing page lists the Core bundle at 10 credits a
// record; set CORESIGNAL_PROFILE_CREDITS if the account is billed otherwise.
export const CS_PROFILE_CREDITS = Number(process.env.CORESIGNAL_PROFILE_CREDITS) || 10;
// Email lookup, charged only when an email comes back.
export const CS_EMAIL_CREDITS = 10;
// The most one candidate can cost: email and profile.
export const CS_CANDIDATE_MAX_CREDITS = CS_EMAIL_CREDITS + CS_PROFILE_CREDITS;
// Most credits one sourcing run may spend. Every candidate handed back costs
// up to CS_CANDIDATE_MAX_CREDITS, so this is about 30 fully paid candidates.
export const CS_RUN_CREDIT_BUDGET = Number(process.env.CORESIGNAL_RUN_CREDIT_BUDGET) || 600;
// Most search pages one run fetches across all filter tiers. Searches are
// free; this only bounds how far down the results a run digs.
export const CS_MAX_PAGES = Number(process.env.CORESIGNAL_MAX_PAGES) || 10;
// Ids per search page (the API allows up to 1,000).
export const CS_SEARCH_PAGE_SIZE = 100;
// Requests per second, all calls together. Plans allow 5 (trial, Starter) to 100+.
const RPS = Math.max(1, Number(process.env.CORESIGNAL_RPS) || 5);
const TIMEOUT_MS = 30000;
// ES DSL bodies are limited to 15,000 characters.
const QUERY_MAX_CHARS = 14000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numOrNull = (v) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

// Sliding one-second window over request starts, shared by every caller.
const starts = [];
const throttle = async () => {
    for (;;) {
        const now = Date.now();
        while (starts.length && now - starts[0] >= 1000) starts.shift();
        if (starts.length < RPS) {
            starts.push(now);
            return;
        }
        await sleep(1000 - (now - starts[0]) + 5);
    }
};

const retryDelay = (res, attempt) => {
    const after = Number(res.headers.get("retry-after"));
    return Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 1000 * (attempt + 1);
};

const errorText = (data, status) => {
    const detail = data?.detail ?? data?.message ?? data?.error;
    let message = "";
    if (typeof detail === "string") message = detail;
    else if (Array.isArray(detail)) message = detail.map((d) => d?.msg || JSON.stringify(d)).join("; ");
    // The run treats an error naming credits as "out of credits" (see isCreditError).
    if (status === 402) return `Not enough Coresignal credits${message ? ` (${message})` : ""}`;
    return (message || `Coresignal request failed (${status})`).slice(0, 300);
};

// Latest balance seen on any response, so the cost estimate doesn't need a call.
let lastBalance = null;

/**
 * One Coresignal request. With `op` the call is written to the credit log with
 * `ctx`, the credits `costOf(data)` says it cost and what `describe(data)` says
 * came back. `paid` calls are refused where spending is off. `notFound(status,
 * data)` says which error answers are a normal "nothing there"; those resolve
 * with the body instead of throwing. A 429, plus any status in `retryOn`, is
 * retried twice after the server's Retry-After; `retryNetwork` also retries a
 * request that got no answer (free calls only: a paid call that timed out may
 * still have been charged).
 */
const call = async (url, {
    method = "GET",
    body,
    op,
    ctx,
    paid = false,
    costOf,
    describe,
    notFound = () => false,
    retryOn = [],
    retryNetwork = false,
    timeoutMs = TIMEOUT_MS,
} = {}) => {
    const { key } = coresignalKey();
    if (!key) throw new Error("Coresignal sourcing is not configured: set CORESIGNAL_API_KEY.");
    if (paid && !spendAllowed()) throw spendDisabledError();

    const started = Date.now();
    let res;
    let data = null;
    for (let attempt = 0; ; attempt++) {
        await throttle();
        try {
            res = await fetch(url, {
                method,
                headers: {
                    apikey: key,
                    accept: "application/json",
                    ...(body ? { "Content-Type": "application/json" } : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(timeoutMs),
            });
            data = await res.json().catch(() => null);
        } catch (e) {
            if (retryNetwork && attempt < 1) continue;
            if (op) {
                await recordUsage({ provider: "coresignal", op, ctx, ok: false, status: 0, error: e.message, durationMs: Date.now() - started });
            }
            throw e;
        }
        if ((res.status === 429 || retryOn.includes(res.status)) && attempt < 2) {
            await sleep(retryDelay(res, attempt));
            continue;
        }
        break;
    }

    const balanceAfter = numOrNull(res.headers.get("x-credits-remaining"));
    if (balanceAfter !== null) lastBalance = { remaining: balanceAfter, at: Date.now() };
    const ok = res.ok || notFound(res.status, data);
    if (op) {
        let found;
        try {
            found = ok && describe ? describe(data) : undefined;
        } catch {
            found = undefined;
        }
        await recordUsage({
            provider: "coresignal",
            op,
            ctx,
            ok,
            status: res.status,
            credits: ok && costOf ? costOf(data) : 0,
            balanceAfter: balanceAfter ?? undefined,
            error: ok ? undefined : errorText(data, res.status),
            durationMs: Date.now() - started,
            found,
        });
    }
    if (!ok) {
        const err = new Error(errorText(data, res.status));
        err.status = res.status;
        throw err;
    }
    return { data, headers: res.headers, status: res.status };
};

const BALANCE_TTL_MS = 60 * 1000;

/**
 * The account balance: { remaining, purchased: null } credits. Read from the
 * x-credits-remaining header of a free search that matches nothing, unless a
 * call in the last minute already reported it. Readings are kept when they
 * change, so the dashboard can reconcile what Coresignal charged against the log.
 */
export const getAccount = async ({ timeoutMs, fresh = false } = {}) => {
    if (!fresh && lastBalance && Date.now() - lastBalance.at < BALANCE_TTL_MS) {
        return { remaining: lastBalance.remaining, purchased: null, checkedAt: new Date(lastBalance.at).toISOString() };
    }
    const { headers } = await call(`${EMPLOYEE}/search/es_dsl?items_per_page=1`, {
        method: "POST",
        body: { query: { term: { id: 0 } } },
        timeoutMs,
        retryNetwork: true,
    });
    const remaining = numOrNull(headers.get("x-credits-remaining"));
    await recordBalance({ remaining, provider: "coresignal" });
    return { remaining, purchased: null, checkedAt: new Date().toISOString() };
};

export const getCreditsRemaining = async () => (await getAccount()).remaining;

// The search answers with a bare array of ids; accept a wrapped list too.
const idsOf = (data) => {
    const list = Array.isArray(data) ? data
        : Array.isArray(data?.results) ? data.results
            : Array.isArray(data?.data) ? data.data
                : [];
    return list
        .map((v) => Number(v && typeof v === "object" ? v.id : v))
        .filter((n) => Number.isSafeInteger(n) && n > 0);
};

// On the last page Coresignal still sends x-next-page-after, set to "None";
// sent back, that is refused ("Invalid value for after parameter").
const cursorOf = (value) => {
    const v = String(value ?? "").trim();
    return v && !/^(none|null|undefined)$/i.test(v) ? v : null;
};

/**
 * One page of an ES DSL employee search (free): { ids, next, total }. `ids`
 * are best match first; `next` is the cursor for the following page, null on
 * the last one (a page shorter than asked for is the last).
 */
export const searchEmployees = async (query, { after = null, ctx } = {}) => {
    const params = new URLSearchParams({ items_per_page: String(CS_SEARCH_PAGE_SIZE) });
    if (after) params.set("after", after);
    const { data, headers } = await call(`${EMPLOYEE}/search/es_dsl?${params}`, {
        method: "POST",
        body: query,
        op: after ? "search_page" : "search",
        ctx,
        costOf: () => 0,
        describe: (d) => ({ profiles: idsOf(d).length }),
        // 503: the search took too long or the service is busy; Coresignal asks for one retry.
        retryOn: [503],
        retryNetwork: true,
    });
    const ids = idsOf(data);
    const next = ids.length >= CS_SEARCH_PAGE_SIZE ? cursorOf(headers.get("x-next-page-after")) : null;
    return { ids, next, total: numOrNull(headers.get("x-total-results")), creditsUsed: 0 };
};

// code 0 / FOUND: found; 1 / NOT_FOUND: no such member or no email; 2 /
// NOT_ACCESSIBLE: withheld under EEA/UK privacy rules. A found email is HTTP
// 200; the other two come back as HTTP 400, e.g. {"code":1,"message":"NOT_FOUND","data":null}.
const EMAIL_FOUND = 0;
const EMAIL_NOT_FOUND = 1;
const EMAIL_NOT_ACCESSIBLE = 2;
const EMAIL_MESSAGES = { FOUND: EMAIL_FOUND, NOT_FOUND: EMAIL_NOT_FOUND, NOT_ACCESSIBLE: EMAIL_NOT_ACCESSIBLE };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const emailCode = (data) => {
    if (!data || typeof data !== "object") return null;
    if (data.code != null && Number.isFinite(Number(data.code))) return Number(data.code);
    return EMAIL_MESSAGES[String(data.message || "").toUpperCase()] ?? null;
};
const emailOf = (data) => {
    if (emailCode(data) !== EMAIL_FOUND) return "";
    const email = text(data.data?.email);
    return EMAIL_RE.test(email) ? email : "";
};

/**
 * Email for a Coresignal employee id: { email, phone: null, creditsUsed, none }.
 * 10 credits, charged only when one is found. `none` is true when Coresignal
 * said it has none (or may not share it), so the profile can be skipped on
 * later runs. Only its own answer codes count: an error without one (a bare
 * 404, say) stays an error, so a wrong URL can't mark every profile as having
 * no email.
 */
export const lookupEmail = async (memberId, ctx) => {
    const { data } = await call(`${CONTACTS}?member_id=${encodeURIComponent(memberId)}`, {
        op: "contact_lookup",
        ctx,
        paid: true,
        notFound: (status, d) => status >= 400 && status < 500 && [EMAIL_NOT_FOUND, EMAIL_NOT_ACCESSIBLE].includes(emailCode(d)),
        costOf: (d) => (emailCode(d) === EMAIL_FOUND ? CS_EMAIL_CREDITS : 0),
        describe: (d) => ({ email: Boolean(emailOf(d)) }),
    });
    const code = emailCode(data);
    const email = emailOf(data);
    if (!email && code !== EMAIL_NOT_FOUND && code !== EMAIL_NOT_ACCESSIBLE) {
        // Billed or unrecognised: if we can't read it, the response shape changed.
        console.warn("Coresignal email lookup not parsed:", JSON.stringify(data)?.slice(0, 200));
    }
    return {
        email,
        phone: null,
        creditsUsed: code === EMAIL_FOUND ? CS_EMAIL_CREDITS : 0,
        none: code === EMAIL_NOT_FOUND || code === EMAIL_NOT_ACCESSIBLE,
    };
};

/** The Core employee record for an id (10 credits): { profile, creditsUsed }. */
// Said once per server start: a bought profile with no LinkedIn link means the
// record's shape differs from what linkedinUrlOf reads.
let warnedNoLink = false;
const warnIfNoLink = (profile) => {
    if (warnedNoLink || !profile || linkedinUrlOf(profile)) return;
    warnedNoLink = true;
    const keys = Object.keys(profile);
    console.warn(`Coresignal profile ${profile.id} has no LinkedIn link we can read; URL-like fields: ${keys.filter((k) => /url|network|linkedin|shorthand|profile/i.test(k)).join(", ") || "none"}; all fields: ${keys.join(", ")}`);
};

export const collectProfile = async (id, ctx) => {
    const isRecord = (d) => Boolean(d && typeof d === "object" && !Array.isArray(d) && (d.id || d.full_name));
    const { data } = await call(`${EMPLOYEE}/collect/${encodeURIComponent(id)}?bundle=core_employee_data`, {
        op: "profile_lookup",
        ctx,
        paid: true,
        notFound: (status) => status === 404,
        costOf: (d) => (isRecord(d) ? CS_PROFILE_CREDITS : 0),
        describe: (d) => ({ profile: isRecord(d) }),
    });
    if (isRecord(data)) warnIfNoLink(data);
    return { profile: isRecord(data) ? data : null, creditsUsed: isRecord(data) ? CS_PROFILE_CREDITS : 0 };
};

/* ---- Profile -> ResumeData ---------------------------------------------- */

const first = (...vals) => vals.map(text).find(Boolean) || "";
const clip = (value, max) => {
    const t = text(value);
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
// Lists come in profile order (order_in_profile 1 is the top entry).
const inOrder = (list) => (Array.isArray(list) ? list : [])
    .filter((e) => e && typeof e === "object")
    .map((e, i) => ({ e, o: Number.isFinite(Number(e.order_in_profile)) ? Number(e.order_in_profile) : 1000 + i }))
    .sort((a, b) => a.o - b.o)
    .map(({ e }) => e);
const isActive = (e) => e.active_experience === 1 || e.active_experience === true;

const dateRange = (e) => {
    const from = text(e.date_from) || (e.date_from_year ? String(e.date_from_year) : "");
    const to = text(e.date_to) || (e.date_to_year ? String(e.date_to_year) : "");
    if (from) return to ? `${from} - ${to}` : isActive(e) ? `${from} - Present` : from;
    const months = Number(e.duration_months);
    return Number.isFinite(months) && months > 0 ? `${months} months` : "";
};

const yearsFromHistory = (entries) => {
    const starts = entries.map((e) => Number(e.date_from_year)).filter((y) => y > 1950);
    return starts.length ? Math.max(0, new Date().getFullYear() - Math.min(...starts)) : 0;
};

// The profile link. The docs name professional_network_url; records also carry
// an undocumented linkedin_url, and the profile's shorthand name (the part
// after /in/), from which the link can be rebuilt. Searches show all of these
// filled on every profile.
const LINKEDIN_HOST = /(^|\.)linkedin\.com$/i;
const SLUG = /^[A-Za-z0-9%_.-]{2,100}$/;
export const linkedinUrlOf = (p) => {
    for (const value of [p?.professional_network_url, p?.linkedin_url, p?.profile_url]) {
        const v = text(value);
        if (!v) continue;
        try {
            const url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`);
            if (LINKEDIN_HOST.test(url.hostname) && url.pathname.length > 1) return url.href;
        } catch {
            // not a web address; may be a bare shorthand name, below
        }
        if (SLUG.test(v)) return `https://www.linkedin.com/in/${v}`;
    }
    const names = Array.isArray(p?.professional_network_shorthand_names) ? p.professional_network_shorthand_names : [];
    const slug = [p?.professional_network_canonical_shorthand_name, ...names].map(text).find((v) => SLUG.test(v));
    return slug ? `https://www.linkedin.com/in/${slug}` : "";
};

/** The current employer on a Core record (active role first, else the top one). */
export const currentEmployerOf = (profile) => {
    const entries = inOrder(profile?.experience);
    return text((entries.find(isActive) || entries[0])?.company_name);
};

/** A ResumeData document body for a Core employee record. */
export const profileToResumeData = (p) => {
    const history = inOrder(p.experience);
    const experience = history.slice(0, 12).map((e) => ({
        title: text(e.position_title),
        company: text(e.company_name),
        duration: dateRange(e),
        points: [clip(e.description, 600)].filter(Boolean),
    })).filter((e) => e.title || e.company);
    const education = inOrder(p.education).slice(0, 6).map((e) => ({
        institution: text(e.institution_name),
        degree: text(e.degree),
        points: [clip(e.description, 300)].filter(Boolean),
    })).filter((e) => e.institution || e.degree);
    const skills = [...new Set((Array.isArray(p.inferred_skills) ? p.inferred_skills : []).map(text).filter(Boolean))].slice(0, 50);
    const achievements = [
        ...inOrder(p.certifications).map((c) => [text(c.title), text(c.issuer)].filter(Boolean).join(" · ")),
        ...inOrder(p.awards).map((a) => text(a.title)),
    ].filter(Boolean).slice(0, 10);
    const projects = inOrder(p.projects).slice(0, 6)
        .map((pr) => ({ title: text(pr.name), points: [clip(pr.description, 300)].filter(Boolean) }))
        .filter((pr) => pr.title);
    const months = Number(p.total_experience_duration_months);
    const id = Number(p.id);

    return {
        name: first(p.full_name, [text(p.first_name), text(p.last_name)].filter(Boolean).join(" ")),
        role: first(p.active_experience_title, experience[0]?.title, p.headline),
        experienceYears: Number.isFinite(months) && months > 0 ? Math.round(months / 12) : yearsFromHistory(history),
        experience,
        education,
        skills: { points: skills },
        searchableSkills: skills.map((s) => s.toLowerCase()),
        searchableText: clip([p.headline, p.summary, p.location_full, ...skills].map(text).filter(Boolean).join(" "), 4000),
        achievements: { points: achievements },
        projects,
        linkedinUrl: linkedinUrlOf(p) || undefined,
        summary: clip([p.headline, p.summary].map(text).filter(Boolean).join("\n"), 2000),
        source: "coresignal",
        ...(Number.isSafeInteger(id) && id > 0 ? { coresignalId: id } : {}),
    };
};

/* ---- Search queries ------------------------------------------------------- */

const SENIORITY = /^(senior|sr\.?|junior|jr\.?|lead|principal|staff|associate|mid[- ]?level|entry[- ]?level)\s+/i;
const GENERIC_TITLES = new Set(["engineer", "developer", "manager", "analyst", "consultant", "designer", "architect", "executive", "specialist", "associate", "lead"]);

/** "Senior Backend Engineer (Node.js) - Pune" -> "Backend Engineer". */
export const coreTitle = (title) => {
    const whole = text(title)
        .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
        .split(/\s[-–—|:/]\s|[|;,]/)[0]
        .replace(/\s+/g, " ")
        .trim();
    let core = whole;
    while (SENIORITY.test(core)) core = core.replace(SENIORITY, "");
    core = core.replace(/\s+(i{1,3}|iv|[1-4])$/i, "").trim();
    // "Principal Engineer" would leave a bare "Engineer": keep the whole title then.
    return core && !GENERIC_TITLES.has(core.toLowerCase()) ? core : whole;
};

// A role is titled after the work or after the person doing it: "Medical
// Writing" jobs are mostly held by "Medical Writers". Only pairs where both
// forms name the same role are listed.
const ROLE_FORMS = [
    ["writing", "Writer"], ["writer", "Writing"],
    ["editing", "Editor"], ["editor", "Editing"],
    ["recruiting", "Recruiter"], ["recruiter", "Recruiting"],
    ["accounting", "Accountant"], ["accountant", "Accounting"],
    ["testing", "Tester"], ["tester", "Testing"],
    ["programming", "Programmer"], ["programmer", "Programming"],
].map(([from, to]) => [new RegExp(`\\b${from}\\b`, "i"), to]);

/** Titles profiles use for the same role: Engineer/Developer, Writing/Writer, Backend/Back End, ... */
export const titleVariants = (title) => {
    const out = new Set([coreTitle(title)].filter(Boolean));
    const add = (t) => out.add(t.replace(/\s+/g, " ").trim());
    for (const t of [...out]) {
        if (/\bengineer\b/i.test(t)) add(t.replace(/\bengineer\b/i, "Developer"));
        if (/\bdeveloper\b/i.test(t)) add(t.replace(/\bdeveloper\b/i, "Engineer"));
    }
    for (const t of [...out]) {
        for (const [re, to] of ROLE_FORMS) if (re.test(t)) add(t.replace(re, to));
    }
    const SPELLINGS = [
        [/\bfull[- ]stack\b/i, "Fullstack"], [/\bfullstack\b/i, "Full Stack"],
        [/\bfront[- ]end\b/i, "Frontend"], [/\bfrontend\b/i, "Front End"],
        [/\bback[- ]end\b/i, "Backend"], [/\bbackend\b/i, "Back End"],
    ];
    for (const t of [...out]) {
        for (const [re, to] of SPELLINGS) if (re.test(t)) add(t.replace(re, to));
    }
    return [...out].slice(0, 8);
};

// LinkedIn spells some Indian cities (and areas) differently from job posts.
const PLACE_ALIASES = {
    bangalore: ["Bengaluru"], bengaluru: ["Bangalore"],
    gurgaon: ["Gurugram"], gurugram: ["Gurgaon"],
    bombay: ["Mumbai"], madras: ["Chennai"], calcutta: ["Kolkata"], poona: ["Pune"],
    "new delhi": ["Delhi"], delhi: ["New Delhi"],
    "delhi ncr": ["Delhi", "Gurugram", "Noida", "Ghaziabad", "Faridabad"],
    ncr: ["Delhi", "Gurugram", "Noida", "Ghaziabad", "Faridabad"],
    trivandrum: ["Thiruvananthapuram"], thiruvananthapuram: ["Trivandrum"],
    cochin: ["Kochi"], kochi: ["Cochin"], mysore: ["Mysuru"], mysuru: ["Mysore"],
    baroda: ["Vadodara"], vizag: ["Visakhapatnam"],
};
// "Hyderabad, India" means Hyderabad: OR-ing in the country would match the
// whole country, so a country only counts when it's the only place given.
const COUNTRIES = new Set(["india", "united states", "usa", "united kingdom", "uk", "canada", "australia",
    "singapore", "united arab emirates", "uae", "germany", "netherlands", "ireland", "france"]);
const placeVariants = (places) => {
    const cities = places.filter((p) => !COUNTRIES.has(p.toLowerCase()));
    return [...new Set((cities.length ? cities : places).flatMap((p) => [p, ...(PLACE_ALIASES[p.toLowerCase()] || [])]))];
};

const phrase = (field, query, extra) => ({ match_phrase: { [field]: extra ? { query, ...extra } : query } });
const anyOf = (clauses, min = 1) => ({ bool: { should: clauses, minimum_should_match: min } });

const titleClause = (variants) => anyOf(variants.flatMap((t) => [
    phrase("active_experience_title", t, { slop: 2, boost: 3 }),
    phrase("headline", t, { slop: 2 }),
]));

// The distinctive words of each title variant ("backend", "back end" for
// "Senior Backend Engineer"; "medical writing", "medical writer"), all of one
// variant's words required, in any order: the last, loosest tier.
const looseTitleWords = (title) => {
    const wordsOf = (t) => norm(t).split(" ").filter((w) => w.length > 1 && !STOP.has(w)).join(" ");
    const sets = [...new Set(titleVariants(title).map(wordsOf).filter(Boolean))];
    return sets.length ? sets : [coreTitle(title)];
};
const looseTitleClause = (wordSets) => anyOf(wordSets.flatMap((words) => [
    { match: { active_experience_title: { query: words, operator: "and", boost: 2 } } },
    { match: { headline: { query: words, operator: "and" } } },
]));

// Single letters and two-letter terms ("go", "c#") match too much to search on.
const searchableTerm = (s) => s.replace(/[^a-z0-9]/gi, "").length >= 3;
const skillClause = (skill) => {
    const terms = [...new Set([skill, ...(ALIASES[norm(skill)] || [])].map(text).filter(searchableTerm))];
    if (!terms.length) return null;
    return anyOf(terms.map((t) => ({
        multi_match: { query: t, type: "phrase", fields: ["inferred_skills^2", "headline", "summary"] },
    })));
};

// Someone whose current role is at one of these companies.
const currentEmployerClause = (companies) => ({
    nested: {
        path: "experience",
        query: {
            bool: {
                filter: [{ term: { "experience.active_experience": 1 } }],
                should: companies.map((c) => phrase("experience.company_name", c)),
                minimum_should_match: 1,
            },
        },
    },
});

const companyList = (list) => (list || []).map(text).filter((c) => c && c.split(/\s+/).length <= 4);

/**
 * Search tiers for a job, strictest first: { label, query } with an ES DSL
 * body ranked by relevance. Searching is free, so the run walks down the list
 * until one returns enough people:
 *  1. title + location + experience, and 2 of the 3 key skills;
 *  2. title + location + experience;
 *  3. title + experience (location only ranks);
 *  4. the title's distinctive words (location and experience only rank).
 * Every tier leaves out deleted profiles and people currently at an excluded
 * company, and ranks up the job's skills and target companies.
 */
export const searchTiersForJob = (job) => {
    const jobTitle = text(job.jobtitle);
    const strictTitle = titleClause(titleVariants(jobTitle));
    const looseTitle = looseTitleClause(looseTitleWords(jobTitle));

    const places = placesFromLocation(job.location).filter((p) => p.length > 3);
    const location = places.length ? anyOf(placeVariants(places).map((p) => phrase("location_full", p))) : null;

    const min = Number(job.experience) || 0;
    const max = Number(job.intake?.experienceMax) || 0;
    const hiYears = max || min + 10;
    const experience = min || max
        ? { range: { total_experience_duration_months: { gte: Math.max(0, min * 12 - 6), lte: hiYears * 12 + 12 } } }
        : null;

    const nice = job.intake?.niceToHaveSkills || [];
    const must = effectiveSkills(job).filter((s) => !nice.includes(s));
    // Key skills: the first three must-haves that can be searched on.
    const keyed = must
        .filter((s) => s.split(/\s+/).length <= 3)
        .map((skill) => ({ skill, clause: skillClause(skill) }))
        .filter((k) => k.clause)
        .slice(0, 3);
    const keywords = keyed.map((k) => k.skill);
    const keyClauses = keyed.map((k) => k.clause);

    const cond = job.intake?.conditional || {};
    const excluded = companyList(cond.excludedCompanies);
    const targets = companyList(cond.targetCompanies);
    const mustNot = [{ term: { is_deleted: 1 } }, ...(excluded.length ? [currentEmployerClause(excluded)] : [])];
    const rank = (extra, skillCount) => [
        ...[...must.slice(0, skillCount), ...nice.slice(0, 3)].map(skillClause).filter(Boolean),
        ...(targets.length ? [currentEmployerClause(targets)] : []),
        ...extra,
    ];

    const build = (must_, filter, extra) => {
        for (const skillCount of [6, 3, 0]) {
            const should = rank(extra, skillCount);
            const query = {
                query: {
                    bool: {
                        must: must_,
                        ...(filter.length ? { filter } : {}),
                        ...(should.length ? { should } : {}),
                        must_not: mustNot,
                    },
                },
                sort: ["_score"],
            };
            if (JSON.stringify(query).length <= QUERY_MAX_CHARS || !skillCount) return query;
        }
        return null;
    };

    const yrs = experience ? `${min}-${hiYears} yrs` : null;
    const label = (...parts) => [jobTitle, ...parts].filter(Boolean).join(" · ");
    const strictFilters = [location, experience].filter(Boolean);

    const tiers = [];
    if (keyClauses.length) {
        tiers.push({
            label: label(keywords.join(", "), places.join(", "), yrs),
            query: build([strictTitle, anyOf(keyClauses, Math.min(2, keyClauses.length))], strictFilters, []),
        });
    }
    tiers.push({ label: label(places.join(", "), yrs), query: build([strictTitle], strictFilters, []) });
    if (location) tiers.push({ label: label(yrs), query: build([strictTitle], experience ? [experience] : [], [location]) });
    tiers.push({ label: label("related titles"), query: build([looseTitle], [], [location, experience].filter(Boolean)) });

    const seen = new Set();
    return tiers.filter((t) => {
        const key = JSON.stringify(t.query);
        if (!t.query || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

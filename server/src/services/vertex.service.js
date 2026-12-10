/**
 * DataVertex candidate sourcing (https://docs.data-vertex.com/).
 *
 * Used behind "Upload Resume from ZepDB": sourced candidates are saved as
 * ResumeData, so everything after sourcing is the normal ZepDB flow.
 *
 * Credits (all billed only when something is returned):
 *  - search: a JD search page (up to 100 profiles) is 2 credits; each further
 *    page of the same search is a standard search, 1 credit;
 *  - contact lookup: personal email 3 credits, phone 6 credits;
 *  - detailed profile (needed to score a candidate): 1 credit.
 * Sourcing looks up contact details first and only pays for, and scores, the
 * full profile of candidates who have an email or a phone number.
 *
 * Every search and lookup is written to the credit log (VertexUsage) with what
 * it cost and the `ctx` its caller passes: { feature, runId, jobId, resumeId,
 * user, licensePartnerId, auto }. Outside production those calls are refused
 * unless the server is allowed to spend (see vertexUsage.service.js).
 */

import {
    vertexKey,
    spendAllowed,
    spendDisabledError,
    recordUsage,
    recordBalance,
} from "./vertexUsage.service.js";

const BASE_URL = "https://api.data-vertex.com/v1";

// Candidates handed back per search. Every one has an email or a phone
// number: profiles without either are skipped before they are scored.
export const VERTEX_SOURCE_LIMIT = Number(process.env.VERTEX_SOURCE_LIMIT) || 25;
// Largest batch of profiles checked for contact details at once. Later batches
// shrink to what's still needed, judged by how many checks have turned into
// candidates so far.
export const VERTEX_LOOKUP_BUDGET = Number(process.env.VERTEX_LOOKUP_BUDGET) || 30;
// Smallest batch, so a run near its target doesn't crawl one profile at a time.
export const VERTEX_LOOKUP_MIN_BATCH = 5;
// Most credits one sourcing run may spend. Contact details are paid for before
// a candidate is scored, so this cap is what keeps a run's cost predictable.
export const VERTEX_RUN_CREDIT_BUDGET = Number(process.env.VERTEX_RUN_CREDIT_BUDGET) || 300;
// Most search pages (100 profiles each) one run fetches across all filter tiers.
export const VERTEX_MAX_PAGES = Number(process.env.VERTEX_MAX_PAGES) || 10;
// Search page size: a page costs the same however many profiles it holds.
export const SEARCH_PAGE_SIZE = 100;
// Quality bar a sourced candidate must clear to be handed back: CV score
// above VERTEX_MIN_SCORE, and at least VERTEX_MIN_SKILL_MATCH of the required
// skills with real evidence (AI skill score 50+).
export const VERTEX_MIN_SCORE = Number(process.env.VERTEX_MIN_SCORE) || 70;
export const VERTEX_MIN_SKILL_MATCH = Number(process.env.VERTEX_MIN_SKILL_MATCH) || 0.7;
// Searches at most this many filter tiers (strictest first).
export const VERTEX_MAX_SEARCHES = 4;
// A JD search page costs 2 credits when it returns results; later pages of the
// same search are standard searches at 1 credit.
export const SEARCH_CREDITS = 2;
export const PAGE_CREDITS = 1;
// Detailed profile, needed to score a candidate.
export const LOOKUP_CREDITS = 1;
// Contact reveals, each charged only when found.
export const EMAIL_CREDITS = 3;
export const PHONE_CREDITS = 6;
// The most one candidate can cost: email, phone and profile all found.
export const CANDIDATE_MAX_CREDITS = EMAIL_CREDITS + PHONE_CREDITS + LOOKUP_CREDITS;

export const maxSourcingCredits = () => VERTEX_RUN_CREDIT_BUDGET;

// `partial`: a lookup answers 200 with success:false when the person has none
// of the requested data. That is a normal "not found" for lookups, so return
// the body and let the caller read data.contacts[0].success.
// `op` marks a paid endpoint: the call is refused where spending is off, and
// logged with `ctx`; `describe(data)` adds what came back (the log's `found`).
const call = async (path, { method = "GET", body, partial = false, op, ctx, describe, timeoutMs } = {}) => {
    const { key: apiKey } = vertexKey();
    if (!apiKey) throw new Error("Candidate sourcing is not configured.");
    if (op && !spendAllowed()) throw spendDisabledError();

    const started = Date.now();
    let res;
    let data = {};
    try {
        res = await fetch(`${BASE_URL}${path}`, {
            method,
            headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
            signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
        });
        data = await res.json().catch(() => ({}));
    } catch (e) {
        if (op) await recordUsage({ op, ctx, ok: false, status: 0, error: e.message, durationMs: Date.now() - started });
        throw e;
    }

    const notFound = partial && res.ok && data.success === false && Array.isArray(data.data?.contacts);
    const ok = notFound || (res.ok && data.success !== false);
    if (op) {
        let found;
        try {
            found = ok && describe ? describe(data) : undefined;
        } catch {
            found = undefined;
        }
        await recordUsage({
            op,
            ctx,
            ok,
            status: res.status,
            credits: data.credits?.used,
            balanceAfter: data.credits?.remaining,
            error: ok ? undefined : data.message || `HTTP ${res.status}`,
            durationMs: Date.now() - started,
            found,
        });
    }
    if (notFound) return data;
    if (!ok) {
        const err = new Error(data.message || `Sourcing request failed (${res.status})`);
        err.status = res.status;
        throw err;
    }
    return data;
};

/**
 * The account balance (GET /account, free): { remaining, purchased } credits.
 * Each reading is kept when it changes, so the dashboard can reconcile what
 * DataVertex charged against the credit log.
 */
export const getAccount = async ({ timeoutMs } = {}) => {
    const data = await call("/account", { timeoutMs });
    const remaining = Number.isFinite(data.credits_remaining) ? data.credits_remaining : null;
    const purchased = Number.isFinite(data.credits_purchased) ? data.credits_purchased : null;
    await recordBalance({ remaining, purchased });
    return { remaining, purchased, checkedAt: data.timestamp || new Date().toISOString() };
};

export const getCreditsRemaining = async () => (await getAccount()).remaining;

const pageOf = (data) => ({
    profiles: data.data?.profiles || [],
    creditsUsed: data.credits?.used || 0,
    total: Number(data.data?.pagination?.total) || 0,
});

/**
 * Criteria for the later pages of a search. DataVertex pages through a JD
 * search with standard searches (1 credit a page) on the criteria it parsed
 * from the JD (`jd_searched`). Page 1 also searched similar titles, so those
 * join the titles; our own filters fill in what the parse leaves out (such as
 * skill keywords), and excluded employers from both are kept.
 */
const continuationOf = (criteria, data) => {
    const parsed = { ...(data.jd_searched || {}) };
    const similar = [...(parsed.similar_titles || []), ...(data.similar_titles || [])];
    delete parsed.similar_titles;
    if (!data.jd_searched) return { criteria, includeSimilar: true };
    const next = { ...criteria, ...parsed };
    next.current_title = [...new Set([...(criteria.current_title || []), ...(parsed.current_title || []), ...similar]
        .map(text).filter(Boolean))];
    const excluded = [...new Set([...(criteria.current_employer || []), ...(parsed.current_employer || [])])];
    if (excluded.length) next.current_employer = excluded;
    return { criteria: next, includeSimilar: false };
};

// Profiles a search page returned, for the credit log.
const searchFound = (data) => ({ profiles: data.data?.profiles?.length || 0 });

/**
 * Search by job description (`jd_search`): DataVertex parses titles, location,
 * experience, major and industry out of the JD and merges them with `criteria`.
 * Falls back to plain structured criteria when no JD text is given. Returns the
 * first page plus what searchNextPage needs to fetch the following ones.
 */
export const searchProfiles = async (criteria, jdText, ctx) => {
    const body = { search_criteria: criteria, page_size: SEARCH_PAGE_SIZE, start: 1, include_similar_titles: true };
    if (jdText) body.jd_search = jdText;
    const data = await call("/search", { method: "POST", body, op: "search", ctx, describe: searchFound });
    return { ...pageOf(data), continuation: continuationOf(criteria, data) };
};

/** A later page of a search (`start` = 101, 201, ...): a standard search, 1 credit. */
export const searchNextPage = async ({ criteria, includeSimilar }, start, ctx) => {
    const body = { search_criteria: criteria, page_size: SEARCH_PAGE_SIZE, start };
    if (includeSimilar) body.include_similar_titles = true;
    return pageOf(await call("/search", { method: "POST", body, op: "search_page", ctx, describe: searchFound }));
};

/** How DataVertex identifies a search hit in a lookup. */
export const identifierFor = (hit) =>
    hit.linkedin_url ? { linkedin_url: hit.linkedin_url } : { candidate_id: String(hit.id) };

const firstContact = (data) => {
    const contact = data.data?.contacts?.[0];
    return contact?.success ? contact : null;
};

export const lookupProfile = async (hit, ctx) => {
    const data = await call("/lookup", {
        method: "POST",
        partial: true,
        body: { ...identifierFor(hit), reveal_detailed_person_enrichment: true },
        op: "profile_lookup",
        ctx,
        describe: (d) => ({ profile: Boolean(firstContact(d)?.profile) }),
    });
    const contact = data.data?.contacts?.[0];
    return {
        profile: contact?.success ? contact.profile : null,
        creditsUsed: data.credits?.used || 0,
    };
};

/**
 * Personal email and phone in one lookup (`reveal_personal_email` +
 * `reveal_phone`), returned at data.contacts[0].profile.personal_email and
 * .phone_number. Each is billed only when found: 3 credits for the email, 6
 * for the phone. `none` is true when DataVertex reported it has neither.
 */
export const lookupContacts = async (identifier, ctx) => {
    const data = await call("/lookup", {
        method: "POST",
        partial: true,
        body: { ...identifier, reveal_personal_email: true, reveal_phone: true },
        op: "contact_lookup",
        ctx,
        describe: (d) => {
            const { email, phone } = contactFromProfile(firstContact(d)?.profile);
            return { email: Boolean(email), phone: Boolean(phone) };
        },
    });
    const contact = data.data?.contacts?.[0];
    const creditsUsed = data.credits?.used || 0;
    const { email, phone } = contact?.success ? contactFromProfile(contact.profile) : { email: "", phone: null };
    // Billed means DataVertex found something; if we can't read it, its shape changed.
    if (creditsUsed && !email && !phone) {
        console.warn("Sourcing contact billed but not parsed; profile fields:", Object.keys(contact?.profile || {}).join(", "));
    }
    return { email, phone, creditsUsed, none: contact?.success === false };
};

/**
 * Mobile phone for a LinkedIn profile (`reveal_phone`). Returned at
 * data.contacts[0].profile.phone_number; 6 credits, billed only when one is found.
 */
export const lookupPhone = async (linkedinUrl, ctx) => {
    const data = await call("/lookup", {
        method: "POST",
        partial: true,
        body: { linkedin_url: linkedinUrl, reveal_phone: true },
        op: "phone_lookup",
        ctx,
        describe: (d) => ({ phone: Boolean(contactFromProfile(firstContact(d)?.profile).phone) }),
    });
    const contact = data.data?.contacts?.[0];
    return {
        phone: contact?.success ? contactFromProfile(contact.profile).phone : null,
        creditsUsed: data.credits?.used || 0,
    };
};

const text = (v) => (typeof v === "string" ? v.trim() : "");
const first = (...vals) => vals.map(text).find(Boolean) || "";

const yearOf = (value) => {
    const m = typeof value === "string" || typeof value === "number" ? String(value).match(/\b(19|20)\d{2}\b/) : null;
    return m ? Number(m[0]) : null;
};

// The lookup payload doesn't document the shape of experience entries, so read
// the common spellings of each field.
const mapExperience = (entries) =>
    (entries || []).map((e) => {
        const start = first(e.start_date, e.starts_at, e.start, e.from);
        const end = first(e.end_date, e.ends_at, e.end, e.to);
        return {
            title: first(e.title, e.job_title, e.position, e.role),
            company: first(e.company, e.company_name, e.employer, e.organization),
            duration: first(e.duration) || (start ? `${start} - ${end || "Present"}` : ""),
            points: [first(e.description, e.summary)].filter(Boolean),
        };
    });

const experienceYears = (entries) => {
    const starts = (entries || [])
        .map((e) => yearOf(e.start_date ?? e.starts_at ?? e.start ?? e.from))
        .filter(Boolean);
    return starts.length ? Math.max(0, new Date().getFullYear() - Math.min(...starts)) : 0;
};

// Country codes tried, longest first, when splitting an international number.
const DIAL_CODES = ["971", "966", "974", "965", "880", "353", "91", "44", "61", "65", "49", "33", "31", "81", "86", "1"];

/** "+91 98765 43210" -> { phone: "9876543210", countryCode: "91" }. */
export const splitPhone = (raw) => {
    const s = String(raw || "").trim();
    const digits = s.replace(/\D/g, "");
    if (digits.length < 7) return null;
    if (s.startsWith("+") || s.startsWith("00")) {
        const intl = s.startsWith("00") ? digits.slice(2) : digits;
        const cc = DIAL_CODES.find((c) => intl.startsWith(c) && intl.length - c.length >= 7);
        return cc ? { phone: intl.slice(cc.length), countryCode: cc } : { phone: intl, countryCode: "" };
    }
    // Indian numbers often come as 91XXXXXXXXXX without the plus.
    if (digits.length === 12 && digits.startsWith("91")) return { phone: digits.slice(2), countryCode: "91" };
    return { phone: digits, countryCode: "91" };
};

/**
 * Phone and email from a lookup profile. The response shape for contact
 * details isn't documented to us, so read the usual spellings.
 */
export const contactFromProfile = (profile) => {
    const p = profile || {};
    const pick = (v) => (typeof v === "string" ? v : v?.number || v?.phone || v?.value || v?.email || v?.address || "");
    const list = (...vals) => vals.flatMap((v) => (Array.isArray(v) ? v : v ? [v] : [])).map(pick).map(text).filter(Boolean);
    const phones = list(p.mobile_phone, p.mobile_number, p.phone_numbers, p.phones, p.phone, p.phone_number, p.personal_numbers, p.contact?.phone, p.contact?.phones);
    const emails = list(p.personal_email, p.personal_emails, p.emails, p.email, p.work_email, p.recommended_personal_email, p.contact?.email, p.contact?.emails)
        .filter((e) => /@/.test(e));
    const phone = phones.map(splitPhone).find(Boolean) || null;
    return { phone, email: emails[0] || "" };
};

const contactFields = (profile) => {
    const { phone, email } = contactFromProfile(profile);
    return {
        ...(phone ? { phone: phone.phone, countryCode: phone.countryCode || "91" } : {}),
        ...(email ? { emailId: email } : {}),
    };
};

/** A ResumeData document body for a looked-up profile. */
export const profileToResumeData = (profile, searchHit) => {
    const history = profile.experience?.length ? profile.experience : profile.job_history;
    const skills = (profile.skills || []).map((s) => (typeof s === "string" ? s : first(s?.name, s?.skill))).filter(Boolean);
    const experience = mapExperience(history);
    const education = (profile.education || []).map((e) => ({
        institution: first(e.school, e.school_name, e.institution),
        degree: first(e.degree, e.degree_name, e.field_of_study),
        points: [],
    }));

    return {
        name: first(profile.name, searchHit?.name),
        role: first(profile.current_title, searchHit?.current_title, profile.headline),
        experienceYears: experienceYears(history),
        experience,
        education,
        skills: { points: skills },
        searchableSkills: skills.map((s) => s.toLowerCase()),
        searchableText: [profile.headline, profile.summary, profile.candidate_location, ...skills].filter(Boolean).join(" "),
        achievements: { points: [] },
        projects: [],
        linkedinUrl: first(profile.linkedin_url, searchHit?.linkedin_url),
        summary: [profile.headline, profile.summary].map(text).filter(Boolean).join("\n"),
        source: "vertex",
        ...contactFields(profile),
    };
};

// Job locations are free text ("Remote - Hyderabad", "Pune / Hybrid"); the
// search only matches real places, so keep the place names and drop the work-mode words.
const WORK_MODE = /\b(remote|hybrid|on-?site|work from home|wfh|anywhere|pan india|flexible)\b/gi;

export const placesFromLocation = (location) =>
    text(location)
        .replace(WORK_MODE, " ")
        .split(/[-\u2013\u2014,/|()&+;]/)
        .map((p) => p.trim())
        .filter(Boolean);

// Job skills are sometimes saved as whole sentences from the JD rather than tags,
// which can never match a profile. Keep real tags and pull known tech terms out of the prose.
const TECH_TERMS = ["python", "java", "spring boot", "spring", "javascript", "typescript", "react", "angular", "vue", "node.js", "node", "express",
    "django", "flask", "fastapi", "golang", "go", "rust", "c++", "c#", ".net", "php", "laravel", "ruby", "rails", "kotlin", "swift", "scala",
    "html", "css", "sql", "mysql", "postgresql", "postgres", "mongodb", "redis", "elasticsearch", "kafka", "rabbitmq", "graphql", "rest",
    "restful apis", "microservices", "docker", "kubernetes", "aws", "azure", "gcp", "snowflake", "terraform", "jenkins", "ci/cd", "git",
    "github", "jira", "agile", "linux", "spark", "hadoop", "airflow", "tensorflow", "pytorch", "pandas", "next.js", "redux", "flutter"];

export const effectiveSkills = (job) => {
    const tags = [];
    const prose = [];
    for (const s of job.skills || []) {
        (text(s).length <= 40 && text(s).split(/\s+/).length <= 4 ? tags : prose).push(text(s));
    }
    if (tags.length >= 3) return tags;
    const src = norm([...prose, tags.join(" "), job.jobtitle, job.description].join(" "));
    const mined = TECH_TERMS.filter((t) => hasTerm(src, t) && !tags.some((x) => norm(x) === t));
    // Drop "spring" when "spring boot" is present, etc.
    const deduped = mined.filter((t) => !mined.some((o) => o !== t && o.includes(t) && o.split(" ").length > t.split(" ").length));
    return [...tags, ...deduped].slice(0, 12);
};

const JD_MAX = 8000; // API limit is 8,500 characters

/** Compact JD text for `jd_search`: the facts the parser can use, then the full description. */
export const jdTextForJob = (job) => {
    const must = effectiveSkills(job).filter((s) => !(job.intake?.niceToHaveSkills || []).includes(s));
    const exp = job.experience
        ? `${job.experience}${job.intake?.experienceMax ? `-${job.intake.experienceMax}` : "+"} years of experience`
        : "";
    const parts = [
        `Job title: ${job.jobtitle}`,
        job.location && `Location: ${placesFromLocation(job.location).join(", ")}`,
        exp && `Experience: ${exp}`,
        must.length && `Required skills: ${must.join(", ")}`,
        job.intake?.niceToHaveSkills?.length && `Nice to have: ${job.intake.niceToHaveSkills.join(", ")}`,
        job.keyResponsibilities?.length && `Responsibilities: ${job.keyResponsibilities.join("; ")}`,
        job.description,
    ].filter(Boolean);
    return parts.join("\n").slice(0, JD_MAX);
};

const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9+#.\s]/g, " ").replace(/\s+/g, " ").trim();
const STOP = new Set(["senior", "junior", "lead", "sr", "jr", "and", "the", "of", "for", "developer", "engineer"]);

// Common spellings profiles use for the same skill.
const ALIASES = {
    "restful apis": ["rest api", "rest apis", "restful"], "rest apis": ["restful", "rest api"], "rest": ["restful"],
    "node.js": ["node", "nodejs"], "node": ["node.js", "nodejs"], "javascript": ["js"], "typescript": ["ts"],
    "postgresql": ["postgres"], "aws": ["amazon web services"], "gcp": ["google cloud"], "kubernetes": ["k8s"],
    "golang": ["go"], "ci cd": ["continuous integration"], "github": ["git"], "react": ["react.js", "reactjs"],
    // Sales / GTM: LinkedIn profiles phrase these as titles and generic skills.
    "full cycle sales": ["full cycle", "account executive", "closing", "quota"],
    "outbound prospecting": ["prospecting", "outbound", "cold calling", "sales development", "business development", "sdr", "bdr"],
    "new business closing": ["new business", "closing", "new logo", "hunter", "business development"],
    "pipeline generation": ["pipeline", "lead generation", "demand generation", "prospecting"],
    "crm management": ["crm", "salesforce", "hubspot", "customer relationship management"],
    "relationship building": ["relationship management", "account management", "client relations", "customer relationship"],
    "account management": ["account manager", "key accounts", "customer success"],
};

const WEAK_WORDS = new Set(["and", "of", "the", "for", "with", "in", "to", "management", "skills", "experience"]);

// Multi-word skills ("New Business Closing") rarely appear verbatim; credit
// them in proportion to how many of their meaningful words the profile has.
const partialHit = (haystack, term) => {
    const words = norm(term).split(" ").filter((w) => w.length > 2 && !WEAK_WORDS.has(w));
    if (words.length < 2) return 0;
    const ratio = words.filter((w) => hasOne(haystack, w)).length / words.length;
    return ratio >= 0.5 ? ratio * 0.6 : 0;
};

const hasOne = (haystack, t) =>
    !!t && ((` ${haystack} `).includes(` ${t} `) || (t.length > 3 && haystack.includes(t)));

const hasTerm = (haystack, term) => {
    const t = norm(term);
    return hasOne(haystack, t) || (ALIASES[t] || []).some((a) => hasOne(haystack, norm(a)));
};

/**
 * Local relevance (0-100) of a sourced candidate against the job. DataVertex
 * returns no match score, so this is what filters and ranks the results:
 * must-have skills 55, title fit 25, experience fit 20 (nice-to-haves add a bonus).
 * `c` is { title, skills[], text, years } (normalised from a profile or ResumeData).
 */
export const relevanceScore = (c, job) => {
    const nice = (job.intake?.niceToHaveSkills || []).map(norm);
    const must = mustSkills(job);
    const hay = norm([c.title, ...(c.skills || []), c.text].join(" "));
    const skillSet = new Set((c.skills || []).map(norm));

    const hit = (s) => (skillSet.has(s) || hasTerm(hay, s) ? 1 : partialHit(hay, s));
    const sum = (list) => list.reduce((n, s) => n + hit(s), 0);
    const mustRatio = must.length ? sum(must) / must.length : 0.6;
    const niceRatio = nice.length ? sum(nice) / nice.length : 0;

    const titleRatio = titleFit(c.title, job, must);

    const min = Number(job.experience) || 0;
    const max = Number(job.intake?.experienceMax) || min + 6;
    const y = Number(c.years) || 0;
    let expRatio = 1;
    if (c.years == null) expRatio = 0.5; // unknown (search hits carry no history)
    else if (min && y < min) expRatio = Math.max(0, 1 - (min - y) / Math.max(min, 1));
    else if (y > max) expRatio = Math.max(0.3, 1 - (y - max) / 10);

    return Math.round(Math.min(100, mustRatio * 55 + titleRatio * 25 + expRatio * 20 + niceRatio * 5));
};

/** How well a candidate's title fits the job title (0-1). */
const titleFit = (title, job, must) => {
    const jobWords = norm(job.jobtitle).split(" ").filter((w) => w && !STOP.has(w));
    const candTitle = norm(title);
    let ratio = jobWords.length
        ? jobWords.filter((w) => candTitle.includes(w)).length / jobWords.length
        : 0.5;
    // A title naming a required skill ("Node.js Developer" for a backend role) is a fit too.
    if (must.some((sk) => hasTerm(candTitle, sk))) ratio = Math.max(ratio, 0.8);
    return ratio;
};

const mustSkills = (job) => {
    const nice = (job.intake?.niceToHaveSkills || []).map(norm);
    return effectiveSkills(job).map(norm).filter((s) => s && !nice.includes(s));
};

/**
 * How worth a paid lookup a raw search hit is:
 *  - "excluded": works at an excluded employer, never looked up;
 *  - "weak": title shares less than half the job title and names no required
 *    skill. Looked up only once no other search can bring stronger hits, since
 *    a fresh search page (2 credits) is cheaper than lookups (1 credit each)
 *    of profiles that rarely qualify;
 *  - "strong": everything else.
 */
export const hitTier = (hit, job) => {
    if (companyMatches(hit.current_employer, job.intake?.conditional?.excludedCompanies)) return "excluded";
    return titleFit(hit.current_title || "", job, mustSkills(job)) >= 0.5 ? "strong" : "weak";
};

const companyMatches = (employer, list) => {
    const e = norm(employer);
    return !!e && (list || []).some((c) => {
        const n = norm(c);
        return n && n.split(" ").length <= 4 && (e === n || e.includes(n) || n.includes(e));
    });
};

/**
 * Relevance of a raw search hit (title, employer, location only), used to decide
 * which profiles are worth a paid lookup. Excluded employers sink, target
 * employers and in-area candidates rise.
 */
export const hitScore = (hit, job) => {
    let score = relevanceScore({ title: hit.current_title || "", skills: [], text: "", years: null }, job);
    const cond = job.intake?.conditional || {};
    if (companyMatches(hit.current_employer, cond.excludedCompanies)) score -= 60;
    if (companyMatches(hit.current_employer, cond.targetCompanies)) score += 15;
    const places = placesFromLocation(job.location).map(norm).filter((p) => p.length > 2);
    if (places.length && places.some((p) => norm(hit.location).includes(p))) score += 10;
    return score;
};

/** Adapt a ResumeData document or a looked-up profile body for relevanceScore. */
export const scorable = (body) => ({
    title: body.role || "",
    skills: body.skills?.points || [],
    text: [body.summary, body.searchableText, ...(body.experience || []).flatMap((e) => [e.title, ...(e.points || [])])].join(" "),
    years: body.experienceYears,
});

const KM_PER_MILE = 1.609;

/**
 * Search filters derived from a job, strictest first. An empty search costs
 * nothing, so the controller walks down the list until one returns profiles:
 * title + location + experience + exclusions + key skills, then without the
 * skill keywords, then without location.
 */
export const searchTiersForJob = (job) => {
    const base = { current_title: [job.jobtitle] };

    const min = Number(job.experience) || 0;
    const max = Number(job.intake?.experienceMax) || 0;
    if (min || max) base.years_experience = [`${min}-${max || min + 10}`];

    const excluded = (job.intake?.conditional?.excludedCompanies || [])
        .map(text).filter((c) => c && c.split(/\s+/).length <= 4);
    if (excluded.length) base.current_employer = excluded.map((c) => `-${c}`);

    const radiusKm = Number(job.intake?.workModel?.radiusKm);
    const radius = radiusKm ? `::~${Math.max(10, Math.round(radiusKm / KM_PER_MILE))}mi` : "";
    // Country codes and lone work-mode leftovers ("US") aren't places to search around.
    const places = placesFromLocation(job.location).filter((p) => p.length > 3);
    const withLocation = places.length ? { ...base, location: places.map((p) => `${p}${radius}`) } : base;

    const nice = job.intake?.niceToHaveSkills || [];
    const keywords = effectiveSkills(job).filter((s) => !nice.includes(s) && s.split(/\s+/).length <= 3).slice(0, 3);

    const tiers = [];
    if (keywords.length) tiers.push({ ...withLocation, keywords });
    tiers.push(withLocation);
    if (withLocation !== base) tiers.push(base);
    tiers.push({ current_title: [job.jobtitle] });
    return tiers;
};

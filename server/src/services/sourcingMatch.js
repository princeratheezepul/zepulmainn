/**
 * Job-matching helpers shared by every sourcing provider (DataVertex,
 * Coresignal): reading a job's location and skills, and the local relevance
 * score that ranks search hits and sourced profiles against the job.
 * Nothing here calls a provider or spends credits.
 */

export const text = (v) => (typeof v === "string" ? v.trim() : "");

/* ---- Run settings shared by every provider ---------------------------------
 * The env names predate Coresignal; they apply whichever provider sources. */

// Candidates handed back per search. Every one has an email or a phone
// number: profiles without either are skipped before they are scored.
export const SOURCE_LIMIT = Number(process.env.VERTEX_SOURCE_LIMIT) || 25;
// Largest batch of profiles checked for contact details at once. Later batches
// shrink to what's still needed, judged by how many checks have turned into
// candidates so far.
export const LOOKUP_BATCH = Number(process.env.VERTEX_LOOKUP_BUDGET) || 30;
// Smallest batch, so a run near its target doesn't crawl one profile at a time.
export const LOOKUP_MIN_BATCH = 5;
// Quality bar a sourced candidate must clear to be handed back: CV score
// above MIN_SCORE, and at least MIN_SKILL_MATCH of the required skills with
// real evidence (AI skill score 50+).
export const MIN_SCORE = Number(process.env.VERTEX_MIN_SCORE) || 70;
export const MIN_SKILL_MATCH = Number(process.env.VERTEX_MIN_SKILL_MATCH) || 0.7;
// Searches at most this many filter tiers (strictest first).
export const MAX_SEARCHES = 4;

/* ---- Job matching ------------------------------------------------------------ */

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

export { norm, STOP, ALIASES, hasTerm, titleFit, mustSkills, companyMatches };

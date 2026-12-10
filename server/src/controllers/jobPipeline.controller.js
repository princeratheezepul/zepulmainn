import mongoose from "mongoose";
import XLSX from "xlsx";
import Resume from "../models/resume.model.js";
import ResumeData from "../models/resumeData.model.js";
import { Job } from "../models/job.model.js";
import { canAccessResume } from "../utils/resourceAccess.js";
import { requestRoleConfirmation } from "./resume.controller.js";
import { lookupPhone } from "../services/vertex.service.js";
import { actorOf, vertexKey, SPEND_DISABLED } from "../services/vertexUsage.service.js";
import { SOURCED_PROFILE_SOURCES } from "../services/sourcingProviders.js";
import { buildMailer } from "../services/email.service.js";

/**
 * The manager's hands-on steps on a job page: choosing who Zeus reaches out to,
 * revealing a shortlisted candidate's phone number, emailing the prep brief, and
 * downloading the contact details found while sourcing.
 */

const AT_CLIENT = ["shortlisted", "offered", "hired"];
const MAX_OUTREACH = 100;

const ownsJob = (req, job) =>
  req.role === "admin" || req.role === "accountmanager" || String(job?.managerId || "") === String(req.id);

const canActOn = (req, resume, job) => ownsJob(req, job) || canAccessResume(req, resume);

const escapeHtml = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// @desc   Invite the chosen candidates to confirm interest in the role
// @route  POST /api/manager/resumes/job/:jobId/outreach  { resumeIds: [] }
export const outreachCandidates = async (req, res) => {
  try {
    const { jobId } = req.params;
    const ids = [...new Set((Array.isArray(req.body?.resumeIds) ? req.body.resumeIds : []).map(String))]
      .filter((id) => mongoose.isValidObjectId(id));
    if (!mongoose.isValidObjectId(jobId)) return res.status(400).json({ message: "Invalid job id." });
    if (!ids.length) return res.status(400).json({ message: "Choose at least one candidate." });
    if (ids.length > MAX_OUTREACH) return res.status(400).json({ message: `Reach out to at most ${MAX_OUTREACH} candidates at a time.` });

    const job = await Job.findById(jobId).lean();
    if (!job) return res.status(404).json({ message: "Job not found." });

    const resumes = await Resume.find({ _id: { $in: ids }, jobId: job._id });
    const results = [];
    for (const resume of resumes) {
      if (!canActOn(req, resume, job)) { results.push({ resumeId: resume._id, sent: false, reason: "No access" }); continue; }
      if (resume.status === "rejected") { results.push({ resumeId: resume._id, sent: false, reason: "Rejected" }); continue; }
      const status = resume.roleConfirmation?.status;
      if (status === "accepted" || status === "declined") {
        results.push({ resumeId: resume._id, sent: false, reason: "Already answered" });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const r = await requestRoleConfirmation(resume, job);
      results.push({ resumeId: resume._id, ...r });
    }
    const missing = ids.filter((id) => !resumes.some((r) => String(r._id) === id));
    missing.forEach((id) => results.push({ resumeId: id, sent: false, reason: "Not on this job" }));

    return res.status(200).json({ sent: results.filter((r) => r.sent).length, results });
  } catch (err) {
    console.error("outreachCandidates error:", err);
    return res.status(500).json({ message: "Could not send the invites." });
  }
};

// @desc   Phone number of a shortlisted candidate. Uses the number on file, or
//         looks the profile up on DataVertex for ZepDB candidates who have none
//         (whichever provider sourced them: Coresignal has no phone numbers).
// @route  POST /api/manager/resumes/:resumeId/reveal-phone
export const revealPhone = async (req, res) => {
  try {
    const { resumeId } = req.params;
    if (!mongoose.isValidObjectId(resumeId)) return res.status(400).json({ message: "Invalid candidate id." });

    const resume = await Resume.findById(resumeId);
    if (!resume) return res.status(404).json({ message: "Candidate not found." });
    const job = await Job.findById(resume.jobId).select("managerId").lean();
    if (!canActOn(req, resume, job)) return res.status(403).json({ message: "You can't view this candidate." });
    if (!AT_CLIENT.includes(resume.status)) {
      return res.status(409).json({ message: "Phone numbers unlock once the candidate is shortlisted." });
    }

    const reply = (phone, countryCode, source) =>
      res.status(200).json({ phone: phone || null, countryCode: countryCode || null, source });

    if (resume.phone) return reply(resume.phone, resume.countryCode, "on-file");

    const profile = resume.resumeDataId ? await ResumeData.findById(resume.resumeDataId) : null;
    if (profile?.phone) {
      await Resume.updateOne({ _id: resume._id }, { $set: { phone: profile.phone, countryCode: profile.countryCode || "91" } });
      return reply(profile.phone, profile.countryCode || "91", "zepdb");
    }

    // No DataVertex key on this server: there is nowhere to look a phone up.
    if (!profile?.linkedinUrl || !vertexKey().key) return reply(null, null, "none");

    // Phone reveal: 6 credits, charged only when a number is found. Logged to
    // the DataVertex credit log against this candidate, job and manager.
    let found = null;
    try {
      ({ phone: found } = await lookupPhone(profile.linkedinUrl, {
        feature: "reveal_phone",
        jobId: resume.jobId,
        resumeId: resume._id,
        user: actorOf(req),
        licensePartnerId: profile.licensePartnerId,
      }));
    } catch (e) {
      if (e.code === SPEND_DISABLED) return res.status(503).json({ message: e.message });
      console.error(`[revealPhone] Vertex lookup failed for resume ${resume._id}:`, e.message);
      return res.status(502).json({ message: "Couldn't reach the sourcing provider to fetch the phone number." });
    }

    if (!found) return reply(null, null, "none");
    profile.phone = found.phone;
    profile.countryCode = found.countryCode || "91";
    await profile.save().catch((e) => console.error("[revealPhone] profile not saved:", e.message));
    await Resume.updateOne({ _id: resume._id }, { $set: { phone: found.phone, countryCode: found.countryCode || "91" } });
    return reply(found.phone, found.countryCode || "91", "vertex");
  } catch (err) {
    console.error("revealPhone error:", err);
    return res.status(500).json({ message: "Could not fetch the phone number." });
  }
};

// @desc   Email the Candidate Success Blueprint (prep brief) to a shortlisted
//         candidate. The page sends the rendered document as HTML.
// @route  POST /api/manager/resumes/:resumeId/blueprint/email  { html }
export const emailBlueprint = async (req, res) => {
  try {
    const { resumeId } = req.params;
    const html = typeof req.body?.html === "string" ? req.body.html : "";
    if (!mongoose.isValidObjectId(resumeId)) return res.status(400).json({ message: "Invalid candidate id." });
    if (!html || html.length > 1_500_000) return res.status(400).json({ message: "The prep brief is missing or too large." });

    const resume = await Resume.findById(resumeId);
    if (!resume) return res.status(404).json({ message: "Candidate not found." });
    const job = await Job.findById(resume.jobId).select("managerId jobtitle company").lean();
    if (!canActOn(req, resume, job)) return res.status(403).json({ message: "You can't email this candidate." });
    if (!AT_CLIENT.includes(resume.status)) return res.status(409).json({ message: "Only shortlisted candidates get the prep brief." });
    if (!resume.blueprintDocument?.content) return res.status(409).json({ message: "Prepare the blueprint first." });

    let to = resume.email;
    if (!to && resume.resumeDataId) to = (await ResumeData.findById(resume.resumeDataId).select("emailId").lean())?.emailId;
    if (!to) return res.status(409).json({ message: "No email address on file for this candidate." });

    const name = resume.name || "there";
    const role = job?.jobtitle || "the role";
    const company = job?.company ? ` at ${job.company}` : "";
    const safeFile = `ZepPrep-Blueprint-${String(resume.name || "candidate").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "candidate"}.html`;

    await buildMailer().sendMail({
      from: process.env.EMAIL_USER,
      to,
      subject: `Your prep brief for ${role}${company}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; line-height: 1.7; color: #1f2937;">
          <h2 style="color: #2563eb;">Congratulations, ${escapeHtml(name)}!</h2>
          <p>You've been shortlisted for <strong>${escapeHtml(role)}</strong>${escapeHtml(company)}.</p>
          <p>Attached is your personal <strong>ZepPrep Candidate Success Blueprint</strong>: what to expect in the client interviews, what to refresh, and how to present your strengths. Open it in any browser; you can print it or save it as a PDF from there.</p>
          <p>Good luck!</p>
          <p style="margin-top: 24px;">Best regards,<br/>The Recruitment Team</p>
        </div>`,
      attachments: [{ filename: safeFile, content: html, contentType: "text/html; charset=utf-8" }],
    });

    const emailedAt = new Date();
    await Resume.updateOne({ _id: resume._id }, { $set: { "blueprintDocument.emailedAt": emailedAt, "blueprintDocument.emailedTo": to } });
    return res.status(200).json({ emailedAt, to });
  } catch (err) {
    console.error("emailBlueprint error:", err);
    return res.status(500).json({ message: "Could not email the prep brief." });
  }
};

// Managers who may download a job's sourced contact details, for now. The
// client keeps a copy of this list to show the button (managerConsole.js);
// this is the check that counts.
const CONTACT_EXPORT_EMAILS = ["reenasumera@zepul.com", "manager@gmail.com"];

const canExportContacts = (user) =>
  CONTACT_EXPORT_EMAILS.includes(String(user?.email || "").trim().toLowerCase());

// Every value becomes a string: SheetJS reads an array or object as a formula
// or a raw cell, and lean() documents aren't cast to the schema's types.
const text = (v) => (v == null ? "" : String(v).trim());

// Phones are stored as digits with the dialling code apart: "+91 9876543210".
const formatPhone = (phone, countryCode) => {
  const digits = text(phone).replace(/\D/g, "");
  if (!digits) return "";
  const cc = text(countryCode || "91").replace(/\D/g, "");
  return cc ? `+${cc} ${digits}` : digits;
};

// Link target for a profile URL saved with or without its scheme. Anything
// that doesn't parse as a web address gets no link.
const webLink = (url) => {
  const s = text(url);
  if (!s) return null;
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).href;
  } catch {
    return null;
  }
};

const CONTACT_COLUMNS = [
  { header: "Name", key: "name", width: 28 },
  { header: "Current role", key: "role", width: 36 },
  { header: "Email", key: "email", width: 34 },
  { header: "Phone", key: "phone", width: 18 },
  { header: "LinkedIn URL", key: "linkedin", width: 48 },
  { header: "Added on", key: "addedOn", width: 14 },
];

/** One "Contacts" sheet with filters on the header row and clickable LinkedIn URLs. */
const contactsWorkbook = (rows) => {
  const sheet = XLSX.utils.aoa_to_sheet(
    [CONTACT_COLUMNS.map((c) => c.header), ...rows.map((r) => CONTACT_COLUMNS.map((c) => r[c.key] || null))],
    { dateNF: "dd mmm yyyy" }
  );
  const linkColumn = CONTACT_COLUMNS.findIndex((c) => c.key === "linkedin");
  rows.forEach((r, i) => {
    const target = webLink(r.linkedin);
    if (target) sheet[XLSX.utils.encode_cell({ r: i + 1, c: linkColumn })].l = { Target: target };
  });
  sheet["!cols"] = CONTACT_COLUMNS.map((c) => ({ wch: c.width }));
  sheet["!autofilter"] = { ref: sheet["!ref"] };
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Contacts");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx", bookSST: true });
};

// @desc   The email, phone and LinkedIn URL of every candidate sourced for the
//         job, as an Excel sheet. Only for CONTACT_EXPORT_EMAILS for now.
// @route  GET /api/manager/resumes/job/:jobId/contacts
export const exportSourcedContacts = async (req, res) => {
  try {
    if (!canExportContacts(req.user)) {
      return res.status(403).json({ message: "Downloading contact details isn't available on your account." });
    }
    const { jobId } = req.params;
    if (!mongoose.isValidObjectId(jobId)) return res.status(400).json({ message: "Invalid job id." });
    const job = await Job.findById(jobId).select("managerId").lean();
    if (!job) return res.status(404).json({ message: "Job not found." });

    // The candidates the job's candidate list shows this manager: every one on
    // their own job, only the ones they put forward on anyone else's.
    const query = { jobId: job._id, resumeDataId: { $ne: null } };
    if (!ownsJob(req, job)) query.$or = [{ "submittedBy.userId": req.id }, { managerId: req.id }];

    const resumes = await Resume.find(query)
      .select("name title email phone countryCode resumeDataId createdAt")
      .sort({ createdAt: -1 })
      .lean();
    // Profiles that came from sourcing (DataVertex or Coresignal), not from the uploaded-resume pool.
    const profiles = await ResumeData.find({ _id: { $in: resumes.map((r) => r.resumeDataId) }, source: { $in: SOURCED_PROFILE_SOURCES } })
      .select("name role emailId phone countryCode linkedinUrl")
      .lean();
    const profileById = new Map(profiles.map((p) => [String(p._id), p]));

    const rows = [];
    const seen = new Set();
    for (const r of resumes) {
      const id = String(r.resumeDataId);
      const p = profileById.get(id);
      if (!p || seen.has(id)) continue;
      seen.add(id);
      // The job's own record first (it holds a number the candidate confirmed),
      // then what sourcing found, as revealPhone does.
      rows.push({
        name: text(r.name) || text(p.name),
        role: text(p.role) || text(r.title),
        email: text(r.email) || text(p.emailId),
        phone: formatPhone(r.phone, r.countryCode) || formatPhone(p.phone, p.countryCode),
        linkedin: text(p.linkedinUrl),
        addedOn: r.createdAt,
      });
    }
    if (!rows.length) return res.status(404).json({ message: "No sourced candidates on this job yet." });

    console.info(`[contacts export] manager=${req.id} job=${job._id} rows=${rows.length}`);
    res.set("Cache-Control", "no-store");
    res.attachment("contact-details.xlsx");
    return res.send(contactsWorkbook(rows));
  } catch (err) {
    console.error("exportSourcedContacts error:", err);
    return res.status(500).json({ message: "Could not prepare the contact details." });
  }
};

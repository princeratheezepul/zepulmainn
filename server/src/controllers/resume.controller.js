import Resume from "../models/resume.model.js";
import ResumeData from "../models/resumeData.model.js";
import { Admin } from "../models/admin.model.js";
import mongoose from "mongoose";
import { generateTextWithRetry } from "./bulkUpload.controller.js";
import { Job } from "../models/job.model.js";
import Recruiter from "../models/recruiter.model.js";
import { User } from "../models/user.model.js";
import nodemailer from "nodemailer";
import { determineResumeTag } from "../utils/tagHelper.js";
import { analyzeResume, calculateATSScore } from "./bulkUpload.controller.js";
import { generateAssessmentForResume, sendAssessmentEmail } from "./assessment.controller.js";
import { sendWhatsAppMessage } from "../utils/whatsapp.js";
import { canAccessResume } from "../utils/resourceAccess.js";
import { STAGE_QUERIES } from "../utils/candidateStage.js";
import { screenCvStrength, cutoffRejectionFields } from "../utils/cvStrength.js";
import { latestInvitesByResume } from "../utils/interviewInvite.js";
import { sendShortlistEmail, sendRejectionEmail } from "../services/email.service.js";
import CandidateConfirmation from "../models/candidateConfirmation.model.js";
import { Company } from "../models/company.model.js";
import { PLACEHOLDER_COMPANY_NAME } from "../utils/managerCompany.js";
import crypto from "crypto";

// Fire-and-forget: generate the coding assessment for a newly-saved resume, then notify the candidate.
// WhatsApp is only sent if the email was successfully sent — the WhatsApp text references the email.
// Runs once the candidate has confirmed the role (see confirm.controller.js).
export const notifyCandidateOfCodingTest = async (resumeId) => {
  try {
    const { resume, job, assessmentLink } = await generateAssessmentForResume(resumeId);

    if (!resume.email) {
      console.log(`[codingTestNotify] Skipping — no email on resume ${resumeId}`);
      return;
    }

    try {
      await sendAssessmentEmail(resume.email, resume.name, assessmentLink, job.jobtitle);
    } catch (emailErr) {
      console.error(`[codingTestNotify] Email failed for resume ${resumeId}:`, emailErr.message);
      return; // WhatsApp text claims the email was sent — don't lie if it wasn't
    }

    if (resume.phone) {
      const message = `You have been selected for the coding round on the job: ${job.jobtitle}, the coding test mail has been sent to your email id: ${resume.email} please check it and submit the test asap`;
      await sendWhatsAppMessage(resume.phone, message, resume.countryCode || '91');
    }
  } catch (err) {
    console.error(`[codingTestNotify] Failed for resume ${resumeId}:`, err.message);
  }
};

// The hiring customer's name for candidate-facing messages: the job's company
// text, or the linked Company record when that is blank or the old placeholder.
const customerNameForJob = async (job) => {
  const name = String(job?.company || "").trim();
  if (name && name !== PLACEHOLDER_COMPANY_NAME) return name;
  if (job?.companyId && mongoose.isValidObjectId(job.companyId)) {
    const company = await Company.findById(job.companyId).select("name").lean();
    const linked = String(company?.name || "").trim();
    if (linked && linked !== PLACEHOLDER_COMPANY_NAME) return linked;
  }
  return "";
};

// Ask the candidate to confirm they want to proceed with the role. Sent when the
// manager picks them in the job's Outreach step. The coding test (if the job
// requires one) only goes out after they confirm on /confirm/:token.
// Resolves to { sent, reason } and never throws.
export const requestRoleConfirmation = async (resume, job) => {
  try {
    // ZepDB candidates keep their contact details on the ResumeData profile.
    let { email, phone, countryCode } = resume;
    if ((!email || !phone) && resume.resumeDataId) {
      const profile = await ResumeData.findById(resume.resumeDataId).select("emailId phone countryCode").lean();
      email = email || profile?.emailId || "";
      phone = phone || profile?.phone || "";
      countryCode = countryCode || profile?.countryCode;
    }
    if (!email && !phone) {
      return { sent: false, reason: "No email or phone number on file" };
    }

    const token = crypto.randomBytes(32).toString("hex");
    await CandidateConfirmation.create({
      token,
      candidateId: resume.resumeDataId || undefined,
      jobId: job._id,
      resumeId: resume._id,
      nextStep: "codingTest",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await Resume.findByIdAndUpdate(resume._id, {
      roleConfirmation: { status: "pending", sentAt: new Date() },
    });

    const confirmLink = `${process.env.FRONTEND_URL}/confirm/${token}`;
    let delivered = false;

    if (email) {
      await sendShortlistEmail({
        to: email,
        candidateName: resume.name,
        jobTitle: job.jobtitle,
        company: await customerNameForJob(job),
        confirmLink,
      })
        .then(() => { delivered = true; })
        .catch((err) => console.error(`[roleConfirmation] Email failed for resume ${resume._id}:`, err.message));
    }

    if (phone) {
      const message = `Hi ${resume.name || "there"}, you have been selected for the role of *${job.jobtitle}*${job.company ? ` at *${job.company}*` : ""}. Please click the link below to confirm if you want to proceed:\n${confirmLink}\n\n(This link expires in 24 hours)`;
      // Never throws; resolves to false when the message didn't go.
      if (await sendWhatsAppMessage(phone, message, countryCode || "91")) delivered = true;
    }

    return delivered ? { sent: true } : { sent: false, reason: "Email and WhatsApp both failed" };
  } catch (err) {
    console.error(`[roleConfirmation] Failed for resume ${resume._id}:`, err.message);
    return { sent: false, reason: "Could not send the invite" };
  }
};

// Tell a candidate the manager marked "Not a fit" that they weren't selected.
// Sent at most once per resume (rejectionEmailSentAt). Resolves to
// { sent: true, to, sentAt } or { sent: false, reason } and never throws, so a
// failed email never undoes the status change.
export const emailRejection = async (resume) => {
  try {
    if (resume.rejectionEmailSentAt) {
      return { sent: false, reason: "A rejection email was already sent to this candidate." };
    }
    // ZepDB candidates keep their contact details on the ResumeData profile.
    let email = resume.email;
    if (!email && resume.resumeDataId) {
      const profileId = resume.resumeDataId._id || resume.resumeDataId;
      email = (await ResumeData.findById(profileId).select("emailId").lean())?.emailId || "";
    }
    if (!email) return { sent: false, reason: "This candidate has no email address on file." };

    const job = await Job.findById(resume.jobId?._id || resume.jobId).select("jobtitle company companyId").lean();
    await sendRejectionEmail({
      to: email,
      candidateName: resume.name,
      jobTitle: job?.jobtitle,
      company: await customerNameForJob(job),
    });

    const sentAt = new Date();
    await Resume.updateOne({ _id: resume._id }, { rejectionEmailSentAt: sentAt });
    return { sent: true, to: email, sentAt };
  } catch (err) {
    console.error(`[rejectionEmail] Failed for resume ${resume?._id}:`, err.message);
    return { sent: false, reason: "The rejection email could not be sent." };
  }
};

// @desc Process resume text through AI and return structured data
export const parseResumeWithAI = async (req, res) => {
  try {
    const { text, job } = req.body;
    if (!text || !job) {
      return res.status(400).json({ message: "Text and job details are required" });
    }

    const [analysis, atsResult] = await Promise.all([
      analyzeResume(text, job),
      calculateATSScore(text, job)
    ]);

    res.status(200).json({
      analysis,
      atsResult
    });
  } catch (err) {
    console.error("Error processing resume with AI:", err);
    res.status(500).json({ message: "Failed to parse resume with AI", error: err.message });
  }
};

// @desc Save parsed resume to DB with jobId
export const saveResumeWithJob = async (req, res) => {
  try {
    console.log("Received request to save resume with jobId:", req.params.jobId);
    console.log("Resume data:", req.body);
    console.log("User ID:", req.id);
    console.log("User role:", req.role);

    const resumeData = req.body;
    const { jobId } = req.params;
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!jobId) {
      return res.status(400).json({ message: "JobId is required" });
    }

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    // Validate if jobId is a valid ObjectId
    if (!mongoose.Types.ObjectId.isValid(jobId)) {
      return res.status(400).json({ message: "Invalid jobId format" });
    }

    // Validate if userId is a valid ObjectId
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid userId format" });
    }

    // Fetch job details to determine tag
    const job = await Job.findById(jobId);
    if (!job) {
      return res.status(404).json({ message: "Job not found" });
    }

    // Determine tag based on job title and description
    const tag = determineResumeTag(job.jobtitle, job.description);

    // Create resume object based on user role
    const resumeObject = {
      jobId,
      tag,
      resumeDataId: resumeData.resumeDataId || null,
      ...resumeData,
    };

    // Add the appropriate ID field based on user role
    if (userRole === 'manager') {
      resumeObject.managerId = userId;

      // A manager uploading against someone else's job got there by picking it
      // up from the marketplace, which makes them a Recruitment Partner on this
      // submission rather than the job's owner.
      const uploader = await User.findById(userId).select('fullname username').catch(() => null);
      const isPartner = job.managerId && String(job.managerId) !== String(userId);
      resumeObject.submittedBy = {
        userId,
        name: uploader?.fullname || uploader?.username || '',
        role: isPartner ? 'partner' : 'manager',
      };
    } else {
      // For recruiters, add recruiterId and also fetch their managerId
      resumeObject.recruiterId = userId;

      // Fetch recruiter details to get their managerId
      try {
        const recruiter = await Recruiter.findById(userId);
        resumeObject.submittedBy = {
          userId,
          name: recruiter?.fullname || '',
          role: 'recruiter',
        };
        if (recruiter && recruiter.managerId) {
          resumeObject.managerId = recruiter.managerId;
          console.log("Added managerId from recruiter:", recruiter.managerId);
        } else {
          console.log("No managerId found for recruiter:", userId);
        }
      } catch (error) {
        console.error("Error fetching recruiter details:", error);
        // Continue without managerId if there's an error
      }
    }

    // Screen against the job's CV strength cutoff. Below it, the candidate is
    // rejected here and the downstream pipeline never starts.
    const screening = screenCvStrength(job, resumeObject);
    if (screening.belowCutoff) {
      Object.assign(resumeObject, cutoffRejectionFields(screening.score, screening.cutoff));
    }

    const newResume = new Resume(resumeObject);

    console.log("Creating new resume document:", newResume);
    const saved = await newResume.save();
    console.log("Resume saved successfully:", saved._id);

    // Increment totalApplication_number for the job
    await Job.findByIdAndUpdate(jobId, { $inc: { totalApplication_number: 1 } });

    if (screening.belowCutoff) {
      console.log(
        `[cvStrength] Resume ${saved._id} rejected — score ${screening.score} below cutoff ${screening.cutoff} for job ${jobId}`
      );
      return res.status(201).json({
        message: "Resume saved and automatically rejected — CV strength is below this job's cutoff.",
        resume: saved,
        autoRejected: true,
        cvStrength: screening.score,
        cvStrengthCutoff: screening.cutoff,
      });
    }

    // Outreach is no longer automatic: the manager picks who to invite in the
    // job's Outreach step (POST /api/manager/resumes/job/:jobId/outreach).
    res.status(201).json({ message: "Resume saved successfully", resume: saved });
  } catch (err) {
    console.error("Error saving resume:", err);
    res.status(500).json({ message: "Failed to save resume", error: err.message });
  }
};

// @desc Save parsed resume to DB
export const saveResume = async (req, res) => {
  try {
    const resumeData = req.body;
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    // Validate if userId is a valid ObjectId
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid userId format" });
    }

    // If no tag is provided in resumeData, default to Engineering
    const tag = resumeData.tag || 'Engineering';

    // Create resume object based on user role
    const resumeObject = {
      tag,
      ...resumeData,
    };

    // Add the appropriate ID field based on user role
    if (userRole === 'manager') {
      resumeObject.managerId = userId;
    } else {
      // For recruiters, add recruiterId and also fetch their managerId
      resumeObject.recruiterId = userId;

      // Fetch recruiter details to get their managerId
      try {
        const recruiter = await Recruiter.findById(userId);
        if (recruiter && recruiter.managerId) {
          resumeObject.managerId = recruiter.managerId;
          console.log("Added managerId from recruiter:", recruiter.managerId);
        } else {
          console.log("No managerId found for recruiter:", userId);
        }
      } catch (error) {
        console.error("Error fetching recruiter details:", error);
        // Continue without managerId if there's an error
      }
    }

    const newResume = new Resume(resumeObject);

    const saved = await newResume.save();
    res.status(201).json({ message: "Resume saved successfully", resume: saved });
  } catch (err) {
    console.error("Error saving resume:", err);
    res.status(500).json({ message: "Failed to save resume", error: err.message });
  }
};

// @desc Get resumes for a specific job
export const getResumesByJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    let query = { jobId };

    if (userRole === 'manager') {
      // The manager who owns the job sees every candidate submitted against it —
      // on a marketplace listing that includes the ones Recruitment Partners sent.
      // Any other manager is a partner here, and sees only their own submissions.
      const job = await Job.findById(jobId).select('managerId marketplace');
      const ownsJob = job?.managerId && String(job.managerId) === String(userId);
      if (!ownsJob) {
        query.$or = [{ 'submittedBy.userId': userId }, { managerId: userId }];
      }
    }
    // If user is a recruiter, only show resumes they uploaded
    else if (userRole === 'recruiter') {
      query.recruiterId = userId;
    }
    // If no role specified, show all resumes for the job (for backward compatibility)

    // Optional pipeline-stage filter. Callers read the array straight off the
    // body, so the response shape stays a plain array.
    const stage = String(req.query.stage || '').trim();
    if (STAGE_QUERIES[stage]) Object.assign(query, STAGE_QUERIES[stage]);

    const resumes = await Resume.find(query)
      .populate('jobId')
      .populate('resumeDataId')
      .populate('submittedBy.userId', 'fullname username email');

    // Whether the AI interview has been sent, so the list can offer to send it.
    const invites = await latestInvitesByResume(resumes.map((r) => r._id));
    res.status(200).json(
      resumes.map((r) => ({ ...r.toJSON(), interviewInvite: invites.get(String(r._id)) || null }))
    );
  } catch (err) {
    console.error("Error fetching resumes for job:", err);
    res.status(500).json({ message: "Failed to retrieve resumes", error: err.message });
  }
};

// @desc Get resumes for a specific user
export const getUserResumes = async (req, res) => {
  try {
    const { userId } = req.params;
    const resumes = await Resume.find({ userId });
    res.status(200).json(resumes);
  } catch (err) {
    console.error("Error fetching resumes:", err);
    res.status(500).json({ message: "Failed to retrieve resumes", error: err.message });
  }
};

// @desc Get resumes uploaded by a specific user (recruiter or manager)
export const getResumesByRecruiter = async (req, res) => {
  try {
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware
    const recruiterId = req.params.recruiterId; // Get recruiter ID from URL params

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    let query = {};

    // If recruiterId is provided in URL, use that specific recruiter
    if (recruiterId) {
      query.recruiterId = recruiterId;
    } else {
      // Build query based on user role
      if (userRole === 'manager') {
        query.managerId = userId;
      } else {
        query.recruiterId = userId;
      }
    }

    const resumes = await Resume.find(query).populate('jobId').populate('resumeDataId');

    // Where each AI interview invite stands, so the recruiter console can tell
    // who still needs one.
    const invites = await latestInvitesByResume(resumes.map((r) => r._id));

    // Return in the expected format for the frontend
    res.status(200).json({
      success: true,
      data: resumes.map((r) => ({ ...r.toJSON(), interviewInvite: invites.get(String(r._id)) || null }))
    });
  } catch (err) {
    console.error("Error fetching resumes by user:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve resumes",
      error: err.message
    });
  }
};

export const searchResumesByJobRole = async (req, res) => {
  try {
    const { role } = req.query;
    if (!role) return res.status(400).json({ message: "Missing role query param" });
    if (typeof role !== "string" || role.length > 120) {
      return res.status(400).json({ message: "Invalid role" });
    }

    // Escape user input so it can't blow up the regex engine (ReDoS) or match unintended docs.
    const safeRole = role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const roleRegex = { $regex: safeRole, $options: "i" };

    const filter = {
      $or: [
        { recommended_job_roles: roleRegex },
        { suggested_resume_category: roleRegex },
        { skills: { $elemMatch: roleRegex } },
      ],
    };

    // Scope listings to the principal so search doesn't leak cross-tenant resumes.
    if (req.role === "recruiter") {
      filter.recruiterId = req.id;
    } else if (req.role === "manager") {
      filter.managerId = req.id;
    }

    const resumes = await Resume.find(filter).limit(100);

    res.json(resumes);
  } catch (err) {
    console.error("Search failed:", err?.message);
    res.status(500).json({ message: "Search error" });
  }
};

export const getResumeById = async (req, res) => {
  try {
    const resume = await Resume.findById(req.params.resumeId).populate('resumeDataId');
    if (!resume) {
      return res.status(404).json({ message: "Resume not found" });
    }
    if (!canAccessResume(req, resume)) {
      return res.status(403).json({ message: "Forbidden" });
    }
    res.json(resume);
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
}

export const getResume = async (req, res) => {
  try {
    const resumes = await Resume.find();
    res.status(200).json(resumes);
  } catch (error) {
    console.error("Error fetching resumes:", error);
    res.status(500).json({ message: "Server error while fetching resumes" });
  }
};

// @desc Get resumes by tag
export const getResumesByTag = async (req, res) => {
  try {
    const { tag } = req.params;
    const validTags = ['Engineering', 'Marketing', 'Sales', 'Customer Support', 'Finance'];

    if (!validTags.includes(tag)) {
      return res.status(400).json({ message: "Invalid tag. Must be one of: Engineering, Marketing, Sales, Customer Support, Finance" });
    }

    const filter = { tag };
    if (req.role === "recruiter") {
      filter.recruiterId = req.id;
    } else if (req.role === "manager") {
      filter.managerId = req.id;
    }

    const resumes = await Resume.find(filter).populate('jobId').limit(200);
    res.status(200).json(resumes);
  } catch (error) {
    console.error("Error fetching resumes by tag:", error?.message);
    res.status(500).json({ message: "Server error while fetching resumes by tag" });
  }
};

// @desc Update resume tag
export const updateResumeTag = async (req, res) => {
  try {
    const { resumeId } = req.params;
    const { tag } = req.body;

    const validTags = ['Engineering', 'Marketing', 'Sales', 'Customer Support', 'Finance'];

    if (!validTags.includes(tag)) {
      return res.status(400).json({ message: "Invalid tag. Must be one of: Engineering, Marketing, Sales, Customer Support, Finance" });
    }

    const existing = await Resume.findById(resumeId);
    if (!existing) {
      return res.status(404).json({ message: "Resume not found" });
    }
    if (!canAccessResume(req, existing)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    existing.tag = tag;
    await existing.save();

    res.status(200).json({ message: "Tag updated successfully", resume: existing });
  } catch (error) {
    console.error("Error updating resume tag:", error?.message);
    res.status(500).json({ message: "Server error while updating resume tag" });
  }
};


const sendAnotherRoundEmail = async (toEmail, adminName,) => {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  if (!toEmail || typeof toEmail !== "string" || !toEmail.includes("@")) {
    throw new Error(`Invalid recipient email: ${toEmail}`);
  }

  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: toEmail,
    subject: 'Request for another round of interview',
    html: `
      <p>Hello,</p>
      <p>You have been requested for another round of interview by admin <strong>${adminName}</strong> </strong>.</p>
      <p>Please login to your account using your credentials.</p>
    `,
  };
  console.log(mailOptions)
  await transporter.sendMail(mailOptions);
};

export const requestAnotherRound = async (req, res) => {
  const { resumeId, requestAnotherRound } = req.body;
  try {
    const existing = await Resume.findById(resumeId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Resume not found' });
    }
    if (!canAccessResume(req, existing)) {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }

    existing.requestAnotherRound = requestAnotherRound;
    await existing.save();

    const toEmail = existing.resume?.email;
    if (toEmail && req.role === 'admin') {
      const admin = await Admin.findById(req.id);
      if (admin?.fullname) {
        await sendAnotherRoundEmail(toEmail, admin.fullname);
      }
    }

    res.status(200).json({ success: true, message: 'Request updated.' });
  } catch (error) {
    console.error("Error in requestAnotherRound:", error?.message);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

const ALLOWED_MODELS = new Set(["gpt-4o-mini", "gpt-4o"]);
const MAX_PROMPT_LEN = 20000;

export const evaluatePrompt = async (req, res) => {
  const { prompt, modelType } = req.body;

  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return res.status(400).json({ success: false, message: "prompt must be a non-empty string" });
  }
  if (prompt.length > MAX_PROMPT_LEN) {
    return res.status(413).json({ success: false, message: "prompt too large" });
  }

  const model = modelType && ALLOWED_MODELS.has(modelType) ? modelType : "gpt-4o-mini";

  try {
    const text = await generateTextWithRetry(prompt, model);
    res.status(200).json({ text });
  } catch (error) {
    console.error("Error evaluating generic prompt:", error?.message);
    res.status(500).json({ success: false, message: "Failed to evaluate prompt" });
  }
};


export const submitToManager = async (req, res) => {
  const { resumeId, isApproved, feedback } = req.body;
  try {
    const existing = await Resume.findById(resumeId);
    if (!existing) {
      return res.status(404).json({ error: 'Resume not found' });
    }
    if (!canAccessResume(req, existing)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    existing.isApproved = isApproved;
    existing.feedback = feedback;
    existing.submittedAt = new Date();
    await existing.save();
    res.status(200).json({ message: 'Submitted to manager' });
  } catch (err) {
    res.status(500).json({ error: 'Submission failed' });
  }
}

export const updateResumeStatus = async (req, res) => {
  try {
    const { resumeId } = req.params;
    const recruiterId = req.id; // Get recruiter ID from JWT token

    const existing = await Resume.findById(resumeId);
    if (!existing) {
      return res.status(404).json({ message: 'Resume not found' });
    }
    // Recruiters may only modify resumes they own. Managers/admins/accountmanagers handled by canAccessResume.
    // Note: route is gated to recruiter JWT only today, so we accept either matching recruiterId or higher-role principals.
    const principalId = recruiterId?.toString();
    const ownsResume = existing.recruiterId?.toString() === principalId;
    const isPrivileged = req.role === 'admin' || req.role === 'accountmanager' || req.role === 'manager';
    if (!ownsResume && !isPrivileged) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // If only addedNotes is present, only update that field
    if (
      Object.keys(req.body).length === 1 &&
      Object.prototype.hasOwnProperty.call(req.body, 'addedNotes')
    ) {
      const updatedResume = await Resume.findByIdAndUpdate(
        resumeId,
        { addedNotes: req.body.addedNotes },
        { new: true }
      );
      return res.status(200).json({ message: 'Note updated successfully', resume: updatedResume });
    }

    // Otherwise, handle status update as before. `notifyCandidate` with status
    // "rejected" also emails the candidate that they weren't selected.
    const { status, referredToManager, redFlagged, notifyCandidate } = req.body;
    const validStatuses = ['scheduled', 'screening', 'submitted', 'shortlisted', 'rejected'];
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status value' });
    }

    // Build update object
    const updateObj = {};
    if (status) updateObj.status = status;
    if (typeof referredToManager === 'boolean') updateObj.referredToManager = referredToManager;
    if (typeof redFlagged === 'boolean') updateObj.redFlagged = redFlagged;
    if (Object.keys(updateObj).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    const updatedResume = await Resume.findByIdAndUpdate(
      resumeId,
      updateObj,
      { new: true }
    );
    if (!updatedResume) {
      return res.status(404).json({ message: 'Resume not found' });
    }

    // If status is being set to 'shortlisted', increment offersAccepted for the recruiter
    if (status === 'shortlisted' && updatedResume.recruiterId) {
      try {
        await Recruiter.findByIdAndUpdate(
          updatedResume.recruiterId,
          { $inc: { offersAccepted: 1 } }
        );
        console.log(`Incremented offersAccepted for recruiter ${updatedResume.recruiterId}`);
      } catch (recruiterError) {
        console.error('Error incrementing offersAccepted:', recruiterError);
        // Don't fail the main request if this fails
      }
    }

    // If referredToManager is being set to true, increment offersMade for the recruiter
    if (referredToManager === true && recruiterId) {
      try {
        await Recruiter.findByIdAndUpdate(
          recruiterId,
          { $inc: { offersMade: 1 } }
        );
        console.log(`Incremented offersMade for recruiter ${recruiterId}`);
      } catch (recruiterError) {
        console.error('Error incrementing offersMade:', recruiterError);
        // Don't fail the main request if this fails
      }
    }

    // If redFlagged is being set to true, increment redFlagCount for MpJob and MpCompany
    if (redFlagged === true && updatedResume.jobId) {
      try {
        // Import required models
        const { MpJob } = await import('../models/mpjobs.model.js');
        const { MpCompany } = await import('../models/mpcompany.model.js');

        // Find the job to get its mpCompanies
        const job = await MpJob.findById(updatedResume.jobId);
        if (job) {
          // Increment redFlagCount for MpJob
          job.redFlagCount = (job.redFlagCount || 0) + 1;
          await job.save();
          console.log(`Incremented redFlagCount for MpJob ${updatedResume.jobId}`);

          // Increment redFlagCount for MpCompany (first company in mpCompanies array)
          if (job.mpCompanies && job.mpCompanies.length > 0) {
            const companyId = job.mpCompanies[0];
            const company = await MpCompany.findById(companyId);
            if (company) {
              company.redFlagCount = (company.redFlagCount || 0) + 1;
              await company.save();
              console.log(`Incremented redFlagCount for MpCompany ${companyId}`);
            }
          }
        }
      } catch (redFlagError) {
        console.error('Error incrementing redFlagCount:', redFlagError);
        // Don't fail the main request if this fails
      }
    }

    // The status change stands whatever happens to the email; the client reports both.
    let rejectionEmail;
    if (status === 'rejected' && notifyCandidate === true) {
      rejectionEmail = await emailRejection(updatedResume);
      if (rejectionEmail.sent) updatedResume.rejectionEmailSentAt = rejectionEmail.sentAt;
    }

    res.status(200).json({
      message: 'Status updated successfully',
      resume: updatedResume,
      ...(rejectionEmail ? { rejectionEmail } : {}),
    });
  } catch (error) {
    console.error('Error updating resume status:', error);
    res.status(500).json({ message: 'Failed to update status', error: error.message });
  }
};

const sendInterviewEmail = async (toEmail, candidateName, interviewDay, interviewDate, interviewTime) => {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  if (!toEmail || typeof toEmail !== "string" || !toEmail.includes("@")) {
    throw new Error(`Invalid recipient email: ${toEmail}`);
  }

  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: toEmail,
    subject: 'Interview Scheduled - You have been selected!',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #2563eb;">Interview Scheduled</h2>
        <p>Dear ${candidateName},</p>
        <p>Congratulations! You have been selected for an interview.</p>
        <div style="background-color: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
          <h3 style="color: #1e293b; margin-top: 0;">Interview Details:</h3>
          <p><strong>Date:</strong> ${interviewDay}, ${interviewDate}</p>
          <p><strong>Time:</strong> ${interviewTime}</p>
        </div>
        <p>Please be prepared and join the interview at the scheduled time.</p>
        <p>Best regards,<br>Recruitment Team</p>
      </div>
    `,
  };

  await transporter.sendMail(mailOptions);
};

// @desc Schedule interview and save questions
export const scheduleInterview = async (req, res) => {
  try {
    // const { resumeId } = req.params;
    // const { interviewDay, interviewDate, interviewTime, questions } = req.body;

    // // Validate required fields
    // if (!interviewDay || !interviewDate || !interviewTime || !questions) {
    //   return res.status(400).json({ message: "Missing required fields" });
    // }

    // // Find the resume
    // const resume = await Resume.findById(resumeId);
    // if (!resume) {
    //   return res.status(404).json({ message: "Resume not found" });
    // }

    // // Update resume with interview details
    // const updatedResume = await Resume.findByIdAndUpdate(
    //   resumeId,
    //   {
    //     interviewScheduled: true,
    //     interviewDay,
    //     interviewDate,
    //     interviewTime,
    //     interviewQuestions: questions,
    //     status: 'scheduled'
    //   },
    //   { new: true }
    // );

    // // Increment shortlisted_number for the job
    // await Job.findByIdAndUpdate(resume.jobId, { $inc: { shortlisted_number: 1 } });

    // // Send email to candidate
    // if (resume.email) {
    //   await sendInterviewEmail(
    //     resume.email,
    //     resume.name,
    //     interviewDay,
    //     interviewDate,
    //     interviewTime
    //   );
    // }

    // res.status(200).json({ 
    //   message: "Interview scheduled successfully", 
    //   resume: updatedResume 
    // });
    res.status(200).json({
      message: "Interview scheduled successfully",

    });

  } catch (error) {
    console.error("Error scheduling interview:", error);
    res.status(500).json({ message: "Failed to schedule interview", error: error.message });
  }
};

// @desc Get resume statistics for a user (recruiter or manager)
export const getResumeStatsByRecruiter = async (req, res) => {
  try {
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    console.log('getResumeStatsByRecruiter - User ID:', userId);
    console.log('getResumeStatsByRecruiter - User Role:', userRole);

    // Build query based on user role
    let matchQuery = {};

    if (userRole === 'manager') {
      // For managers: find resumes associated with jobs where managerId matches
      matchQuery = {
        $or: [
          { managerId: new mongoose.Types.ObjectId(userId) },
          {
            jobId: {
              $in: await Job.distinct('_id', { managerId: new mongoose.Types.ObjectId(userId) })
            }
          }
        ]
      };
    } else {
      // For recruiters: find resumes associated with jobs where recruiter is assigned
      matchQuery = {
        $or: [
          { recruiterId: new mongoose.Types.ObjectId(userId) },
          {
            jobId: {
              $in: await Job.distinct('_id', { assignedRecruiters: new mongoose.Types.ObjectId(userId) })
            }
          }
        ]
      };
    }

    console.log('getResumeStatsByRecruiter - Match Query:', JSON.stringify(matchQuery, null, 2));

    // Get total count of resumes for this user
    const totalResumes = await Resume.countDocuments(matchQuery);
    console.log('getResumeStatsByRecruiter - Total Resumes:', totalResumes);

    // Get breakdown by tag using aggregation
    const tagBreakdown = await Resume.aggregate([
      { $match: matchQuery },
      { $group: { _id: "$tag", count: { $sum: 1 } } },
      { $sort: { count: -1 } }
    ]);

    console.log('getResumeStatsByRecruiter - Tag Breakdown:', tagBreakdown);

    // Define all valid tags
    const validTags = ['Engineering', 'Marketing', 'Sales', 'Customer Support', 'Finance'];

    // Create a map of tag counts
    const tagCountMap = {};
    tagBreakdown.forEach(item => {
      tagCountMap[item._id] = item.count;
    });

    // Format the data to include all tags with 0 for missing ones
    const formattedData = validTags.map(tag => ({
      name: tag,
      value: tagCountMap[tag] || 0
    }));

    // Add "Other" category for unknown tags or null tags
    const otherCount = tagBreakdown
      .filter(item => !validTags.includes(item._id) || !item._id)
      .reduce((sum, item) => sum + item.count, 0);

    formattedData.push({
      name: 'Other',
      value: otherCount
    });

    console.log('getResumeStatsByRecruiter - Formatted Data:', formattedData);

    res.status(200).json({
      total: totalResumes,
      data: formattedData
    });
  } catch (err) {
    console.error("Error fetching resume statistics:", err);
    res.status(500).json({ message: "Failed to retrieve resume statistics", error: err.message });
  }
};

// @desc Get resume statistics for account manager dashboard
export const getResumeStatsForAccountManager = async (req, res) => {
  try {
    console.log('getResumeStatsForAccountManager called');

    // Get total count of all resumes in the database
    const totalResumes = await Resume.countDocuments({});
    console.log('Total resumes in database:', totalResumes);

    // Get count by status
    const statusBreakdown = await Resume.aggregate([
      { $group: { _id: "$status", count: { $sum: 1 } } },
      { $sort: { count: -1 } }
    ]);

    console.log('Status breakdown:', statusBreakdown);

    // Get count by tag
    const tagBreakdown = await Resume.aggregate([
      { $group: { _id: "$tag", count: { $sum: 1 } } },
      { $sort: { count: -1 } }
    ]);

    console.log('Tag breakdown:', tagBreakdown);

    // Create status count map
    const statusCountMap = {};
    statusBreakdown.forEach(item => {
      statusCountMap[item._id] = item.count;
    });

    // Create tag count map
    const tagCountMap = {};
    tagBreakdown.forEach(item => {
      tagCountMap[item._id] = item.count;
    });

    // Format data according to the requirements
    const formattedData = [
      {
        name: 'Recommended',
        value: statusCountMap['submitted'] || 0,
        color: '#1557FF'
      },
      {
        name: 'shorted',
        value: statusCountMap['shortlisted'] || 0,
        color: '#030B1C'
      },
      {
        name: 'Sales',
        value: tagCountMap['Sales'] || 0,
        color: '#FF7A00'
      },
      {
        name: 'Interview',
        value: statusCountMap['screening'] || 0,
        color: '#5A6A7A'
      },
      {
        name: 'Finance',
        value: tagCountMap['Finance'] || 0,
        color: '#FFC700'
      },
      {
        name: 'Hired',
        value: statusCountMap['hired'] || 0,
        color: '#4EFFB6'
      }
    ];

    console.log('Formatted data for account manager:', formattedData);

    res.status(200).json({
      total: totalResumes,
      data: formattedData
    });
  } catch (err) {
    console.error("Error fetching resume statistics for account manager:", err);
    res.status(500).json({ message: "Failed to retrieve resume statistics", error: err.message });
  }
};

// @desc Get shortlisted resumes for account manager dashboard
export const getShortlistedResumesForAccountManager = async (req, res) => {
  try {
    console.log('getShortlistedResumesForAccountManager called');

    // Get all shortlisted resumes
    const shortlistedResumes = await Resume.find({ status: 'shortlisted' })
      .select('name email title status createdAt overallScore ats_score')
      .sort({ createdAt: -1 })
      .limit(6); // Limit to 6 for the dashboard

    console.log('Shortlisted resumes found:', shortlistedResumes.length);

    res.status(200).json(shortlistedResumes);
  } catch (err) {
    console.error("Error fetching shortlisted resumes for account manager:", err);
    res.status(500).json({ message: "Failed to retrieve shortlisted resumes", error: err.message });
  }
};

// @desc Get full resume details for scorecard generation
export const getResumeForScorecard = async (req, res) => {
  try {
    const { resumeId } = req.params;
    console.log('getResumeForScorecard called for resumeId:', resumeId);

    // Get the full resume details
    const resume = await Resume.findById(resumeId);

    if (!resume) {
      return res.status(404).json({ message: "Resume not found" });
    }

    console.log('Resume found for scorecard:', resume.name);

    res.status(200).json(resume);
  } catch (err) {
    console.error("Error fetching resume for scorecard:", err);
    res.status(500).json({ message: "Failed to retrieve resume", error: err.message });
  }
};

// @desc Get monthly resume submission data for the last 7 months
export const getMonthlySubmissionData = async (req, res) => {
  try {
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    // Get current date and calculate 7 months ago
    const currentDate = new Date();
    const sevenMonthsAgo = new Date();
    sevenMonthsAgo.setMonth(currentDate.getMonth() - 6); // 6 months back + current month = 7 months

    // Build match query based on user role
    let matchQuery = { createdAt: { $gte: sevenMonthsAgo } };
    if (userRole === 'manager') {
      matchQuery.managerId = new mongoose.Types.ObjectId(userId);
    } else {
      matchQuery.recruiterId = new mongoose.Types.ObjectId(userId);
    }

    // Aggregate resumes by month for the last 7 months
    const monthlyData = await Resume.aggregate([
      {
        $match: matchQuery
      },
      {
        $group: {
          _id: {
            year: { $year: "$createdAt" },
            month: { $month: "$createdAt" }
          },
          count: { $sum: 1 }
        }
      },
      {
        $sort: { "_id.year": 1, "_id.month": 1 }
      }
    ]);

    // Create a map of month-year to count
    const monthCountMap = {};
    monthlyData.forEach(item => {
      const key = `${item._id.year}-${item._id.month.toString().padStart(2, '0')}`;
      monthCountMap[key] = item.count;
    });

    // Generate data for the last 7 months
    const result = [];
    const monthNames = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
    ];

    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setMonth(currentDate.getMonth() - i);

      const year = date.getFullYear();
      const month = date.getMonth() + 1; // getMonth() returns 0-11
      const key = `${year}-${month.toString().padStart(2, '0')}`;

      result.push({
        name: monthNames[month - 1],
        uv: monthCountMap[key] || 0
      });
    }

    res.status(200).json({
      success: true,
      data: result
    });
  } catch (err) {
    console.error("Error fetching monthly submission data:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve monthly submission data",
      error: err.message
    });
  }
};

// @desc Get monthly shortlist vs non-shortlist data for the last 7 months
export const getMonthlyShortlistData = async (req, res) => {
  try {
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    // Get current date and calculate 7 months ago
    const currentDate = new Date();
    const sevenMonthsAgo = new Date();
    sevenMonthsAgo.setMonth(currentDate.getMonth() - 6); // 6 months back + current month = 7 months

    // Build match query based on user role
    let matchQuery = { createdAt: { $gte: sevenMonthsAgo } };
    if (userRole === 'manager') {
      matchQuery.managerId = new mongoose.Types.ObjectId(userId);
    } else {
      matchQuery.recruiterId = new mongoose.Types.ObjectId(userId);
    }

    // Aggregate resumes by month and status for the last 7 months
    const monthlyData = await Resume.aggregate([
      {
        $match: matchQuery
      },
      {
        $group: {
          _id: {
            year: { $year: "$createdAt" },
            month: { $month: "$createdAt" },
            status: "$status"
          },
          count: { $sum: 1 }
        }
      },
      {
        $sort: { "_id.year": 1, "_id.month": 1 }
      }
    ]);

    // Create a map of month-year to status counts
    const monthStatusMap = {};
    monthlyData.forEach(item => {
      const key = `${item._id.year}-${item._id.month.toString().padStart(2, '0')}`;
      if (!monthStatusMap[key]) {
        monthStatusMap[key] = { shortlisted: 0, total: 0 };
      }

      if (item._id.status === 'shortlisted') {
        monthStatusMap[key].shortlisted += item.count;
      }
      monthStatusMap[key].total += item.count;
    });

    // Generate data for the last 7 months
    const result = [];
    const monthNames = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
    ];

    for (let i = 6; i >= 0; i--) {
      const date = new Date();
      date.setMonth(currentDate.getMonth() - i);

      const year = date.getFullYear();
      const month = date.getMonth() + 1; // getMonth() returns 0-11
      const key = `${year}-${month.toString().padStart(2, '0')}`;

      const monthData = monthStatusMap[key] || { shortlisted: 0, total: 0 };
      const notShortlisted = monthData.total - monthData.shortlisted;

      result.push({
        name: monthNames[month - 1],
        Shortlist: monthData.shortlisted,
        'Not Shortlist': notShortlisted
      });
    }

    res.status(200).json({
      success: true,
      data: result
    });
  } catch (err) {
    console.error("Error fetching monthly shortlist data:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve monthly shortlist data",
      error: err.message
    });
  }
};

// @desc Get average score data for a user (recruiter or manager)
export const getAverageScoreData = async (req, res) => {
  try {
    const userId = req.id; // Get user ID from auth middleware
    const userRole = req.role; // Get user role from auth middleware

    if (!userId) {
      return res.status(400).json({ message: "User ID is required" });
    }

    // Build query based on user role
    let query = { totalscore: { $gt: 0 } }; // Only include resumes with totalscore > 0
    if (userRole === 'manager') {
      query.managerId = new mongoose.Types.ObjectId(userId);
    } else {
      query.recruiterId = new mongoose.Types.ObjectId(userId);
    }

    // Get all resumes for this user that have totalscore > 0
    const resumes = await Resume.find(query);

    if (resumes.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          totalScore: 0,
          totalTotalScore: 0,
          averageScore: 0,
          percentage: 0
        }
      });
    }

    // Calculate total score and total totalscore
    const totalScore = resumes.reduce((sum, resume) => sum + (resume.score || 0), 0);
    const totalTotalScore = resumes.reduce((sum, resume) => sum + (resume.totalscore || 0), 0);

    // Calculate average score percentage
    const averageScore = totalTotalScore > 0 ? Math.round((totalScore / totalTotalScore) * 100) : 0;

    res.status(200).json({
      success: true,
      data: {
        totalScore,
        totalTotalScore,
        averageScore,
        percentage: averageScore
      }
    });
  } catch (err) {
    console.error("Error fetching average score data:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve average score data",
      error: err.message
    });
  }
};

// @desc Save interview evaluation results
export const saveInterviewEvaluation = async (req, res) => {
  try {
    console.log('saveInterviewEvaluation called with:', {
      resumeId: req.params.resumeId,
      body: req.body,
      headers: req.headers
    });

    const { resumeId } = req.params;
    const { evaluationResults, questions, answers, status } = req.body;

    if (!resumeId) {
      console.log('Missing resumeId');
      return res.status(400).json({ message: "Resume ID is required" });
    }

    if (!evaluationResults || !Array.isArray(evaluationResults)) {
      console.log('Invalid evaluationResults:', evaluationResults);
      return res.status(400).json({ message: "Evaluation results are required" });
    }

    console.log('Updating resume with evaluation data...');

    // Calculate score and totalscore
    const totalScore = evaluationResults.reduce((sum, result) => sum + (result.score || 0), 0);
    const totalQuestions = evaluationResults.length;
    const totalscore = totalQuestions * 10; // 10 points per question

    console.log('Calculated scores:', { totalScore, totalQuestions, totalscore });

    // Update resume with interview evaluation results, status, and scores
    const updatedResume = await Resume.findByIdAndUpdate(
      resumeId,
      {
        interviewEvaluation: {
          evaluationResults,
          questions,
          answers,
          evaluatedAt: new Date()
        },
        status: status || 'screening',
        score: totalScore,
        totalscore: totalscore
      },
      { new: true }
    );

    if (!updatedResume) {
      console.log('Resume not found:', resumeId);
      return res.status(404).json({ message: "Resume not found" });
    }

    console.log('Resume updated successfully:', updatedResume._id);

    // Increment interviewed_number for the job when transcript is submitted
    if (updatedResume.jobId) {
      await Job.findByIdAndUpdate(updatedResume.jobId, { $inc: { interviewed_number: 1 } });
      console.log('Incremented interviewed_number for job:', updatedResume.jobId);
    }

    res.status(200).json({
      message: "Interview evaluation saved successfully",
      resume: updatedResume
    });
  } catch (error) {
    console.error("Error saving interview evaluation:", error);
    res.status(500).json({ message: "Failed to save interview evaluation", error: error.message });
  }
};

// @desc Get resumes by manager ID for scorecard review
export const getResumesByManager = async (req, res) => {
  try {
    const { managerId } = req.params;

    if (!managerId) {
      return res.status(400).json({ message: "Manager ID is required" });
    }

    // Validate if managerId is a valid ObjectId
    if (!mongoose.Types.ObjectId.isValid(managerId)) {
      return res.status(400).json({ message: "Invalid managerId format" });
    }

    // Get all resumes for this manager
    const resumes = await Resume.find({ managerId }).populate('resumeDataId');

    // Calculate statistics
    const totalResumes = resumes.length;
    const reviewedResumes = resumes.filter(resume =>
      resume.status === 'shortlisted' || resume.status === 'rejected' || resume.status === 'offered' || resume.status === 'hired'
    ).length;
    const pendingResumes = totalResumes - reviewedResumes;

    // Calculate percentage
    const reviewedPercent = totalResumes > 0 ? Math.round((reviewedResumes / totalResumes) * 100) : 0;
    const pendingPercent = 100 - reviewedPercent;

    res.status(200).json({
      success: true,
      data: {
        totalResumes,
        reviewedResumes,
        pendingResumes,
        reviewedPercent,
        pendingPercent
      },
      resumes: resumes // Include the actual resumes data for pipeline processing
    });
  } catch (err) {
    console.error("Error fetching resumes by manager:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve resumes by manager",
      error: err.message
    });
  }
};
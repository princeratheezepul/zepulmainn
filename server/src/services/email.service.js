import nodemailer from "nodemailer";

export const buildMailer = () =>
  nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

const formatDate = (scheduledAt, timeZone = "UTC") => {
  const date = new Date(scheduledAt);
  const datePart = date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone,
  });
  const timePart = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  });
  return { datePart, timePart };
};

export const sendMeetingInviteEmail = async ({
  to,
  jobTitle,
  companyName = "Zepul",
  candidateName = "",
  scheduledAt,
  timeZone = "UTC",
  durationMinutes = 40,
  inviteLink,
  mode = "Video Call (AI-led interview)",
  locationLabel = "Meeting Link",
  interviewerNames = "",
  recruiterFullName = "",
  recruiterTitle = "",
  recruiterPhone = "",
  recruiterEmail = "",
  companyWebsite = "",
  // When provided, replaces the Date+Time lines with a single "Window" line.
  // Used for deadline-based invites (e.g. "Take within 24 hours").
  windowText = "",
}) => {
  const transporter = buildMailer();

  const subject = `Interview Invitation – ${jobTitle} at ${companyName}`;

  const scheduleLines = windowText
    ? `<li><strong>Window:</strong> ${windowText}</li>`
    : (() => {
        const { datePart, timePart } = formatDate(scheduledAt, timeZone);
        return `
        <li><strong>Date:</strong> ${datePart}</li>
        <li><strong>Time:</strong> ${timePart} (${timeZone})</li>`;
      })();

  const signOff = recruiterFullName
    ? `
      <p>Best regards,<br/>
         ${recruiterFullName}${recruiterTitle ? `, ${recruiterTitle}` : ""}<br/>
         ${companyName}<br/>
         ${recruiterPhone || ""}<br/>
         ${recruiterEmail || ""}<br/>
         ${companyWebsite ? `<a href="${companyWebsite}" style="color:#2563eb;">${companyWebsite}</a>` : ""}</p>`
    : "";

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 720px; line-height: 1.6;">
      <h2 style="color:#2563eb; margin-bottom: 12px;">Interview Invitation – ${jobTitle} at ${companyName}</h2>
      <p>Dear ${candidateName || "Candidate"},</p>
      <p>Thank you for your interest in the <strong>${jobTitle}</strong> position at <strong>${companyName}</strong>. We were impressed with your profile and would like to move forward by scheduling an interview with you.</p>
      <h3 style="margin-top: 20px;">Interview details</h3>
      <ul style="padding-left: 18px; margin-top: 8px; margin-bottom: 16px;">
        ${scheduleLines}
        <li><strong>Mode:</strong> ${mode}</li>
        <li><strong>${locationLabel}:</strong> <a href="${inviteLink}" style="color:#2563eb;">${inviteLink}</a></li>
        <li><strong>Interviewer(s):</strong> ${interviewerNames || "Our AI Interviewer"}</li>
        <li><strong>Interview Duration:</strong> Approximately ${durationMinutes} minutes</li>
      </ul>
      <p>Please confirm your availability by replying to this email.</p>
      <p>If you have any questions or require additional information prior to the interview, don’t hesitate to reach out.</p>
      <p>We look forward to speaking with you.</p>${signOff}
    </div>
  `;

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject,
    html,
  });
};

const escapeHtml = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Outreach invite sent when a manager picks a candidate in the job's Outreach
// step. The customer, role and candidate name come from the job and resume;
// missing values fall back to neutral wording instead of leaving a gap.
export const sendShortlistEmail = async ({ to, candidateName, jobTitle, company, confirmLink }) => {
  const transporter = buildMailer();

  const name = String(candidateName || "").trim();
  const role = String(jobTitle || "").trim();
  const customer = String(company || "").trim();

  const greeting = name ? `Hi ${escapeHtml(name)},` : "Hi there,";
  const customerHtml = customer ? `<strong>${escapeHtml(customer)}</strong>` : "our client";
  const roleHtml = role ? ` for the position of <strong>${escapeHtml(role)}</strong>` : "";

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; line-height: 1.7; color: #1f2937;">
      <p>${greeting}</p>
      <p>Greetings from Zepul!</p>
      <p>We are currently partnering with ${customerHtml} on their hiring requirements${roleHtml}.</p>
      <p>Having reviewed your professional profile, we believe your experience could be relevant to this opportunity.</p>
      <p>Would you be open to exploring this role? Simply reply to this email, and we'll take it forward.</p>
      ${confirmLink ? `
      <p>You can also let us know right away using the button below.</p>
      <div style="margin: 24px 0;">
        <a href="${escapeHtml(confirmLink)}" style="background-color: #2563eb; color: #ffffff; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-size: 15px; font-weight: bold; display: inline-block;">
          View role &amp; respond
        </a>
      </div>
      <p style="font-size: 13px; color: #6b7280;">This link expires in 24 hours.</p>
      ` : ""}
      <p style="margin-top: 24px;">Regards,<br/>Zeus<br/><a href="https://www.zepul.com" style="color: #2563eb; text-decoration: none;">www.zepul.com</a></p>
    </div>
  `;

  const subject = ["Opportunity", customer && `at ${customer}`].filter(Boolean).join(" ") + (role ? ` – ${role}` : "");

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject,
    html,
  });
};

// Names imported in capitals ("MOHANKUMAR G N") read as shouting in a greeting;
// mixed-case names are left as they are.
const greetingName = (n) => {
  const s = String(n || "").trim();
  return s && s === s.toUpperCase() ? s.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase()) : s;
};

// Sent when the manager marks a candidate "Not a fit" and chooses to tell them.
// It gives no reason, and names the customer only when the job has a real one.
export const sendRejectionEmail = async ({ to, candidateName, jobTitle, company }) => {
  const transporter = buildMailer();

  const name = greetingName(candidateName);
  const role = String(jobTitle || "").trim();
  const customer = String(company || "").trim();
  const position = role
    ? `the <strong>${escapeHtml(role)}</strong> position${customer ? ` at <strong>${escapeHtml(customer)}</strong>` : ""}`
    : customer ? `the role at <strong>${escapeHtml(customer)}</strong>` : "this role";

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; line-height: 1.7; color: #1f2937;">
      <p>${name ? `Hi ${escapeHtml(name)},` : "Hi there,"}</p>
      <p>Thank you for your interest in ${position}, and for the time you've given us.</p>
      <p>After careful review, we won't be moving forward with your profile for this role.</p>
      <p>We'll keep your details on file and reach out if a role that better matches your experience comes up.</p>
      <p>We wish you all the best in your search.</p>
      <p style="margin-top: 24px;">Regards,<br/>Zeus<br/><a href="https://www.zepul.com" style="color: #2563eb; text-decoration: none;">www.zepul.com</a></p>
    </div>
  `;

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject: role ? `Update on your application – ${role}` : "Update on your application",
    html,
  });
};

export const sendMeetingCancelEmail = async ({
  to,
  jobTitle,
  companyName = "Zepul",
  candidateName = "",
  recruiterFullName = "",
  recruiterTitle = "",
  recruiterEmail = "",
  recruiterPhone = "",
  companyWebsite = "",
}) => {
  const transporter = buildMailer();
  const subject = `Interview Update – ${jobTitle} at ${companyName}`;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 720px; line-height: 1.6;">
      <h2 style="color:#ef4444; margin-bottom: 12px;">Interview Update – ${jobTitle} at ${companyName}</h2>
      <p>Dear ${candidateName || "Candidate"},</p>
      <p>We wanted to let you know that the interview for the <strong>${jobTitle}</strong> position has been canceled. If needed, we will reach out to reschedule.</p>
      <p>For any questions, please reply to this email.</p>
      <p>Best regards,<br/>
         ${recruiterFullName || "[Your Full Name]"}${recruiterTitle ? `, ${recruiterTitle}` : ""}<br/>
         ${companyName}<br/>
         ${recruiterPhone || ""}<br/>
         ${recruiterEmail || ""}<br/>
         ${companyWebsite ? `<a href="${companyWebsite}" style="color:#2563eb;">${companyWebsite}</a>` : ""}</p>
    </div>
  `;

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject,
    html,
  });
};

export const sendMeetingRescheduleEmail = async ({
  to,
  jobTitle,
  companyName = "Zepul",
  candidateName = "",
  scheduledAt,
  timeZone = "UTC",
  durationMinutes = 40,
  inviteLink,
  mode = "Video Call (AI-led interview)",
  locationLabel = "Meeting Link",
  recruiterFullName = "",
  recruiterTitle = "",
  recruiterEmail = "",
  recruiterPhone = "",
  companyWebsite = "",
}) => {
  const transporter = buildMailer();
  const { datePart, timePart } = formatDate(scheduledAt, timeZone);
  const subject = `Interview Rescheduled – ${jobTitle} at ${companyName}`;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 720px; line-height: 1.6;">
      <h2 style="color:#2563eb; margin-bottom: 12px;">Interview Rescheduled – ${jobTitle} at ${companyName}</h2>
      <p>Dear ${candidateName || "Candidate"},</p>
      <p>Your interview for the <strong>${jobTitle}</strong> position has been rescheduled. Please find the updated details below:</p>
      <ul style="padding-left: 18px; margin-top: 8px; margin-bottom: 16px;">
        <li><strong>Date:</strong> ${datePart}</li>
        <li><strong>Time:</strong> ${timePart} (${timeZone})</li>
        <li><strong>Mode:</strong> ${mode}</li>
        <li><strong>${locationLabel}:</strong> <a href="${inviteLink}" style="color:#2563eb;">${inviteLink}</a></li>
        <li><strong>Interview Duration:</strong> Approximately ${durationMinutes} minutes</li>
      </ul>
      <p>Please confirm your availability for the new schedule. If this time does not work for you, feel free to suggest an alternative.</p>
      <p>Best regards,<br/>
         ${recruiterFullName || "[Your Full Name]"}${recruiterTitle ? `, ${recruiterTitle}` : ""}<br/>
         ${companyName}<br/>
         ${recruiterPhone || ""}<br/>
         ${recruiterEmail || ""}<br/>
         ${companyWebsite ? `<a href="${companyWebsite}" style="color:#2563eb;">${companyWebsite}</a>` : ""}</p>
    </div>
  `;

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject,
    html,
  });
};


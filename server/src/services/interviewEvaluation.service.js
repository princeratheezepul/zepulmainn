// Turns a finished AI interview (a Vapi web call) into the candidate's
// interview result: a score per question, the overall score and the AI
// interview summary shown on the manager's scorecard.
//
// Three things can finish a meeting, and any one of them is enough:
//  - Vapi's end-of-call webhook (handleVapiWebhook),
//  - the candidate's browser when the call ends (endMeeting),
//  - finalizePendingInterviews, run every few minutes, which asks Vapi for the
//    call itself. Webhooks get lost and browsers get closed, so this sweep is
//    what makes sure every interview that took place ends up with a result.

import OpenAI from "openai";
import { Meeting } from "../models/meeting.model.js";
import { Job } from "../models/job.model.js";
import Resume from "../models/resume.model.js";
import Scorecard from "../models/scorecard.model.js";

const MODEL = "gpt-4o-mini";
const VAPI_BASE_URL = process.env.VAPI_BASE_URL || "https://api.vapi.ai";
// The sweep runs every 5 minutes, so this is about an hour of retries.
const MAX_ATTEMPTS = 12;
// Older meetings are left alone by the sweep; use the finalizeInterviews script.
const SWEEP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

let openaiClient;
const openai = () => {
  if (openaiClient === undefined) {
    openaiClient = process.env.OPENAI_API ? new OpenAI({ apiKey: process.env.OPENAI_API }) : null;
  }
  return openaiClient;
};

export const isSyntheticCallId = (callId) =>
  typeof callId === "string" && (callId.startsWith("web-call-") || callId.startsWith("mock-call-"));

const vapiGet = async (path) => {
  if (!process.env.VAPI_API_KEY) throw new Error("VAPI_API_KEY is not set");
  const res = await fetch(`${VAPI_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${process.env.VAPI_API_KEY}` },
  });
  if (!res.ok) throw new Error(`Vapi GET ${path.split("?")[0]} failed: ${res.status}`);
  return res.json();
};

/** The conversation as "AI: …" / "User: …" lines. */
export const transcriptOf = (call) => {
  const text = call?.artifact?.transcript || call?.transcript;
  if (text) return String(text);
  const messages = call?.artifact?.messages || call?.messages || [];
  return messages
    .filter((m) => ["assistant", "bot", "user"].includes(m?.role) && (m.message || m.content))
    .map((m) => `${m.role === "user" ? "User" : "AI"}: ${m.message || m.content}`)
    .join("\n");
};

/**
 * The meeting's Vapi call: by id when we have it, otherwise through its
 * assistant, which is created for that one meeting (see startMeeting).
 */
export const fetchCallForMeeting = async (meeting) => {
  if (meeting.vapiCallId && !isSyntheticCallId(meeting.vapiCallId)) {
    return vapiGet(`/call/${encodeURIComponent(meeting.vapiCallId)}`);
  }
  if (!meeting.vapiAssistantId) return null;
  const data = await vapiGet(`/call?assistantId=${encodeURIComponent(meeting.vapiAssistantId)}&limit=10`);
  const calls = Array.isArray(data) ? data : data?.results || [];
  const live = calls.find((c) => c?.status && c.status !== "ended");
  if (live) return live;
  // If the candidate reconnected there can be several; keep the fullest one.
  return calls.sort((a, b) => transcriptOf(b).length - transcriptOf(a).length)[0] || null;
};

/**
 * Scores the interview from its transcript in one OpenAI call: each question
 * the interviewer asked, scored 0-10 like the written interview, plus the 5-6
 * bullet summary. Returns { results, bullets }, or null if it failed (so the
 * caller can try again later).
 */
export const evaluateTranscript = async (transcript, jobTitle) => {
  const client = openai();
  if (!client) {
    console.error("[interviewEvaluation] OPENAI_API is not set; cannot score interviews");
    return null;
  }
  if (!transcript || transcript.trim().length < 50) return { results: [], bullets: [] };

  const prompt = `You are scoring an AI-led job interview for a recruiter's scorecard. "AI" is the interviewer; "User" is the candidate.

Job role: ${jobTitle || "Unspecified"}

Transcript:
"""
${transcript.slice(0, 16000)}
"""

Return ONLY a JSON object of this shape:
{
  "questions": [
    { "question": "...", "answer": "...", "score": 0, "reason": "...", "confidence": "High" }
  ],
  "summary": ["...", "..."]
}

"questions": every substantive question the interviewer asked about the candidate's skills, experience or approach, in order (at most 12).
- Skip greetings, "are you ready" and the closing.
- Leave out screening and logistics questions (location, relocation, notice period, current or expected salary, other offers or interviews, availability, work authorisation). They are not part of the score.
- "question": the question as asked, tidied into one sentence.
- "answer": what the candidate said, condensed to 1-2 sentences. "No answer" if they did not answer.
- "score": integer 0-10 for that answer. 8+ strong and specific; 5-7 adequate; 3-4 vague or partly wrong; 0-2 wrong or no answer. Be conservative.
- "reason": 1-2 sentences explaining the score, specific to what was said.
- "confidence": "High", "Medium" or "Low", how sure you are given the transcript quality.

"summary": 5 to 6 bullets, each 1-2 sentences (max ~30 words), covering communication, technical depth, problem-solving, notable strengths, gaps or concerns, and overall fit. Specific to what was said, no filler, no leading "-" or "•".`;

  try {
    const completion = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: "user", content: prompt }],
      response_format: { type: "json_object" },
    });
    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || "{}");
    const results = (Array.isArray(parsed.questions) ? parsed.questions : [])
      .map((q) => {
        const score = Number.parseFloat(q?.score);
        const question = typeof q?.question === "string" ? q.question.trim() : "";
        if (!question || Number.isNaN(score)) return null;
        const confidence = ["High", "Medium", "Low"].includes(q?.confidence) ? q.confidence : "Medium";
        const reason = typeof q?.reason === "string" ? q.reason.trim() : "";
        return {
          question,
          answer: typeof q?.answer === "string" ? q.answer.trim() : "",
          score: Math.min(Math.max(Math.round(score), 0), 10),
          reason,
          summary: reason,
          confidence,
        };
      })
      .filter(Boolean)
      .slice(0, 12);
    const bullets = (Array.isArray(parsed.summary) ? parsed.summary : [])
      .map((b) => (typeof b === "string" ? b.trim() : ""))
      .filter(Boolean)
      .slice(0, 6);
    return { results, bullets };
  } catch (err) {
    console.error("[interviewEvaluation] scoring failed:", err.message);
    return null;
  }
};

/** Criteria scores from a Vapi end-of-call report, as 0-10 results. */
const resultsFromVapiScores = (scores) => {
  const entries = Array.isArray(scores)
    ? scores.map((s) => [s?.name || s?.criterion || "General", s?.score ?? s?.value])
    : scores && typeof scores === "object"
      ? Object.entries(scores)
      : [];
  return entries
    .map(([question, value]) => {
      const n = Number.parseFloat(value);
      if (Number.isNaN(n)) return null;
      return { question, score: Math.min(Math.max(Math.round(n > 10 ? n / 10 : n), 0), 10) };
    })
    .filter(Boolean);
};

/**
 * Writes the interview result onto the candidate (Resume) and any Scorecard.
 * Scores are stored the way the written interview stores them: `score` is the
 * sum of the per-question scores and `totalscore` is 10 per question, which is
 * what the scorecard reads. Returns true once the result is recorded, false if
 * it should be tried again (no transcript yet, or scoring failed).
 */
export const finalizeInterviewForMeeting = async (meeting) => {
  if (!meeting?.resumeId) return false;
  const resumeId = meeting.resumeId?._id || meeting.resumeId;

  const update = { "interviewEvaluation.evaluatedAt": new Date() };
  let results = [];
  let bullets = [];
  let done = false;

  if (meeting.transcript) {
    const jobTitle = meeting.jobId?.jobtitle
      || (await Job.findById(meeting.jobId).select("jobtitle").lean())?.jobtitle;
    const evaluation = await evaluateTranscript(meeting.transcript, jobTitle);
    if (evaluation) {
      ({ results, bullets } = evaluation);
      done = true;
    }
  }
  if (!results.length) {
    const fromVapi = resultsFromVapiScores(meeting.report?.scores);
    if (fromVapi.length) {
      results = fromVapi;
      done = true;
    }
  }

  let percent = null;
  if (results.length) {
    const sum = results.reduce((s, r) => s + r.score, 0);
    update["interviewEvaluation.evaluationResults"] = results;
    update.score = sum;
    update.totalscore = results.length * 10;
    percent = Math.round((sum / (results.length * 10)) * 100);
  }
  if (bullets.length) update["interviewEvaluation.aiInterviewSummary"] = bullets;
  if (meeting.report?.recommendation) update.recommendation = meeting.report.recommendation;

  await Resume.findByIdAndUpdate(resumeId, update);

  // Scorecard.resumeId can hold either the Resume or its ResumeData id.
  try {
    const resumeDoc = await Resume.findById(resumeId).select("resumeDataId").lean();
    const ids = [resumeId, resumeDoc?.resumeDataId].filter(Boolean);
    const scorecardUpdate = {};
    if (percent !== null) scorecardUpdate.interviewScore = percent;
    if (bullets.length) scorecardUpdate.aiInterviewSummary = bullets;
    if (Object.keys(scorecardUpdate).length) {
      await Scorecard.updateMany({ resumeId: { $in: ids } }, { $set: scorecardUpdate });
    }
  } catch (err) {
    console.error("[interviewEvaluation] Scorecard update failed:", err.message);
  }

  if (done) console.log(`[interviewEvaluation] Resume ${resumeId}: ${results.length} questions, ${percent ?? "no"}%`);
  return done;
};

/**
 * Brings a meeting up to date with its Vapi call and, once the call has ended,
 * records the interview result. Returns "evaluated", "pending" (call still
 * running, or transcript/scoring not ready yet) or "no-call".
 */
export const completeMeetingFromVapi = async (meeting) => {
  if (!meeting.transcript) {
    const call = await fetchCallForMeeting(meeting);
    if (!call) {
      meeting.evaluationAttempts = (meeting.evaluationAttempts || 0) + 1;
      await meeting.save();
      return "no-call";
    }
    if (call.status && call.status !== "ended") return "pending";
    if (call.id) meeting.vapiCallId = call.id;
    meeting.transcript = transcriptOf(call);
    meeting.recordingUrl = meeting.recordingUrl || call.artifact?.recordingUrl || call.recordingUrl;
  }
  meeting.status = "completed";

  const done = await finalizeInterviewForMeeting(meeting);
  if (done) meeting.evaluatedAt = new Date();
  else meeting.evaluationAttempts = (meeting.evaluationAttempts || 0) + 1;
  await meeting.save();
  return done ? "evaluated" : "pending";
};

/** Runs completeMeetingFromVapi after `delayMs`, re-reading the meeting first. */
export const completeMeetingSoon = (meetingId, delayMs = 20000) => {
  setTimeout(async () => {
    try {
      const meeting = await Meeting.findById(meetingId);
      if (meeting && !meeting.evaluatedAt) await completeMeetingFromVapi(meeting);
    } catch (err) {
      console.error(`[interviewEvaluation] meeting ${meetingId}:`, err.message);
    }
  }, delayMs);
};

/**
 * Every started interview (it has a Vapi assistant) that has no result yet,
 * once its time is up. A meeting whose candidate already got per-question
 * results after it started (scored the earlier way) is only marked done.
 */
export const finalizePendingInterviews = async () => {
  const now = Date.now();
  const meetings = await Meeting.find({
    vapiAssistantId: { $nin: [null, ""] },
    evaluatedAt: null,
    status: { $in: ["active", "completed", "expired"] },
    createdAt: { $gte: new Date(now - SWEEP_WINDOW_MS) },
    $or: [{ evaluationAttempts: { $exists: false } }, { evaluationAttempts: { $lt: MAX_ATTEMPTS } }],
  });

  let evaluated = 0;
  for (const meeting of meetings) {
    const started = new Date(meeting.startedAt || meeting.createdAt).getTime();
    if (now < started + (Math.min(meeting.durationMinutes || 10, 45) + 2) * 60 * 1000) continue;
    try {
      const resume = await Resume.findById(meeting.resumeId)
        .select("interviewEvaluation.evaluationResults interviewEvaluation.evaluatedAt")
        .lean();
      const prior = resume?.interviewEvaluation;
      if (prior?.evaluationResults?.length && new Date(prior.evaluatedAt).getTime() >= started) {
        meeting.evaluatedAt = new Date();
        await meeting.save();
        continue;
      }
      if ((await completeMeetingFromVapi(meeting)) === "evaluated") evaluated += 1;
    } catch (err) {
      console.error(`[interviewEvaluation] meeting ${meeting._id}:`, err.message);
    }
  }
  return evaluated;
};

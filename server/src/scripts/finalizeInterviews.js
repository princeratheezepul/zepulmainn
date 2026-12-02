// Score AI interviews whose result never reached the candidate: fetch the call
// from Vapi, score the transcript and write the per-question result and AI
// interview summary (services/interviewEvaluation.service.js). The server's
// sweep does this for the last 14 days; this is for anything older, or to
// check one candidate by hand.
//
//   node src/scripts/finalizeInterviews.js --resume <id> [--resume <id> ...]   # dry run: report only
//   node src/scripts/finalizeInterviews.js --resume <id> --apply               # write the result
//   node src/scripts/finalizeInterviews.js --pending [--apply]                 # every started interview with no result
import ServerConfig from "../config/ServerConfig.js";
import mongoose from "mongoose";
import { Meeting } from "../models/meeting.model.js";
import Resume from "../models/resume.model.js";
import {
  completeMeetingFromVapi,
  fetchCallForMeeting,
  transcriptOf,
} from "../services/interviewEvaluation.service.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const pending = args.includes("--pending");
const resumeIds = args.flatMap((a, i) => (a === "--resume" && args[i + 1] ? [args[i + 1]] : []));

const meetingsToCheck = async () => {
  if (resumeIds.length) {
    const meetings = [];
    for (const id of resumeIds) {
      // The latest started interview for the candidate.
      const m = await Meeting.findOne({ resumeId: id, vapiAssistantId: { $nin: [null, ""] } }).sort({ createdAt: -1 });
      if (m) meetings.push(m);
      else console.log(`Resume ${id}: no started AI interview found.`);
    }
    return meetings;
  }
  if (pending) {
    const candidates = await Meeting.find({
      vapiAssistantId: { $nin: [null, ""] },
      evaluatedAt: null,
      status: { $in: ["active", "completed", "expired"] },
    }).sort({ createdAt: -1 });
    const out = [];
    for (const m of candidates) {
      const r = await Resume.findById(m.resumeId).select("interviewEvaluation.evaluationResults").lean();
      if (!r?.interviewEvaluation?.evaluationResults?.length) out.push(m);
    }
    return out;
  }
  console.log("Pass --resume <id> (one or more) or --pending. Add --apply to write.");
  return [];
};

const run = async () => {
  await mongoose.connect(ServerConfig.DB_URL);
  console.log(`Connected. Mode: ${apply ? "APPLY" : "DRY RUN"}`);

  for (const meeting of await meetingsToCheck()) {
    const resume = await Resume.findById(meeting.resumeId).select("name").lean();
    const label = `${resume?.name || "?"} (resume ${meeting.resumeId}, meeting ${meeting._id}, ${meeting.status})`;
    let call;
    try {
      call = meeting.transcript ? null : await fetchCallForMeeting(meeting);
    } catch (err) {
      console.log(`${label}: Vapi lookup failed: ${err.message}`);
      continue;
    }
    const transcriptLength = meeting.transcript ? meeting.transcript.length : transcriptOf(call).length;
    console.log(`${label}: call ${call?.id || meeting.vapiCallId || "-"} ${call?.status || ""} ${call?.endedReason || ""}, transcript ${transcriptLength} chars`);
    if (!apply) continue;

    const outcome = await completeMeetingFromVapi(meeting);
    const after = await Resume.findById(meeting.resumeId)
      .select("score totalscore interviewEvaluation.evaluationResults interviewEvaluation.aiInterviewSummary")
      .lean();
    const results = after?.interviewEvaluation?.evaluationResults || [];
    console.log(`  → ${outcome}: ${results.length} questions, score ${after?.score}/${after?.totalscore}, ${after?.interviewEvaluation?.aiInterviewSummary?.length || 0} summary bullets`);
  }

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});

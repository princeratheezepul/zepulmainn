import { Meeting } from "../models/meeting.model.js";

export const expireStaleMeetings = async () => {
  const now = Date.now();
  const bufferMs = 30 * 60 * 1000;

  // Consider up to 120 minutes max duration to avoid unbounded math
  const maxDurationMs = 120 * 60 * 1000;

  const meetings = await Meeting.find({
    status: { $in: ["scheduled", "active"] },
  }).select("scheduledAt expiresAt durationMinutes status");

  let updated = 0;

  for (const meeting of meetings) {
    const durationMs = Math.min(
      (meeting.durationMinutes || 40) * 60 * 1000,
      maxDurationMs
    );
    // Deadline-based invites (with expiresAt) can be taken any time until the
    // deadline, as the meeting page allows, so only expire them after it
    // (plus the interview length if one is in progress). Fixed-time invites
    // close duration + buffer after their scheduled start.
    const expiry = meeting.expiresAt
      ? new Date(meeting.expiresAt).getTime() + (meeting.status === "active" ? durationMs + bufferMs : 0)
      : new Date(meeting.scheduledAt).getTime() + durationMs + bufferMs;
    if (now > expiry) {
      meeting.status = "expired";
      await meeting.save();
      updated += 1;
    }
  }

  return updated;
};


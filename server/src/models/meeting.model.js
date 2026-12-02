import mongoose from "mongoose";

const meetingSchema = new mongoose.Schema(
  {
    jobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Job",
      required: true,
    },
    resumeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Resume",
      required: true,
    },
    recruiterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter",
      required: true,
    },
    candidateEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    scheduledAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
    },
    durationMinutes: {
      type: Number,
      default: 40,
      min: 1,
      max: 120,
    },
    status: {
      type: String,
      enum: ["scheduled", "active", "completed", "expired", "canceled"],
      default: "scheduled",
    },
    token: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    vapiAssistantId: {
      type: String,
    },
    vapiCallId: {
      type: String,
    },
    // When the candidate started the interview (startMeeting).
    startedAt: {
      type: Date,
    },
    // When the interview result was written to the candidate. Unset means the
    // sweep in interviewEvaluation.service.js still has to fetch and score it.
    evaluatedAt: {
      type: Date,
    },
    evaluationAttempts: {
      type: Number,
      default: 0,
    },
    joinConfig: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    transcript: {
      type: String,
      default: "",
    },
    recordingUrl: {
      type: String,
    },
    // Proctoring: periodic webcam snapshots captured during the interview.
    // Only the S3 object key is stored; presigned URLs are minted on read.
    screenshots: [
      {
        key: String, // e.g. proctoring/interviews/<meetingId>/<ts>-<rand>.jpg
        capturedAt: Date,
      },
    ],
    proctoringConsent: {
      type: String,
      enum: ["granted", "denied"],
    },
    toolOutputs: {
      type: mongoose.Schema.Types.Mixed,
    },
    report: {
      summary: { type: String },
      recommendation: { type: String },
      risks: [{ type: String }],
      scores: { type: mongoose.Schema.Types.Mixed },
      feedback: { type: String },
      needToFocus: [{ type: mongoose.Schema.Types.Mixed }],
      goodResponses: [{ type: mongoose.Schema.Types.Mixed }],
      insights: { type: mongoose.Schema.Types.Mixed },
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
    },
  },
  { timestamps: true }
);

// The candidate list looks up the latest invite per resume.
meetingSchema.index({ resumeId: 1, createdAt: -1 });

export const Meeting =
  mongoose.models.Meeting || mongoose.model("Meeting", meetingSchema);


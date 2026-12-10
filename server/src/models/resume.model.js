import mongoose from "mongoose";

const ResumeSchema = new mongoose.Schema(
  {
    jobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Job"
    },

    recruiterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Recruiter"
    },

    managerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    },

    // Who put this candidate forward. On a job published to the ProRecruiter
    // marketplace the uploader is usually a Recruitment Partner rather than the
    // manager who owns the job, and the owner needs to see which partner sent
    // whom. The name is captured at submission so the row still reads correctly
    // if that account is later renamed or removed.
    submittedBy: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      name: { type: String, default: "" },
      role: { type: String, enum: ["manager", "partner", "recruiter", ""], default: "" },
    },

    // Tag field for categorizing resumes
    tag: {
      type: String,
      enum: ['Engineering', 'Marketing', 'Sales', 'Customer Support', 'Finance'],
      required: true
    },

    // Basic Information
    name: String,
    title: String, // Professional title
    email: String,
    phone: String,
    countryCode: String, // Digits only, e.g. '91'. Set when the candidate confirms their phone.
    experience: String, // Total years of experience
    location: String,

    // Skills
    skills: [String],
    non_technical_skills: [String],

    // AI Analysis Results
    ats_score: Number,
    ats_reason: String,
    ats_breakdown: {
      skill_match: {
        score: Number,
        reason: String
      },
      experience_relevance: {
        score: Number,
        reason: String
      },
      project_achievement: {
        score: Number,
        reason: String
      },
      ai_generated_detection: {
        score: Number,
        reason: String
      },
      consistency_check: {
        score: Number,
        reason: String
      },
      resume_quality: {
        score: Number,
        reason: String
      },
      interview_prediction: {
        score: Number,
        reason: String
      },
      competitive_fit: {
        score: Number,
        reason: String
      }
    },
    overallScore: Number,

    // Per-skill AI evidence scores (0-100) for the job's required skills.
    // Set for ZepDB submissions, whose profiles are too brief for text matching.
    skillScores: [
      {
        _id: false,
        skill: String,
        score: Number
      }
    ],

    // AI Summary
    aiSummary: {
      technicalExperience: String,
      projectExperience: String,
      education: String,
      keyAchievements: String,
      skillMatch: String,
      competitiveFit: String,
      consistencyCheck: String
    },

    // AI Scorecard
    aiScorecard: {
      technicalSkillMatch: Number,
      competitiveFit: Number,
      consistencyCheck: Number,
      teamLeadership: Number
    },

    // Recommendation and Analysis
    recommendation: String,
    keyStrength: [String],
    potentialConcern: [String],

    // Application Details
    applicationDetails: {
      position: String,
      date: String,
      noticePeriod: String,
      source: String
    },

    // Additional Information
    about: String,
    addedNotes: String,

    // Original Resume Data
    education: mongoose.Schema.Types.Mixed,
    work_experience: mongoose.Schema.Types.Mixed,
    certifications: mongoose.Schema.Types.Mixed,
    languages: [String],
    suggested_resume_category: String,
    recommended_job_roles: [String],
    number_of_job_jumps: Number,
    average_job_duration_months: Number,
    raw_text: String,

    // Status Management
    status: {
      type: String,
      enum: ['applied', 'scheduled', 'screening', 'submitted', 'shortlisted', 'rejected', 'offered', 'hired'],
      default: 'submitted'
    },

    // Candidate (self-service) application fields
    candidateId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Candidate',
      default: null
    },
    isCandidateApplication: {
      type: Boolean,
      default: false
    },

    // Candidate's own go-ahead for this role. Recruiter-uploaded candidates are
    // asked to confirm (and give a phone number) before the coding test is sent.
    roleConfirmation: {
      status: { type: String, enum: ['pending', 'accepted', 'declined', ''], default: '' },
      sentAt: Date,
      respondedAt: Date,
    },

    // Internal AI Assessment
    oa: {
      scheduled: { type: Boolean, default: false },
      assessmentId: String, // Unique ID for the test link
      status: { type: String, enum: ['invited', 'in_progress', 'completed', 'evaluated'], default: 'invited' },
      inviteDate: Date,
      completionDate: Date,

      // The Problems
      questions: [{
        title: String,
        description: String,
        difficulty: String,
        constraints: String,
        functionName: String,
        examples: [{
          input: mongoose.Schema.Types.Mixed,
          output: mongoose.Schema.Types.Mixed,
          explanation: String
        }]
      }],

      // The Submissions
      submissions: [{
        questionIndex: Number,
        code: String,
        language: { type: String, default: 'javascript' },
        submittedAt: Date
      }],

      // AI Evaluation
      evaluation: {
        score: Number, // 0-100
        pass: Boolean,
        feedback: String,
        complexityAnalysis: String,
        improvementSuggestions: String
      },

      // Proctoring: periodic webcam snapshots captured during the coding test.
      // We store only the S3 object key; presigned URLs are minted on read.
      proctoring: {
        consent: { type: String, enum: ['granted', 'denied'] }
      },
      screenshots: [{
        key: String,       // S3 object key, e.g. proctoring/assessments/<resumeId>/<assessmentId>/<ts>-<rand>.jpg
        capturedAt: Date
      }]
    },

    // Avaloq Banking Assessment
    avaloqOa: {
      scheduled: { type: Boolean, default: false },
      assessmentId: String,
      status: { type: String, enum: ['invited', 'in_progress', 'completed', 'evaluated'], default: 'invited' },
      inviteDate: Date,
      completionDate: Date,

      // The Problems
      questions: [{
        section: String, // SQL, Banking, Debugging, Optional Coding
        title: String,
        description: String,
        difficulty: String,
        constraints: String,
        sampleInput: String,
        sampleOutput: String,
        expectedApproach: String,
        evaluationCriteria: String,
        maxScore: Number,
        answerKey: String,
        functionName: String,
        examples: [{
          input: mongoose.Schema.Types.Mixed,
          output: mongoose.Schema.Types.Mixed,
          explanation: String
        }]
      }],

      // The Submissions
      submissions: [{
        questionIndex: Number,
        code: String,
        language: { type: String, default: 'sql' },
        submittedAt: Date
      }],

      // AI Evaluation
      evaluation: {
        score: Number,
        pass: Boolean,
        feedback: String,
        complexityAnalysis: String,
        improvementSuggestions: String
      },

      // Proctoring: periodic webcam snapshots captured during the Avaloq test.
      proctoring: {
        consent: { type: String, enum: ['granted', 'denied'] }
      },
      screenshots: [{
        key: String,
        capturedAt: Date
      }]
    },

    // Interview Management
    interviewScheduled: {
      type: Boolean,
      default: false
    },
    interviewDate: String,
    interviewTime: String,
    interviewDay: String,
    interviewQuestions: [{
      category: String,
      text: String
    }],

    // Interview Evaluation Results
    interviewEvaluation: {
      evaluationResults: [{
        question: String,
        answer: String,
        score: Number,
        reason: String,
        summary: String,
        confidence: {
          type: String,
          enum: ['High', 'Medium', 'Low']
        }
      }],
      questions: [{
        category: String,
        text: String
      }],
      answers: mongoose.Schema.Types.Mixed,
      // 5-6 bullet AI-generated summary of the interview transcript.
      aiInterviewSummary: {
        type: [String],
        default: undefined,
      },
      evaluatedAt: {
        type: Date,
        default: Date.now
      }
    },

    // Score fields for transcript evaluation
    score: {
      type: Number,
      default: 0
    },
    totalscore: {
      type: Number,
      default: 0
    },

    // Approval/Rejection Management
    isApproved: { type: Boolean, default: false },
    isRejected: { type: Boolean, default: false },
    feedback: { type: String, default: '' },
    rejectFeedback: { type: String, default: '' },
    // When the candidate was emailed that they weren't selected; set once, so
    // they are never told twice.
    rejectionEmailSentAt: { type: Date, default: null },
    requestAnotherRound: { type: Boolean, default: false },
    referredToManager: { type: Boolean, default: false },

    // Onboarding Time
    onBoardingTime: {
      type: Date,
      default: null
    },

    // Shortlisted Time
    shortlistedTime: {
      type: Date,
      default: null
    },

    // Marketplace User Flag
    isMPUser: {
      type: Boolean,
      default: false
    },

    // Marketplace Resume Flag (for resumes submitted through marketplace)
    isMarketplace: {
      type: Boolean,
      default: false
    },

    // ResumeData Link (for resumes submitted from ZepDB)
    resumeDataId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ResumeData',
      default: null
    },

    // Career Application Flag (for public career page applications)
    isCareer: {
      type: Boolean,
      default: false
    },

    // Red Flag Status
    redFlagged: {
      type: Boolean,
      default: false
    },

    // ZepPrep — candidate-facing interview preparation pack, generated on apply.
    // `content` holds the 10-section structured document; cached so re-downloads
    // don't re-hit the model. Never contains hiring verdicts or numeric scores.
    prepDocument: {
      generatedAt: { type: Date, default: null },
      content: { type: mongoose.Schema.Types.Mixed, default: null },
      // Set when the prep brief is emailed to the candidate.
      emailedAt: { type: Date, default: null },
      emailedTo: { type: String, default: '' },
    },

    // Candidate Success Blueprint — the richer post-evaluation ZepPrep, built once
    // the AI interview (and coding test, if any) are done. Draws on the interview
    // and coding evidence to prepare the candidate for CLIENT interviews. Manager-
    // downloadable. Like prepDocument, it carries no scores, ratings or verdicts.
    blueprintDocument: {
      generatedAt: { type: Date, default: null },
      content: { type: mongoose.Schema.Types.Mixed, default: null },
      // Set when the prep brief is emailed to the candidate.
      emailedAt: { type: Date, default: null },
      emailedTo: { type: String, default: '' },
    },
  },
  { timestamps: true }
);

export default mongoose.model("Resume", ResumeSchema);

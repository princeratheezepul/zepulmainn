import mongoose from 'mongoose';

const ResumeDataSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true
        },

        // Extracted role/title for fast matching
        role: {
            type: String,
            default: ''
        },

        // Numeric experience for range queries
        experienceYears: {
            type: Number,
            default: 0
        },

        projects: [
            {
                title: String,
                points: [String]
            }
        ],

        experience: [
            {
                title: String,
                company: String,
                duration: String,
                points: [String]
            }
        ],

        achievements: {
            points: [String]
        },

        skills: {
            points: [String]
        },

        education: [
            {
                institution: String,
                degree: String,
                points: [String]
            }
        ],

        // Search-optimized fields (auto-computed on save)
        searchableText: {
            type: String,
            default: ''
        },

        searchableSkills: {
            type: [String],
            default: []
        },

        phone: {
            type: String,
            default: ''
        },

        countryCode: {
            type: String,
            default: '91'
        },

        emailId: {
            type: String,
            default: ''
        },

        // Set for candidates sourced from outside the uploaded-resume pool.
        linkedinUrl: {
            type: String,
            default: undefined
        },

        // 'vertex' (DataVertex) or 'coresignal' for sourced profiles; see
        // SOURCED_PROFILE_SOURCES in services/sourcingProviders.js.
        source: {
            type: String,
            default: ''
        },

        // Coresignal employee id of a profile sourced (or matched) there, so
        // later searches reuse it instead of paying for it again.
        coresignalId: {
            type: Number,
            default: undefined
        },

        // Headline and about text of a sourced profile; it often carries the
        // evidence (quota, closing, stack) that its job entries leave out.
        summary: {
            type: String,
            default: ''
        },

        // Candidate sourced by a License Partner's recruiter. Null for Zepul's
        // own pool; partner-sourced candidates are never shown outside the partner.
        licensePartnerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null
        },

        rawResume: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ResumeDataRaw'
        },

        scorecardId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Scorecard'
        }
    },
    { timestamps: true }
);

// Regular indexes for common query patterns
ResumeDataSchema.index({ searchableSkills: 1 });
ResumeDataSchema.index({ experienceYears: 1 });
ResumeDataSchema.index({ role: 1 });
ResumeDataSchema.index({ name: 1 });
ResumeDataSchema.index({ linkedinUrl: 1 }, { sparse: true });
ResumeDataSchema.index({ coresignalId: 1 }, { sparse: true });
ResumeDataSchema.index({ createdAt: -1 });

const ResumeData = mongoose.model('ResumeData', ResumeDataSchema);
export default ResumeData;

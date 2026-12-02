// MUST stay the first import: validates required env vars before any auth
// module is evaluated, so a missing secret fails with a clear message instead
// of an import-time throw from an unrelated middleware file.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import "./config/validateEnv.js";

import express from "express";

import ServerConfig from "./config/ServerConfig.js";
import cookieParser from "cookie-parser";
import cors from "cors";
import resumeRoutes from "./routes/resume.route.js";
import managerResumeRoutes from "./routes/manager.resume.route.js";
import adminResumeRoutes from "./routes/admin.resume.route.js";
import bulkUploadRoutes from "./routes/bulkUpload.route.js";
import connectDB from "./config/dbConfig.js";
import recruiterRoutes from "./routes/recruiter.route.js";
import candidateRoutes from "./routes/candidate.route.js";
import candidateInterviewRoutes from "./routes/candidateInterview.route.js";
import candidateApplicationRoutes from "./routes/candidateApplication.route.js";
import managerRoutes from "./routes/manager.route.js";
import companyRoute from "./routes/company.route.js";
import jobRoute from "./routes/job.route.js";
import scorecardRoute from "./routes/scorecard.route.js";
import adminRoutes from "./routes/admin.route.js";
import accountmanagerRoutes from "./routes/accountmanager.route.js";
import zepdbRoutes from "./routes/zepdb.route.js";
import marketplaceRoutes from "./routes/marketplace.route.js";
import assessmentRoutes from "./routes/assessment.routes.js";
import meetingRoutes from "./routes/meeting.route.js";
import resumeDataRoutes from "./routes/resumeData.route.js";
import confirmRoutes from "./routes/confirm.route.js";
import jobDescriptionSessionRoutes from "./routes/jobDescriptionSession.routes.js";
import hackerrankRoutes from "./routes/hackerrank.routes.js";
import { expireStaleMeetings } from "./services/meeting.service.js";
import { finalizePendingInterviews } from "./services/interviewEvaluation.service.js";
import { cleanupExpiredSessions } from "./utils/sessionManager.js";
const app = express();

// Behind Render/Vercel proxy — trust the first hop so req.ip reflects the real client.
// Required for express-rate-limit to key by actual client IP, not the load balancer.
app.set("trust proxy", 1);

// Debug environment variables
console.log('Environment variables:');
console.log('PORT:', process.env.PORT);
console.log('FRONTEND_URL:', process.env.FRONTEND_URL);
console.log('NODE_ENV:', process.env.NODE_ENV);

// CORS configuration
const allowedOrigins = [
  ServerConfig.Frontend_URL,
  "http://localhost:5173",
  "https://zepulfullstack3.vercel.app",
  "https://zepul-fullstack-9hgn.vercel.app",
  "https://zepul-fullstack.vercel.app",
  "https://zepul.com",
  "https://www.zepul.com"
].filter(Boolean); // Remove any undefined values
const uniqueOrigins = [...new Set(allowedOrigins)];

console.log('CORS allowed origins:', uniqueOrigins);
console.log('ServerConfig.Frontend_URL:', ServerConfig.Frontend_URL);

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);

      const isAllowed =
        uniqueOrigins.indexOf(origin) !== -1 ||
        /\.ngrok(-free)?\.app$/.test(origin) ||
        /\.ngrok\.io$/.test(origin) ||
        /\.ngrok-free\.dev$/.test(origin);

      if (isAllowed) {
        callback(null, true);
      } else {
        console.log('CORS blocked origin:', origin);
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
    exposedHeaders: ['Access-Control-Allow-Origin'],
    preflightContinue: false,
    optionsSuccessStatus: 204
  })
);

// Explicit OPTIONS handler for preflight requests
// app.options('*', cors());

// The prep brief is posted as a rendered HTML document, larger than the default 100kb.
app.use(/^\/api\/manager\/resumes\/[^/]+\/blueprint\/email$/, express.json({ limit: "2mb" }));

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use(express.text());
app.use(express.urlencoded({ extended: true }));

// Global Request Logger
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

app.use(cookieParser());

// Debug version endpoint - check which code is deployed.
// Reports the real commit (Render injects RENDER_GIT_COMMIT) rather than a
// hardcoded string, so a stale deployment is visible instead of silent.
const bootedAt = new Date().toISOString();
app.get('/api/version', (req, res) => {
  res.json({
    commit: process.env.RENDER_GIT_COMMIT || 'unknown',
    branch: process.env.RENDER_GIT_BRANCH || 'unknown',
    bootedAt,
    now: new Date().toISOString(),
    // Whether the key reached the process — a boolean, never the key itself.
    // A misconfigured deploy is otherwise invisible from outside: the service
    // stays healthy and only the AI calls fail, deep inside a request.
    openaiConfigured: Boolean(process.env.OPENAI_API),
  });
});

app.use("/api/resumes", resumeRoutes);
app.use("/api/manager/resumes", managerResumeRoutes);
app.use("/api/admin/resumes", adminResumeRoutes);
app.use("/api/resumes/bulk-upload", bulkUploadRoutes);
app.use("/api/recruiter", recruiterRoutes);
app.use("/api/candidate", candidateRoutes);
app.use("/api/candidate-interview", candidateInterviewRoutes);
app.use("/api/candidate-application", candidateApplicationRoutes);
app.use("/api/manager", managerRoutes);
app.use("/api/company", companyRoute);
app.use("/api/jobs", jobRoute);
app.use("/api/scorecard", scorecardRoute);
app.use("/api/admin", adminRoutes);
app.use("/api/accountmanager", accountmanagerRoutes);
app.use("/api/zepdb", zepdbRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.use("/api/assessment", assessmentRoutes);
app.use("/api/meetings", meetingRoutes);
app.use("/api/resume-data", resumeDataRoutes);
app.use("/api/confirm", confirmRoutes);
app.use("/api/job-description-sessions", jobDescriptionSessionRoutes);
app.use("/api/hackerrank", hackerrankRoutes);

// JSON 404 Handler for API routes
app.use("/api", (req, res) => {
  res.status(404).json({
    message: "API Route not found",
    path: req.originalUrl,
    method: req.method
  });
});

// Global Error Handler for JSON responses
app.use((err, req, res, next) => {
  console.error(`[${new Date().toISOString()}] Error:`, err);

  const status = err.status || 500;
  res.status(status).json({
    message: err.message || "Internal Server Error",
    error: process.env.NODE_ENV === "development" ? err : {}
  });
});

app.listen(ServerConfig.PORT, async () => {
  console.log(`Server started on port ${ServerConfig.PORT}...`);
});

connectDB();

// Set up periodic session cleanup (every hour)
setInterval(async () => {
  try {
    const cleanedCount = await cleanupExpiredSessions();
    if (cleanedCount > 0) {
      console.log(`Session cleanup: Removed ${cleanedCount} expired sessions`);
    }
  } catch (error) {
    console.error('Session cleanup error:', error);
  }
}, 60 * 60 * 1000); // Run every hour

// Set up periodic meeting expiry cleanup (every hour)
setInterval(async () => {
  try {
    const expired = await expireStaleMeetings();
    if (expired > 0) {
      console.log(`Meeting cleanup: expired ${expired} meetings`);
    }
  } catch (error) {
    console.error("Meeting cleanup error:", error);
  }
}, 60 * 60 * 1000);

// Score AI interviews that ended without the result being recorded (webhook
// lost, browser closed): fetch each call from Vapi and evaluate it.
const runInterviewSweep = async () => {
  try {
    const evaluated = await finalizePendingInterviews();
    if (evaluated > 0) console.log(`Interview sweep: scored ${evaluated} interview(s)`);
  } catch (error) {
    console.error("Interview sweep error:", error);
  }
};
setTimeout(runInterviewSweep, 60 * 1000);
setInterval(runInterviewSweep, 5 * 60 * 1000);

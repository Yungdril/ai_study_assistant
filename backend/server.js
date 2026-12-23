
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");

const env = require("./config/env");
const chatRoutes = require("./routes/chat.routes");
const quizRoutes = require("./routes/quiz.routes");
const flashcardsRoutes = require("./routes/flashcards.routes");
const pdfRoutes = require("./routes/pdf.routes");
const plannerRoutes = require("./routes/planner.routes");
const documentsRoutes = require("./routes/documents.routes");
const errorHandler = require("./middleware/errorHandler");
const startKeepAlive = require("./services/keepAlive");
const documentStore = require("./services/documentStore");
const requireAuth = require("./middleware/requireAuth");

const app = express();

// Render and similar platforms terminate TLS at a proxy. Trusting the first
// proxy makes rate limiting use the client IP instead of the proxy's shared IP.
app.set("trust proxy", 1);

const configuredOrigins = (process.env.FRONTEND_URL || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
if (process.env.NODE_ENV === "production" && configuredOrigins.length === 0) {
  throw new Error(
    "FRONTEND_URL must be configured when NODE_ENV=production."
  );
}

// Local development keeps its historical default. Deployed environments must
// provide their exact frontend origins through FRONTEND_URL.
const allowedOrigins = configuredOrigins.length
  ? configuredOrigins
  : ["http://localhost:5173"];

app.disable("x-powered-by");

app.use(helmet());

app.use(
  cors({
    origin(origin, callback) {
      // Allow requests without an Origin header, such as local health checks.
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      const error = new Error("Origin not allowed by CORS");
      error.statusCode = 403;
      error.code = "CORS_ORIGIN_NOT_ALLOWED";
      return callback(error);
    },
    credentials: true,
  })
);

app.use(express.json({ limit: "1mb" }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please try again later.",
  },
});

const expensiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many expensive requests. Please try again later." },
});

const topicGenerationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many flashcard generations. Please try again later." },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many PDF uploads. Please try again later." },
});

app.use(apiLimiter);
app.use(["/chat", "/quiz", "/study-plan"], expensiveLimiter);
app.use(["/upload-pdf", "/flashcards/from-pdf", "/generate-flashcards", "/documents"], uploadLimiter);
app.use("/flashcards/generate", topicGenerationLimiter);

app.get("/", (req, res) => {
  res.json({
    message: "AI Study Assistant API Running",
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

// Every feature endpoint requires a valid Firebase ID token.
app.use(requireAuth);

app.use(flashcardsRoutes);
app.use(chatRoutes);
app.use(quizRoutes);
app.use(pdfRoutes);
app.use(plannerRoutes);
app.use(documentsRoutes);

app.use(errorHandler);

const server = app.listen(env.PORT, () => {
  console.log(`Server running on port ${env.PORT}`);
});

const stopKeepAlive = startKeepAlive();
documentStore.startCleanupTimer();

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully.`);
  stopKeepAlive?.();
  documentStore.stopCleanupTimer();
  await new Promise((resolve) => server.close(resolve));
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

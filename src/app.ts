import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import healthRoutes from "./routes/health.routes.js";
import blogRoutes from "./routes/blog.routes.js";
import communityRoutes from "./routes/community.routes.js";
import { config } from "./config/env.js";

const app = express();

app.use(helmet());

app.use(
  cors({
    origin: config.frontendOrigins,
  }),
);

app.use(express.json({ limit: "150kb" }));

// Health check route - excluded from rate limiting
app.use("/api/health", healthRoutes);

// API rate limiter
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

// Apply rate limiting to other API routes
app.use("/api", apiLimiter);

// Blog routes
app.use("/api/blogs", blogRoutes);
app.use("/api/communities", communityRoutes);

app.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Welcome to DevCraft Backend API!",
  });
});

export default app;

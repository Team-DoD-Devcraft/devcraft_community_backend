import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import healthRoutes from "./routes/health.routes.js";
import blogRoutes from "./routes/blog.routes.js";
import { config } from "./config/env.js";

const app = express();

// Security HTTP headers
app.use(helmet());

// CORS configuration
app.use(
  cors({
    origin: config.frontendOrigins,
  })
);

// Limit excessive API requests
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

app.use(apiLimiter);

// Parse JSON request bodies
app.use(express.json({ limit: "150kb" }));

// Health check route
app.use("/api/health", healthRoutes);
app.use("/api/blogs", blogRoutes);

// Basic test route
app.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Welcome to DevCraft Backend API!",
  });
});

export default app;

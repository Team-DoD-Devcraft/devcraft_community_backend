```typescript
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import healthRoutes from "./routes/health.routes.js";

const app = express();

// Security HTTP headers
app.use(helmet());

// CORS configuration
const allowedOrigins = (
  process.env.FRONTEND_URL || "http://localhost:5173"
)
  .split(",")
  .map((origin) => origin.trim());

app.use(
  cors({
    origin: allowedOrigins,
  })
);

// Parse JSON request bodies
app.use(express.json({ limit: "10kb" }));

// Health check route (excluded from rate limiting)
app.use("/api/health", healthRoutes);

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

// Apply rate limiting to application API routes
app.use("/api", apiLimiter);

// Basic test route
app.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Welcome to DevCraft Backend API!",
  });
});

export default app;
```

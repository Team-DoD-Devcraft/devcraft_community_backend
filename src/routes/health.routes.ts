import { Router } from "express";

const router = Router();

// GET /api/health
router.get("/", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "DevCraft Backend is healthy!",
    timestamp: new Date().toISOString(),
  });
});

export default router;

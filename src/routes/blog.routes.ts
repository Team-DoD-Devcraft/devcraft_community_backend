import { Router } from "express";
import { isValidObjectId, type QueryFilter } from "mongoose";
import { authenticate } from "../middleware/authenticate.js";
import { Blog, type BlogDocument } from "../models/blog.model.js";

const router = Router();
const MAX_PAGE_SIZE = 50;

function parseBlogInput(
  value: unknown,
  partial: boolean,
): { data?: Record<string, unknown>; error?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { error: "Request body must be a JSON object." };
  const body = value as Record<string, unknown>;
  const allowed = new Set(["title", "slug", "excerpt", "content", "coverImage", "tags", "status"]);
  if (Object.keys(body).some((key) => !allowed.has(key)))
    return { error: "Request contains unsupported fields." };
  const result: Record<string, unknown> = {};
  for (const field of ["title", "slug", "excerpt", "content", "coverImage"] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim())
      return { error: `${field} must be a non-empty string.` };
    const cleaned = value.trim();
    const max =
      field === "content"
        ? 100_000
        : field === "excerpt"
          ? 500
          : field === "title"
            ? 160
            : field === "slug"
              ? 180
              : 2_048;
    if (cleaned.length > max) return { error: `${field} cannot exceed ${max} characters.` };
    result[field] = field === "slug" ? cleaned.toLowerCase() : cleaned;
  }
  if (!partial && (!result.title || !result.excerpt || !result.content)) {
    return { error: "title, excerpt, and content are required." };
  }
  if (
    result.slug &&
    (typeof result.slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(result.slug))
  ) {
    return { error: "slug must contain lowercase letters, numbers, and single hyphens." };
  }
  if (body.tags !== undefined) {
    if (
      !Array.isArray(body.tags) ||
      body.tags.length > 10 ||
      body.tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.trim().length > 40)
    ) {
      return { error: "tags must be an array of up to 10 non-empty strings (40 characters max)." };
    }
    result.tags = [...new Set(body.tags.map((tag: string) => tag.trim().toLowerCase()))];
  }
  if (body.status !== undefined) {
    if (body.status !== "draft" && body.status !== "published")
      return { error: "status must be draft or published." };
    result.status = body.status;
  }
  return { data: result };
}

function generatedSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 170)
    .replace(/-$/g, "");
  return slug || `blog-${Date.now()}`;
}

function handleWriteError(
  error: unknown,
  next: (error?: unknown) => void,
  res: import("express").Response,
): void {
  if (error && typeof error === "object" && "code" in error && error.code === 11000) {
    res.status(409).json({ success: false, message: "A blog with that slug already exists." });
    return;
  }
  next(error);
}

function parsePositiveInteger(value: unknown, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

// GET /api/blogs?page=1&limit=10&tag=typescript&q=search
router.get("/", async (req, res, next) => {
  try {
    const page = parsePositiveInteger(req.query.page, 1, Number.MAX_SAFE_INTEGER);
    const limit = parsePositiveInteger(req.query.limit, 10, MAX_PAGE_SIZE);
    if (page === null || limit === null) {
      res.status(400).json({
        success: false,
        message: "page and limit must be positive integers; limit cannot exceed 50.",
      });
      return;
    }

    const filter: QueryFilter<BlogDocument> = { status: "published" };
    if (typeof req.query.tag === "string") {
      const tag = req.query.tag.trim();
      if (!tag || tag.length > 40) {
        res.status(400).json({ success: false, message: "tag must contain 1 to 40 characters." });
        return;
      }
      filter.tags = tag.toLowerCase();
    } else if (req.query.tag !== undefined) {
      res.status(400).json({ success: false, message: "tag must be a single string." });
      return;
    }
    if (typeof req.query.q === "string") {
      const query = req.query.q.trim();
      if (!query || query.length > 100) {
        res.status(400).json({ success: false, message: "q must contain 1 to 100 characters." });
        return;
      }
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { title: { $regex: escaped, $options: "i" } },
        { excerpt: { $regex: escaped, $options: "i" } },
        { tags: { $regex: escaped, $options: "i" } },
      ];
    } else if (req.query.q !== undefined) {
      res.status(400).json({ success: false, message: "q must be a single string." });
      return;
    }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) {
      res.status(400).json({ success: false, message: "page is too large." });
      return;
    }
    const [blogs, total] = await Promise.all([
      Blog.find(filter)
        .select(
          "title slug excerpt coverImage tags authorId authorName publishedAt createdAt updatedAt",
        )
        .sort({ publishedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Blog.countDocuments(filter),
    ]);
    res.status(200).json({
      success: true,
      data: blogs,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/blogs/mine — includes the authenticated author's drafts.
router.get("/mine", authenticate, async (req, res, next) => {
  try {
    const blogs = await Blog.find({ authorId: req.authUser!.id })
      .sort({ updatedAt: -1, _id: -1 })
      .lean();
    res.status(200).json({ success: true, data: blogs });
  } catch (error) {
    next(error);
  }
});

// GET /api/blogs/:slug
router.get("/:slug", async (req, res, next) => {
  try {
    const slug = req.params.slug?.trim().toLowerCase();
    if (!slug || slug.length > 180 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      res.status(400).json({ success: false, message: "A valid blog slug is required." });
      return;
    }
    const blog = await Blog.findOne({ slug, status: "published" }).lean();
    if (!blog) {
      res.status(404).json({ success: false, message: "Blog not found." });
      return;
    }
    res.status(200).json({ success: true, data: blog });
  } catch (error) {
    next(error);
  }
});

// POST /api/blogs — identity and author fields come only from the verified token.
router.post("/", authenticate, async (req, res, next) => {
  const parsed = parseBlogInput(req.body, false);
  if (parsed.error || !parsed.data) {
    res.status(400).json({ success: false, message: parsed.error ?? "Invalid blog." });
    return;
  }
  try {
    const now = new Date();
    const status: "draft" | "published" =
      parsed.data.status === "published" ? "published" : "draft";
    const blog = await Blog.create({
      ...parsed.data,
      slug:
        typeof parsed.data.slug === "string"
          ? parsed.data.slug
          : generatedSlug(parsed.data.title as string),
      tags: Array.isArray(parsed.data.tags) ? (parsed.data.tags as string[]) : [],
      authorId: req.authUser!.id,
      authorName: req.authUser!.name ?? req.authUser!.id,
      status,
      ...(status === "published" ? { publishedAt: now } : {}),
    });
    res.status(201).json({ success: true, data: blog });
  } catch (error) {
    handleWriteError(error, next, res);
  }
});

// PATCH /api/blogs/:id — only the author can edit or publish their blog.
router.patch("/:id", authenticate, async (req, res, next) => {
  if (!isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "A valid blog ID is required." });
    return;
  }
  const parsed = parseBlogInput(req.body, true);
  if (parsed.error || !parsed.data || Object.keys(parsed.data).length === 0) {
    res.status(400).json({
      success: false,
      message: parsed.error ?? "Provide at least one blog field to update.",
    });
    return;
  }
  try {
    const blog = await Blog.findOne({ _id: req.params.id, authorId: req.authUser!.id });
    if (!blog) {
      const exists = await Blog.exists({ _id: req.params.id });
      res.status(exists ? 403 : 404).json({
        success: false,
        message: exists ? "You cannot edit this blog." : "Blog not found.",
      });
      return;
    }
    Object.assign(blog, parsed.data);
    if (parsed.data.status === "published" && !blog.publishedAt) blog.publishedAt = new Date();
    if (parsed.data.status === "draft") blog.set("publishedAt", undefined);
    await blog.save();
    res.status(200).json({ success: true, data: blog });
  } catch (error) {
    handleWriteError(error, next, res);
  }
});

// DELETE /api/blogs/:id — only the author can delete their blog.
router.delete("/:id", authenticate, async (req, res, next) => {
  if (!isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: "A valid blog ID is required." });
    return;
  }
  try {
    const blog = await Blog.findOne({ _id: req.params.id, authorId: req.authUser!.id });
    if (!blog) {
      const exists = await Blog.exists({ _id: req.params.id });
      res.status(exists ? 403 : 404).json({
        success: false,
        message: exists ? "You cannot delete this blog." : "Blog not found.",
      });
      return;
    }
    await blog.deleteOne();
    res.status(200).json({ success: true, message: "Blog deleted." });
  } catch (error) {
    next(error);
  }
});

export default router;

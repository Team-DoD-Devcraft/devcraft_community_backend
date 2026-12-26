import { Router } from "express";
import { isValidObjectId, Types, type QueryFilter } from "mongoose";
import { authenticate } from "../middleware/authenticate.js";
import { COMMUNITY_TOPICS, Community, type CommunityDocument } from "../models/community.model.js";
import {
  CommunityMessage,
  type CommunityMessageDocument,
} from "../models/communityMessage.model.js";
import {
  allowCommunityMemberBroadcasts,
  broadcastCommunityMessage,
  blockCommunityMemberBroadcasts,
  evictCommunityMemberSockets,
  withCommunityMembershipLock,
} from "../realtime/communitySocket.js";

const router = Router();
const MAX_PAGE_SIZE = 50;

function parsePositiveInteger(value: unknown, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

function parseOptionalText(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function routeParam(value: string | string[] | undefined): string | null {
  return typeof value === "string" && value ? value : null;
}

interface MessageCursor {
  createdAt: Date;
  id: string;
}

function encodeMessageCursor(message: { createdAt: Date; _id: unknown }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: message.createdAt.toISOString(), id: String(message._id) }),
  ).toString("base64url");
}

function decodeMessageCursor(value: unknown): MessageCursor | null {
  if (typeof value !== "string" || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const cursor = decoded as { createdAt?: unknown; id?: unknown };
    if (typeof cursor.createdAt !== "string" || typeof cursor.id !== "string") return null;
    const createdAt = new Date(cursor.createdAt);
    if (
      !Number.isFinite(createdAt.getTime()) ||
      createdAt.toISOString() !== cursor.createdAt ||
      !isValidObjectId(cursor.id)
    ) {
      return null;
    }
    return { createdAt, id: cursor.id };
  } catch {
    return null;
  }
}

function toCommunity(community: CommunityDocument & { _id: unknown }) {
  return {
    _id: String(community._id),
    slug: community.slug,
    name: community.name,
    description: community.description,
    topic: community.topic,
    ownerName: community.ownerName,
    members: community.memberIds.length,
    createdAt: community.createdAt,
    updatedAt: community.updatedAt,
  };
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 90)
    .replace(/-$/g, "");
}

function handleWriteError(
  error: unknown,
  next: (error?: unknown) => void,
  res: import("express").Response,
): void {
  if (error && typeof error === "object" && "code" in error && error.code === 11000) {
    res.status(409).json({ success: false, message: "A community with that name already exists." });
    return;
  }
  next(error);
}

// GET /api/communities?page=1&limit=12&q=react&topic=Web%20Development
router.get("/", async (req, res, next) => {
  try {
    const page = parsePositiveInteger(req.query.page, 1, Number.MAX_SAFE_INTEGER);
    const limit = parsePositiveInteger(req.query.limit, 12, MAX_PAGE_SIZE);
    const query = parseOptionalText(req.query.q, 100);
    const topic = parseOptionalText(req.query.topic, 60);
    if (page === null || limit === null || query === null || topic === null) {
      res
        .status(400)
        .json({ success: false, message: "Invalid pagination, search, or topic filter." });
      return;
    }
    if (topic && !COMMUNITY_TOPICS.includes(topic as (typeof COMMUNITY_TOPICS)[number])) {
      res.status(400).json({ success: false, message: "topic is not supported." });
      return;
    }
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) {
      res.status(400).json({ success: false, message: "page is too large." });
      return;
    }
    const filter: QueryFilter<CommunityDocument> = {};
    if (topic) filter.topic = topic as (typeof COMMUNITY_TOPICS)[number];
    if (query) {
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: escaped, $options: "i" } },
        { description: { $regex: escaped, $options: "i" } },
        { topic: { $regex: escaped, $options: "i" } },
      ];
    }
    const [communities, total] = await Promise.all([
      Community.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      Community.countDocuments(filter),
    ]);
    res.status(200).json({
      success: true,
      data: communities.map((community) =>
        toCommunity(community as CommunityDocument & { _id: unknown }),
      ),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/communities/mine — authenticated membership list.
router.get("/mine", authenticate, async (req, res, next) => {
  try {
    const communities = await Community.find({ memberIds: req.authUser!.id })
      .sort({ updatedAt: -1, _id: -1 })
      .lean();
    res.status(200).json({
      success: true,
      data: communities.map((community) =>
        toCommunity(community as CommunityDocument & { _id: unknown }),
      ),
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/communities — owner identity comes only from the verified token.
router.post("/", authenticate, async (req, res, next) => {
  try {
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ success: false, message: "Request body must be a JSON object." });
      return;
    }
    if (Object.keys(body).some((key) => !["name", "description", "topic"].includes(key))) {
      res.status(400).json({ success: false, message: "Request contains unsupported fields." });
      return;
    }
    const name = parseOptionalText(body.name, 100);
    const description = parseOptionalText(body.description, 1_000);
    const topic =
      typeof body.topic === "string"
        ? COMMUNITY_TOPICS.find((candidate) => candidate === body.topic)
        : undefined;
    if (!name || !description || !topic) {
      res.status(400).json({
        success: false,
        message: "name, description, and a supported topic are required.",
      });
      return;
    }
    const slug = slugify(name);
    if (!slug) {
      res
        .status(400)
        .json({ success: false, message: "Community name must include letters or numbers." });
      return;
    }
    const community = await Community.create({
      slug,
      name,
      description,
      topic,
      ownerId: req.authUser!.id,
      ownerName: req.authUser!.name?.trim() || "Community member",
      memberIds: [req.authUser!.id],
    });
    res.status(201).json({
      success: true,
      data: toCommunity(community as CommunityDocument & { _id: unknown }),
    });
  } catch (error) {
    handleWriteError(error, next, res);
  }
});

// GET /api/communities/:slug — public details.
router.get("/:slug", async (req, res, next) => {
  try {
    const community = await Community.findOne({ slug: req.params.slug }).lean();
    if (!community) {
      res.status(404).json({ success: false, message: "Community not found." });
      return;
    }
    res.status(200).json({
      success: true,
      data: toCommunity(community as CommunityDocument & { _id: unknown }),
    });
  } catch (error) {
    next(error);
  }
});

// PUT/DELETE /api/communities/:id/membership — idempotent membership changes.
router.put("/:id/membership", authenticate, async (req, res, next) => {
  const communityId = routeParam(req.params.id);
  if (!communityId || !isValidObjectId(communityId)) {
    res.status(400).json({ success: false, message: "Invalid community ID." });
    return;
  }
  try {
    const userId = req.authUser!.id;
    await withCommunityMembershipLock(communityId, userId, async () => {
      const community = await Community.findByIdAndUpdate(
        communityId,
        { $addToSet: { memberIds: userId } },
        { new: true },
      ).lean();
      if (!community) {
        res.status(404).json({ success: false, message: "Community not found." });
        return;
      }
      allowCommunityMemberBroadcasts(communityId, userId);
      res.status(200).json({
        success: true,
        data: toCommunity(community as CommunityDocument & { _id: unknown }),
      });
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id/membership", authenticate, async (req, res, next) => {
  const communityId = routeParam(req.params.id);
  if (!communityId || !isValidObjectId(communityId)) {
    res.status(400).json({ success: false, message: "Invalid community ID." });
    return;
  }
  try {
    const userId = req.authUser!.id;
    await withCommunityMembershipLock(communityId, userId, async () => {
      blockCommunityMemberBroadcasts(communityId, userId);
      let community: (CommunityDocument & { _id: unknown }) | null;
      try {
        community = (await Community.findByIdAndUpdate(
          communityId,
          { $pull: { memberIds: userId } },
          { new: true },
        ).lean()) as (CommunityDocument & { _id: unknown }) | null;
      } catch (error) {
        allowCommunityMemberBroadcasts(communityId, userId);
        throw error;
      }
      if (!community) {
        allowCommunityMemberBroadcasts(communityId, userId);
        res.status(404).json({ success: false, message: "Community not found." });
        return;
      }
      // Keep the broadcast block if eviction fails: the database membership is
      // already gone, so those sockets must not receive later Community events.
      await evictCommunityMemberSockets(communityId, userId);
      allowCommunityMemberBroadcasts(communityId, userId);
      res.status(200).json({
        success: true,
        data: toCommunity(community as CommunityDocument & { _id: unknown }),
      });
    });
  } catch (error) {
    next(error);
  }
});

async function requireMembership(communityId: string, userId: string) {
  return Community.exists({ _id: communityId, memberIds: userId });
}

// GET /api/communities/:id/messages?limit=50&before=<opaque-cursor>
router.get("/:id/messages", authenticate, async (req, res, next) => {
  const communityId = routeParam(req.params.id);
  if (!communityId || !isValidObjectId(communityId)) {
    res.status(400).json({ success: false, message: "Invalid community ID." });
    return;
  }
  try {
    const userId = req.authUser!.id;
    await withCommunityMembershipLock(communityId, userId, async () => {
      if (!(await requireMembership(communityId, userId))) {
        res
          .status(403)
          .json({ success: false, message: "Join this community to view its messages." });
        return;
      }
      const limit = parsePositiveInteger(req.query.limit, MAX_PAGE_SIZE, MAX_PAGE_SIZE);
      const cursor = req.query.before === undefined ? null : decodeMessageCursor(req.query.before);
      if (limit === null) {
        res.status(400).json({
          success: false,
          message: "limit must be a positive integer no greater than 50.",
        });
        return;
      }
      if (req.query.before !== undefined && !cursor) {
        res.status(400).json({ success: false, message: "before must be a valid message cursor." });
        return;
      }
      const filter: Record<string, unknown> = { communityId: new Types.ObjectId(communityId) };
      if (cursor) {
        filter.$or = [
          { createdAt: { $lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, _id: { $lt: new Types.ObjectId(cursor.id) } },
        ];
      }
      const fetched = await CommunityMessage.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean();
      const hasMore = fetched.length > limit;
      const newestFirst = fetched.slice(0, limit);
      const oldestMessage = newestFirst.at(-1);
      const nextCursor = hasMore && oldestMessage ? encodeMessageCursor(oldestMessage) : null;
      res.status(200).json({
        success: true,
        data: newestFirst.reverse(),
        pagination: { limit, hasMore, nextCursor },
      });
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/communities/:id/messages
router.post("/:id/messages", authenticate, async (req, res, next) => {
  const communityId = routeParam(req.params.id);
  if (!communityId || !isValidObjectId(communityId)) {
    res.status(400).json({ success: false, message: "Invalid community ID." });
    return;
  }
  try {
    const userId = req.authUser!.id;
    await withCommunityMembershipLock(communityId, userId, async () => {
      if (!(await requireMembership(communityId, userId))) {
        res.status(403).json({ success: false, message: "Join this community to send messages." });
        return;
      }
      const body = req.body as Record<string, unknown>;
      const message = parseOptionalText(body?.body, 500);
      if (!message) {
        res.status(400).json({ success: false, message: "body must contain 1 to 500 characters." });
        return;
      }
      const created = await CommunityMessage.create({
        communityId: new Types.ObjectId(communityId),
        authorId: userId,
        authorName: req.authUser!.name?.trim() || "Community member",
        body: message,
      });
      broadcastCommunityMessage(communityId, created);
      res.status(201).json({ success: true, data: created as CommunityMessageDocument });
    });
  } catch (error) {
    next(error);
  }
});

export default router;

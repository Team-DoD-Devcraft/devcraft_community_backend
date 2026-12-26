import type { Server as HttpServer } from "node:http";
import { isValidObjectId, Types } from "mongoose";
import { Server, type Socket } from "socket.io";
import {
  AuthenticationConfigurationError,
  verifyAccessToken,
  type AuthenticatedUser,
} from "../middleware/authenticate.js";
import { Community } from "../models/community.model.js";
import { CommunityMessage } from "../models/communityMessage.model.js";
import { config } from "../config/env.js";

interface CommunitySocketData {
  user: AuthenticatedUser;
}

type AckResult =
  | { ok: true; data: { message?: unknown } }
  | { ok: false; error: { code: string; message: string } };

type Ack = (result: AckResult) => void;

type CommunitySocket = Socket<
  Record<string, (...args: never[]) => void>,
  Record<string, (...args: never[]) => void>,
  Record<string, never>,
  CommunitySocketData
>;

const roomFor = (communityId: string) => `community:${communityId}`;
const userRoomFor = (userId: string) => `community-user:${userId}`;
const rateWindows = new Map<string, { startedAt: number; count: number }>();
const rateWindowCleanupIntervalMs = 10_000;
const membershipLocks = new Map<string, Promise<void>>();
const blockedBroadcastUsers = new Map<string, Set<string>>();
let activeIo: Server | null = null;
let nextRateWindowCleanupAt = 0;

export async function withCommunityMembershipLock<T>(
  communityId: string,
  userId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = `${communityId}:${userId}`;
  const previous = membershipLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => current);
  membershipLocks.set(key, queued);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (membershipLocks.get(key) === queued) membershipLocks.delete(key);
  }
}

export async function evictCommunityMemberSockets(
  communityId: string,
  userId: string,
): Promise<void> {
  if (!activeIo) return;
  await activeIo.in(userRoomFor(userId)).socketsLeave(roomFor(communityId));
}

export function blockCommunityMemberBroadcasts(communityId: string, userId: string): void {
  const users = blockedBroadcastUsers.get(communityId) ?? new Set<string>();
  users.add(userId);
  blockedBroadcastUsers.set(communityId, users);
}

export function allowCommunityMemberBroadcasts(communityId: string, userId: string): void {
  const users = blockedBroadcastUsers.get(communityId);
  if (!users) return;
  users.delete(userId);
  if (users.size === 0) blockedBroadcastUsers.delete(communityId);
}

function emitCommunityMessage(io: Server, communityId: string, message: unknown): void {
  const blockedUsers = blockedBroadcastUsers.get(communityId);
  const room = io.to(roomFor(communityId));
  const broadcast = blockedUsers?.size ? room.except([...blockedUsers].map(userRoomFor)) : room;
  broadcast.emit("community:message:new", message);
}

export function broadcastCommunityMessage(communityId: string, message: unknown): void {
  if (!activeIo) return;
  emitCommunityMessage(activeIo, communityId, message);
}

function limited(key: string, maximum: number, windowMs: number): boolean {
  const now = Date.now();
  if (now >= nextRateWindowCleanupAt) {
    for (const [expiredKey, window] of rateWindows) {
      if (now - window.startedAt >= windowMs) rateWindows.delete(expiredKey);
    }
    nextRateWindowCleanupAt = now + rateWindowCleanupIntervalMs;
  }
  const current = rateWindows.get(key);
  if (!current || now - current.startedAt >= windowMs) {
    rateWindows.set(key, { startedAt: now, count: 1 });
    return false;
  }
  current.count += 1;
  return current.count > maximum;
}

function respond(ack: Ack | undefined, result: AckResult): void {
  if (typeof ack === "function") ack(result);
}

function fail(ack: Ack | undefined, code: string, message: string): void {
  respond(ack, { ok: false, error: { code, message } });
}

function parseCommunityId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const id = (payload as { communityId?: unknown }).communityId;
  return typeof id === "string" && isValidObjectId(id) ? new Types.ObjectId(id).toString() : null;
}

async function authorizeMembership(
  communityId: string,
  userId: string,
): Promise<"ok" | "missing" | "forbidden"> {
  if (!(await Community.exists({ _id: communityId }))) return "missing";
  return (await Community.exists({ _id: communityId, memberIds: userId })) ? "ok" : "forbidden";
}

function socketUser(socket: CommunitySocket): AuthenticatedUser {
  return socket.data.user;
}

export function createCommunitySocketServer(httpServer: HttpServer): Server {
  const io = new Server(httpServer, { cors: { origin: config.frontendOrigins } });
  activeIo = io;

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || !token) {
      next(new Error("Unauthorized"));
      return;
    }
    try {
      const user = verifyAccessToken(token);
      if (!user) {
        next(new Error("Unauthorized"));
        return;
      }
      (socket.data as CommunitySocketData).user = user;
      next();
    } catch (error) {
      if (error instanceof AuthenticationConfigurationError) {
        next(new Error("Authentication unavailable"));
        return;
      }
      next(new Error("Unauthorized"));
    }
  });

  io.on("connection", (rawSocket) => {
    const socket = rawSocket as CommunitySocket;
    const user = socketUser(socket);
    void socket.join(userRoomFor(user.id));

    socket.on("community:join", async (payload: unknown, ack?: Ack) => {
      if (limited(`join:${user.id}`, 30, 10_000))
        return fail(ack, "RATE_LIMITED", "Too many room requests.");
      const communityId = parseCommunityId(payload);
      if (!communityId) return fail(ack, "INVALID_ARGUMENT", "A valid communityId is required.");
      try {
        await withCommunityMembershipLock(communityId, user.id, async () => {
          const access = await authorizeMembership(communityId, user.id);
          if (access === "missing") return fail(ack, "NOT_FOUND", "Community not found.");
          if (access === "forbidden")
            return fail(ack, "FORBIDDEN", "You are not a member of this community.");
          await socket.join(roomFor(communityId));
          respond(ack, { ok: true, data: {} });
        });
      } catch {
        fail(ack, "INTERNAL", "The room could not be joined.");
      }
    });

    socket.on("community:leave", async (payload: unknown, ack?: Ack) => {
      const communityId = parseCommunityId(payload);
      if (!communityId) return fail(ack, "INVALID_ARGUMENT", "A valid communityId is required.");
      try {
        await socket.leave(roomFor(communityId));
        respond(ack, { ok: true, data: {} });
      } catch {
        fail(ack, "INTERNAL", "The room could not be left.");
      }
    });

    socket.on("community:message:send", async (payload: unknown, ack?: Ack) => {
      if (limited(`send:${user.id}`, 10, 10_000))
        return fail(ack, "RATE_LIMITED", "Please wait before sending another message.");
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return fail(ack, "INVALID_ARGUMENT", "A message payload is required.");
      }
      const input = payload as {
        communityId?: unknown;
        clientMessageId?: unknown;
        body?: unknown;
      };
      const communityId =
        typeof input.communityId === "string" && isValidObjectId(input.communityId)
          ? new Types.ObjectId(input.communityId).toString()
          : null;
      if (!communityId) return fail(ack, "INVALID_ARGUMENT", "A valid communityId is required.");
      if (
        typeof input.clientMessageId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(input.clientMessageId)
      ) {
        return fail(ack, "INVALID_ARGUMENT", "clientMessageId must be 1 to 128 safe characters.");
      }
      const clientMessageId = input.clientMessageId;
      if (typeof input.body !== "string")
        return fail(ack, "INVALID_ARGUMENT", "body must be a string.");
      const body = input.body.trim();
      if (!body || body.length > 500)
        return fail(ack, "INVALID_ARGUMENT", "body must contain 1 to 500 characters.");

      try {
        await withCommunityMembershipLock(communityId, user.id, async () => {
          const access = await authorizeMembership(communityId, user.id);
          if (access === "missing") return fail(ack, "NOT_FOUND", "Community not found.");
          if (access === "forbidden")
            return fail(ack, "FORBIDDEN", "You are not a member of this community.");
          const existing = await CommunityMessage.findOne({
            communityId,
            authorId: user.id,
            clientMessageId,
          }).lean();
          if (existing) {
            respond(ack, { ok: true, data: { message: existing } });
            return;
          }
          let message;
          try {
            message = await CommunityMessage.create({
              communityId: new Types.ObjectId(communityId),
              authorId: user.id,
              authorName: user.name?.trim() || "Community member",
              clientMessageId,
              body,
            });
          } catch (error) {
            if (!(error && typeof error === "object" && "code" in error && error.code === 11000))
              throw error;
            const duplicate = await CommunityMessage.findOne({
              communityId,
              authorId: user.id,
              clientMessageId,
            }).lean();
            if (!duplicate) throw error;
            respond(ack, { ok: true, data: { message: duplicate } });
            return;
          }
          emitCommunityMessage(io, communityId, message);
          respond(ack, { ok: true, data: { message } });
        });
      } catch {
        fail(ack, "INTERNAL", "The message could not be sent.");
      }
    });
  });

  return io;
}

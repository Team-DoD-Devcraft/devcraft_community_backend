import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import WebSocket from "ws";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { communityModel, messageModel } = vi.hoisted(() => ({
  communityModel: { exists: vi.fn(), findByIdAndUpdate: vi.fn() },
  messageModel: { findOne: vi.fn(), create: vi.fn() },
}));

vi.mock("../src/models/community.model.js", () => ({ Community: communityModel }));
vi.mock("../src/models/communityMessage.model.js", () => ({ CommunityMessage: messageModel }));

const issuer = "https://auth.devcraft.test";
const audience = "community-api";
const communityId = "665000000000000000000001";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/devcraft_community_test";
process.env.AUTH_JWT_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
process.env.AUTH_JWT_ISSUER = issuer;
process.env.AUTH_JWT_AUDIENCE = audience;

const { createCommunitySocketServer, withCommunityMembershipLock } =
  await import("../src/realtime/communitySocket.js");
const { default: app } = await import("../src/app.js");

function token(
  sub = `member-${crypto.randomUUID()}`,
  overrides: Record<string, unknown> = {},
  key = privateKey,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      iss: issuer,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 300,
      name: "Verified Member",
      ...overrides,
    }),
  ).toString("base64url");
  const content = `${header}.${payload}`;
  return `${content}.${sign("RSA-SHA256", Buffer.from(content), key).toString("base64url")}`;
}

function waitForMessage(socket: WebSocket, predicate: (value: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Socket message timed out.")), 2_000);
    const onMessage = (data: WebSocket.RawData) => {
      const value = data.toString();
      if (value === "2") {
        socket.send("3");
        return;
      }
      if (!predicate(value)) return;
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(value);
    };
    socket.on("message", onMessage);
  });
}

async function connectSocket(
  port: number,
  accessToken?: string,
): Promise<{ socket: WebSocket; connected: boolean }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
  const engineOpen = waitForMessage(socket, (value) => value.startsWith("0"));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  await engineOpen;
  socket.send(`40${JSON.stringify(accessToken ? { token: accessToken } : {})}`);
  try {
    const result = await waitForMessage(
      socket,
      (value) => value.startsWith("40") || value.startsWith("44"),
    );
    return { socket, connected: result.startsWith("40") };
  } catch {
    return { socket, connected: false };
  }
}

function emitWithAck(
  socket: WebSocket,
  event: string,
  payload: unknown,
  id: number,
): Promise<Record<string, unknown>> {
  socket.send(`42${id}${JSON.stringify([event, payload])}`);
  return waitForMessage(socket, (value) => value.startsWith(`43${id}`)).then(
    (value) => (JSON.parse(value.slice(`43${id}`.length)) as Record<string, unknown>[])[0]!,
  );
}

function emitWithoutAck(socket: WebSocket, event: string, payload: unknown): void {
  socket.send(`42${JSON.stringify([event, payload])}`);
}

describe("Community Socket.IO", () => {
  let server: ReturnType<typeof createServer>;
  let io: ReturnType<typeof createCommunitySocketServer>;
  let port: number;
  const revokedUsers = new Set<string>();
  const sockets = new Set<WebSocket>();

  beforeEach(async () => {
    communityModel.exists.mockReset();
    communityModel.findByIdAndUpdate.mockReset();
    messageModel.findOne.mockReset();
    messageModel.create.mockReset();
    revokedUsers.clear();
    communityModel.exists.mockImplementation(
      async (query: Record<string, unknown>) =>
        !("memberIds" in query) ||
        (typeof query.memberIds === "string" &&
          query.memberIds.startsWith("member-member") &&
          !revokedUsers.has(query.memberIds)),
    );
    communityModel.findByIdAndUpdate.mockImplementation(
      (_id: string, update: Record<string, unknown>) => ({
        lean: async () => {
          const pull = update.$pull as { memberIds?: string } | undefined;
          if (pull?.memberIds) revokedUsers.add(pull.memberIds);
          const add = update.$addToSet as { memberIds?: string } | undefined;
          if (add?.memberIds) revokedUsers.delete(add.memberIds);
          return {
            _id: communityId,
            slug: "chat",
            name: "Chat",
            description: "chat",
            topic: "Web Development",
            ownerName: "Owner",
            memberIds: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        },
      }),
    );
    messageModel.findOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    messageModel.create.mockImplementation(async (document: Record<string, unknown>) => ({
      _id: "665000000000000000000099",
      ...document,
      createdAt: new Date("2025-01-01T00:00:00Z"),
    }));
    server = createServer();
    io = createCommunitySocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const socket of sockets) socket.close();
    sockets.clear();
    await new Promise<void>((resolve) => io.close(() => resolve()));
  });

  async function open(accessToken?: string) {
    const result = await connectSocket(port, accessToken);
    sockets.add(result.socket);
    return result;
  }

  it("accepts a valid Central Auth JWT", async () => {
    const result = await open(token("member-member"));
    expect(result.connected).toBe(true);
    result.socket.close();
  });

  it("handles join, send, and leave events without acknowledgement callbacks", async () => {
    const member = await open(token("member-member"));
    emitWithoutAck(member.socket, "community:join", { communityId: "invalid" });
    emitWithoutAck(member.socket, "community:message:send", {
      communityId,
      clientMessageId: "invalid-fire-and-forget",
      body: " ",
    });
    emitWithoutAck(member.socket, "community:join", { communityId });
    await vi.waitFor(async () => {
      expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(1);
    });

    emitWithoutAck(member.socket, "community:message:send", {
      communityId,
      clientMessageId: "fire-and-forget",
      body: "hello",
    });
    await vi.waitFor(() => expect(messageModel.create).toHaveBeenCalledOnce());

    emitWithoutAck(member.socket, "community:leave", { communityId });
    await vi.waitFor(async () => {
      expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(0);
    });
  });

  it("waits for room leave to complete before acknowledging success", async () => {
    const member = await open(token("member-member"));
    await emitWithAck(member.socket, "community:join", { communityId }, 101);
    const serverSocket = [...io.of("/").sockets.values()].find((candidate) =>
      candidate.rooms.has("community-user:member-member"),
    );
    expect(serverSocket).toBeDefined();
    const originalLeave = serverSocket!.leave.bind(serverSocket!);
    let releaseLeave!: () => void;
    const leaveBlocked = new Promise<void>((resolve) => {
      releaseLeave = resolve;
    });
    let reportStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    vi.spyOn(serverSocket!, "leave").mockImplementation(async (room) => {
      reportStarted();
      await leaveBlocked;
      await originalLeave(room);
    });

    let ackReceived = false;
    const leaveAck = emitWithAck(member.socket, "community:leave", { communityId }, 102).then(
      (ack) => {
        ackReceived = true;
        return ack;
      },
    );
    await started;
    expect(ackReceived).toBe(false);
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(1);
    releaseLeave();
    expect(await leaveAck).toMatchObject({ ok: true, data: {} });
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(0);
  });

  it("reports a room leave failure without acknowledging success", async () => {
    const member = await open(token("member-member"));
    await emitWithAck(member.socket, "community:join", { communityId }, 103);
    const serverSocket = [...io.of("/").sockets.values()].find((candidate) =>
      candidate.rooms.has("community-user:member-member"),
    );
    expect(serverSocket).toBeDefined();
    vi.spyOn(serverSocket!, "leave").mockRejectedValue(new Error("adapter leave failed"));

    const ack = await emitWithAck(member.socket, "community:leave", { communityId }, 104);
    expect(ack).toMatchObject({
      ok: false,
      error: { code: "INTERNAL", message: "The room could not be left." },
    });
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(1);
  });

  it("releases a Community membership lock after an operation fails", async () => {
    let releaseOperation!: () => void;
    const operationBlocked = new Promise<void>((resolve) => {
      releaseOperation = resolve;
    });
    let reportStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    const failingOperation = withCommunityMembershipLock(
      communityId,
      "lock-release-user",
      async () => {
        reportStarted();
        await operationBlocked;
        throw new Error("simulated operation failure");
      },
    );
    await started;

    let subsequentOperationRan = false;
    const subsequentOperation = withCommunityMembershipLock(
      communityId,
      "lock-release-user",
      async () => {
        subsequentOperationRan = true;
        return "completed";
      },
    );
    expect(subsequentOperationRan).toBe(false);
    releaseOperation();

    await expect(failingOperation).rejects.toThrow("simulated operation failure");
    await expect(subsequentOperation).resolves.toBe("completed");
    expect(subsequentOperationRan).toBe(true);
  });

  it.each([
    ["missing token", undefined],
    ["malformed token", "not.a.jwt"],
    ["expired token", token("member-member", { exp: 1 })],
    ["invalid signature", token("member-member", {}, otherKeys.privateKey)],
    ["wrong issuer", token("member-member", { iss: "https://invalid.example" })],
    ["wrong audience", token("member-member", { aud: "other-service" })],
  ])("rejects %s", async (_label, accessToken) => {
    const result = await open(accessToken);
    expect(result.connected).toBe(false);
    result.socket.close();
  });

  it("allows an active member to join and rejects a non-member", async () => {
    const member = await open(token("member-member"));
    const joined = await emitWithAck(member.socket, "community:join", { communityId }, 1);
    expect(joined).toMatchObject({ ok: true });
    const outsider = await open(token("outsider"));
    const denied = await emitWithAck(outsider.socket, "community:join", { communityId }, 2);
    expect(denied).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  });

  it("rejects invalid and nonexistent Community IDs", async () => {
    const member = await open(token("member-member"));
    const invalid = await emitWithAck(member.socket, "community:join", { communityId: "bad" }, 3);
    expect(invalid).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    communityModel.exists.mockResolvedValue(false);
    const missing = await emitWithAck(member.socket, "community:join", { communityId }, 4);
    expect(missing).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("validates message content and membership", async () => {
    const member = await open(token("member-member"));
    const empty = await emitWithAck(
      member.socket,
      "community:message:send",
      { communityId, clientMessageId: "m1", body: "  " },
      5,
    );
    const long = await emitWithAck(
      member.socket,
      "community:message:send",
      { communityId, clientMessageId: "m2", body: "x".repeat(501) },
      6,
    );
    expect(empty).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    expect(long).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    const outsider = await open(token("outsider"));
    const denied = await emitWithAck(
      outsider.socket,
      "community:message:send",
      { communityId, clientMessageId: "m3", body: "hello" },
      7,
    );
    expect(denied).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(messageModel.create).not.toHaveBeenCalled();
  });

  it("persists before broadcasting and derives sender identity from the JWT", async () => {
    const member = await open(token("member-member"));
    await emitWithAck(member.socket, "community:join", { communityId }, 70);
    const sequence: string[] = [];
    messageModel.create.mockImplementationOnce(async (document: Record<string, unknown>) => {
      sequence.push("persisted");
      return { _id: "665000000000000000000099", ...document };
    });
    const broadcast = waitForMessage(member.socket, (value) =>
      value.startsWith('42["community:message:new"'),
    );
    const ack = await emitWithAck(
      member.socket,
      "community:message:send",
      {
        communityId,
        clientMessageId: "message-1",
        body: " hello ",
        authorId: "forged",
        authorName: "Forged",
      },
      8,
    );
    const event = await broadcast;
    sequence.push("broadcast");
    expect(sequence).toEqual(["persisted", "broadcast"]);
    expect(ack).toMatchObject({ ok: true });
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        authorId: "member-member",
        authorName: "Verified Member",
        body: "hello",
        clientMessageId: "message-1",
      }),
    );
    expect(event).toContain("community:message:new");
  });

  it("does not broadcast if persistence fails", async () => {
    const member = await open(token("member-member"));
    messageModel.create.mockRejectedValueOnce(new Error("database details"));
    const ack = await emitWithAck(
      member.socket,
      "community:message:send",
      { communityId, clientMessageId: "message-fail", body: "hello" },
      9,
    );
    expect(ack).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    expect(messageModel.create).toHaveBeenCalledOnce();
  });

  it("returns the persisted message for duplicate clientMessageId without creating or broadcasting again", async () => {
    const member = await open(token("member-member"));
    const saved = { _id: "665000000000000000000099", body: "hello", authorId: "member-member" };
    messageModel.findOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(saved) });
    const ack = await emitWithAck(
      member.socket,
      "community:message:send",
      { communityId, clientMessageId: "same-id", body: "hello" },
      10,
    );
    expect(ack).toMatchObject({ ok: true, data: { message: saved } });
    expect(messageModel.create).not.toHaveBeenCalled();
  });

  it("rate limits sends per verified user", async () => {
    const member = await open(token("member-member"));
    let last: Record<string, unknown> = {};
    for (let index = 0; index < 11; index += 1) {
      last = await emitWithAck(
        member.socket,
        "community:message:send",
        {
          communityId,
          clientMessageId: `rate-${index}`,
          body: "hello",
        },
        20 + index,
      );
    }
    expect(last).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
  });

  it("REST leave evicts every user connection from only that Community and blocks rejoin/send", async () => {
    const userId = `member-member-${crypto.randomUUID()}`;
    const first = await open(token(userId));
    const second = await open(token(userId));
    await emitWithAck(first.socket, "community:join", { communityId }, 80);
    await emitWithAck(second.socket, "community:join", { communityId }, 81);
    const otherCommunityId = "665000000000000000000002";
    await emitWithAck(first.socket, "community:join", { communityId: otherCommunityId }, 82);
    const response = await request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token(userId)}`);
    expect(response.status).toBe(200);
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(0);
    expect(await io.in(`community:${otherCommunityId}`).allSockets()).toHaveLength(1);
    const rejoin = await emitWithAck(first.socket, "community:join", { communityId }, 83);
    expect(rejoin).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    const send = await emitWithAck(
      first.socket,
      "community:message:send",
      { communityId, clientMessageId: "after-leave", body: "no" },
      84,
    );
    expect(send).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  });

  it("does not evict sockets when REST membership removal fails", async () => {
    const member = await open(token("member-member"));
    await emitWithAck(member.socket, "community:join", { communityId }, 85);
    communityModel.findByIdAndUpdate.mockReturnValue({
      lean: async () => {
        throw new Error("db failure");
      },
    });
    const response = await request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token("member-member")}`);
    expect(response.status).toBe(500);
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(1);
  });

  it("does not report REST leave success or deliver Community messages when socket eviction fails", async () => {
    const userId = `member-member-eviction-${crypto.randomUUID()}`;
    const otherCommunityId = "665000000000000000000002";
    const member = await open(token(userId));
    const sender = await open(token(`member-member-sender-${crypto.randomUUID()}`));
    await emitWithAck(member.socket, "community:join", { communityId }, 105);
    await emitWithAck(member.socket, "community:join", { communityId: otherCommunityId }, 106);
    await emitWithAck(sender.socket, "community:join", { communityId }, 107);

    const adapter = io.of("/").adapter;
    const originalDel = adapter.del.bind(adapter);
    const failedRoom = `community:${communityId}`;
    const delSpy = vi.spyOn(adapter, "del").mockImplementation((socketId, room) => {
      if (room === failedRoom) throw new Error("simulated room eviction failure");
      return originalDel(socketId, room);
    });
    const response = await request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token(userId)}`);
    expect(response.status).toBe(500);
    expect(await io.in(failedRoom).allSockets()).toHaveLength(2);
    delSpy.mockRestore();

    const targetRoomDelivery = waitForMessage(member.socket, (value) =>
      value.includes("target-room-after-eviction-error"),
    );
    const sendAck = await emitWithAck(
      sender.socket,
      "community:message:send",
      {
        communityId,
        clientMessageId: "after-eviction-error",
        body: "target-room-after-eviction-error",
      },
      108,
    );
    expect(sendAck).toMatchObject({ ok: true });
    await expect(targetRoomDelivery).rejects.toThrow("Socket message timed out.");

    const otherRoomDelivery = waitForMessage(member.socket, (value) =>
      value.includes("other-room-after-eviction-error"),
    );
    const otherRoomAck = await emitWithAck(
      sender.socket,
      "community:message:send",
      {
        communityId: otherCommunityId,
        clientMessageId: "other-room-after-eviction-error",
        body: "other-room-after-eviction-error",
      },
      109,
    );
    expect(otherRoomAck).toMatchObject({ ok: true });
    expect(await otherRoomDelivery).toContain("other-room-after-eviction-error");

    const rejoined = await request(app)
      .put(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token(userId)}`);
    expect(rejoined.status).toBe(200);
    const deliveryAfterRejoin = waitForMessage(member.socket, (value) =>
      value.includes("target-room-after-rejoin"),
    );
    const rejoinMessageAck = await emitWithAck(
      sender.socket,
      "community:message:send",
      {
        communityId,
        clientMessageId: "target-room-after-rejoin",
        body: "target-room-after-rejoin",
      },
      110,
    );
    expect(rejoinMessageAck).toMatchObject({ ok: true });
    expect(await deliveryAfterRejoin).toContain("target-room-after-rejoin");
  });

  it("keeps other Community room delivery after membership is removed", async () => {
    const member = await open(token("member-member"));
    const otherCommunityId = "665000000000000000000002";
    await emitWithAck(member.socket, "community:join", { communityId }, 86);
    await emitWithAck(member.socket, "community:join", { communityId: otherCommunityId }, 87);
    await request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token("member-member")}`);
    const received = waitForMessage(member.socket, (value) => value.includes("other-room-message"));
    io.to(`community:${otherCommunityId}`).emit("community:message:new", {
      body: "other-room-message",
    });
    expect(await received).toContain("other-room-message");
  });

  it("delivers a new broadcast to a remaining member but not to the user evicted by REST leave", async () => {
    const userA = `member-member-a-${crypto.randomUUID()}`;
    const userB = `member-member-b-${crypto.randomUUID()}`;
    const a = await open(token(userA));
    const b = await open(token(userB));
    await emitWithAck(a.socket, "community:join", { communityId }, 90);
    await emitWithAck(b.socket, "community:join", { communityId }, 91);
    const response = await request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token(userA)}`);
    expect(response.status).toBe(200);

    const bReceives = waitForMessage(b.socket, (value) => value.includes("after-eviction"));
    const aReceives = waitForMessage(a.socket, (value) => value.includes("after-eviction"));
    const message = { body: "after-eviction" };
    io.to(`community:${communityId}`).emit("community:message:new", message);
    expect(await bReceives).toContain("after-eviction");
    await expect(aReceives).rejects.toThrow("Socket message timed out.");
  });

  it("broadcasts REST-created messages to authorized sockets only", async () => {
    const memberId = `member-member-rest-${crypto.randomUUID()}`;
    const outsiderId = `outsider-rest-${crypto.randomUUID()}`;
    const member = await open(token(memberId));
    const outsider = await open(token(outsiderId));
    const memberJoin = await emitWithAck(member.socket, "community:join", { communityId }, 111);
    const outsiderJoin = await emitWithAck(
      outsider.socket,
      "community:join",
      { communityId },
      112,
    );
    expect(memberJoin).toMatchObject({ ok: true });
    expect(outsiderJoin).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    const message = {
      _id: "665000000000000000000123",
      communityId,
      authorId: memberId,
      authorName: "Verified Member",
      body: "created through the REST API",
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    };
    messageModel.create.mockResolvedValueOnce(message);

    const authorizedDelivery = waitForMessage(member.socket, (value) =>
      value.includes(message.body),
    );
    const unauthorizedDelivery = waitForMessage(outsider.socket, (value) =>
      value.includes(message.body),
    );
    const response = await request(app)
      .post(`/api/communities/${communityId}/messages`)
      .set("Authorization", `Bearer ${token(memberId)}`)
      .send({ body: message.body });

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ _id: message._id, body: message.body });
    expect(JSON.parse((await authorizedDelivery).slice(2))).toMatchObject([
      "community:message:new",
      { _id: message._id, body: message.body },
    ]);
    await expect(unauthorizedDelivery).rejects.toThrow("Socket message timed out.");
  });

  it("serializes a concurrent leave ahead of a queued send", async () => {
    const userId = `member-member-race-${crypto.randomUUID()}`;
    const member = await open(token(userId));
    await emitWithAck(member.socket, "community:join", { communityId }, 92);
    let finishRemoval!: () => void;
    const removalBlocked = new Promise<void>((resolve) => {
      finishRemoval = resolve;
    });
    let removalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      removalStarted = resolve;
    });
    communityModel.findByIdAndUpdate.mockImplementationOnce(
      (_id: string, update: Record<string, unknown>) => ({
        lean: async () => {
          removalStarted();
          await removalBlocked;
          const pull = update.$pull as { memberIds?: string } | undefined;
          if (pull?.memberIds) revokedUsers.add(pull.memberIds);
          return {
            _id: communityId,
            slug: "chat",
            name: "Chat",
            description: "chat",
            topic: "Web Development",
            ownerName: "Owner",
            memberIds: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        },
      }),
    );
    const leave = request(app)
      .delete(`/api/communities/${communityId}/membership`)
      .set("Authorization", `Bearer ${token(userId)}`)
      .then((response) => response);
    await started;
    const serverSocket = [...io.of("/").sockets.values()][0];
    if (!serverSocket) throw new Error("Expected the connected Community socket.");
    let reportSendReachedServer!: () => void;
    const sendReachedServer = new Promise<void>((resolve) => {
      reportSendReachedServer = resolve;
    });
    serverSocket.onAny((event) => {
      if (event === "community:message:send") reportSendReachedServer();
    });
    const send = emitWithAck(
      member.socket,
      "community:message:send",
      { communityId, clientMessageId: "racing-message", body: "must not persist" },
      93,
    );
    await sendReachedServer;
    expect(messageModel.findOne).not.toHaveBeenCalled();
    finishRemoval();
    const [leaveResponse, sendAck] = await Promise.all([leave, send]);
    expect(leaveResponse.status).toBe(200);
    expect(sendAck).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(revokedUsers.has(userId)).toBe(true);
    expect(messageModel.create).not.toHaveBeenCalled();
    expect(await io.in(`community:${communityId}`).allSockets()).toHaveLength(0);
  });
});

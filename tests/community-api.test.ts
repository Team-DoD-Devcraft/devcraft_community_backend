import { createServer, type IncomingMessage, type Server } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { communityModel, messageModel, blogModel, interactionModel } = vi.hoisted(() => ({
  communityModel: {
    find: vi.fn(),
    countDocuments: vi.fn(),
    findOne: vi.fn(),
    findByIdAndUpdate: vi.fn(),
    exists: vi.fn(),
    create: vi.fn(),
  },
  messageModel: { find: vi.fn(), countDocuments: vi.fn(), create: vi.fn() },
  blogModel: {
    find: vi.fn(),
    countDocuments: vi.fn(),
    findOne: vi.fn(),
    exists: vi.fn(),
    create: vi.fn(),
  },
  interactionModel: { findOne: vi.fn(), updateOne: vi.fn(), countDocuments: vi.fn() },
}));

vi.mock("../src/models/community.model.js", () => ({
  COMMUNITY_TOPICS: [
    "Web Development",
    "AI & Machine Learning",
    "Career Growth",
    "Open Source",
    "Mobile Development",
  ],
  Community: communityModel,
}));
vi.mock("../src/models/communityMessage.model.js", () => ({ CommunityMessage: messageModel }));
vi.mock("../src/models/blog.model.js", () => ({ Blog: blogModel }));
vi.mock("../src/models/blogInteraction.model.js", () => ({ BlogInteraction: interactionModel }));

const issuer = "https://auth.devcraft.test";
const audience = "community-api";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/devcraft_community_test";
process.env.FRONTEND_URL = "http://localhost:5173";
process.env.AUTH_JWT_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
process.env.AUTH_JWT_ISSUER = issuer;
process.env.AUTH_JWT_AUDIENCE = audience;

const { default: app } = await import("../src/app.js");

async function startApiServer(): Promise<Server> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function waitForApiRequest(server: Server, method: string, path: string): Promise<void> {
  return new Promise((resolve) => {
    const listener = (requestMessage: IncomingMessage) => {
      const originalUrl = (requestMessage as IncomingMessage & { originalUrl?: string })
        .originalUrl;
      if (requestMessage.method !== method || originalUrl !== path) return;
      server.off("request", listener);
      resolve();
    };
    server.on("request", listener);
  });
}

async function closeApiServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server.closeAllConnections();
  await closed;
}

function query(result: unknown) {
  const chain = {
    sort: vi.fn(),
    skip: vi.fn(),
    limit: vi.fn(),
    lean: vi.fn().mockResolvedValue(result),
  };
  chain.sort.mockReturnValue(chain);
  chain.skip.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  return chain;
}

function token(claimOverrides: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: "member-42",
      iss: issuer,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 300,
      name: "Ada Member",
      ...claimOverrides,
    }),
  ).toString("base64url");
  const content = `${header}.${payload}`;
  return `${content}.${sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url")}`;
}

const community = {
  _id: "665000000000000000000001",
  slug: "react-builders",
  name: "React Builders",
  description: "Build React projects together.",
  topic: "Web Development",
  ownerId: "owner-1",
  ownerName: "Ada Member",
  memberIds: ["member-42"],
  createdAt: new Date("2025-01-01T00:00:00.000Z"),
  updatedAt: new Date("2025-01-01T00:00:00.000Z"),
};

function storedMessage(id: string, createdAt: string) {
  return {
    _id: id,
    communityId: community._id,
    authorId: "member-42",
    authorName: "Ada Member",
    body: `Message ${id.slice(-2)}`,
    createdAt: new Date(createdAt),
  };
}

function messageCursor(message: { _id: string; createdAt: Date }) {
  return Buffer.from(
    JSON.stringify({ createdAt: message.createdAt.toISOString(), id: message._id }),
  ).toString("base64url");
}

function pauseMembershipRemoval(onRemoved: () => void) {
  let releaseRemoval!: () => void;
  const removalBlocked = new Promise<void>((resolve) => {
    releaseRemoval = resolve;
  });
  let reportStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    reportStarted = resolve;
  });
  communityModel.findByIdAndUpdate.mockImplementationOnce(() => ({
    lean: async () => {
      reportStarted();
      await removalBlocked;
      onRemoved();
      return community;
    },
  }));
  return { started, release: releaseRemoval };
}

beforeEach(() => {
  communityModel.find.mockReturnValue(query([]));
  communityModel.countDocuments.mockResolvedValue(0);
  communityModel.findOne.mockReturnValue(query(null));
  communityModel.findByIdAndUpdate.mockReturnValue(query(null));
  communityModel.exists.mockResolvedValue(true);
  communityModel.create.mockReset();
  messageModel.find.mockReturnValue(query([]));
  messageModel.countDocuments.mockResolvedValue(0);
  messageModel.create.mockReset();
});

describe("Community API", () => {
  it("lists communities with validated pagination, topic, and escaped search", async () => {
    communityModel.find.mockReturnValue(query([community]));
    communityModel.countDocuments.mockResolvedValue(1);
    const response = await request(app).get(
      "/api/communities?page=1&limit=5&topic=Web%20Development&q=react",
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: [{ _id: community._id, name: community.name, members: 1 }],
      pagination: { page: 1, limit: 5, total: 1, pages: 1 },
    });
    expect(communityModel.find).toHaveBeenCalledWith({
      topic: "Web Development",
      $or: [
        { name: { $regex: "react", $options: "i" } },
        { description: { $regex: "react", $options: "i" } },
        { topic: { $regex: "react", $options: "i" } },
      ],
    });
  });

  it("requires a verified bearer token for community creation", async () => {
    const missing = await request(app).post("/api/communities").send({
      name: "React Builders",
      description: "Build together.",
      topic: "Web Development",
    });
    expect(missing.status).toBe(401);

    communityModel.create.mockResolvedValue(community);
    const created = await request(app)
      .post("/api/communities")
      .set("Authorization", `Bearer ${token()}`)
      .send({ name: "React Builders", description: "Build together.", topic: "Web Development" });

    expect(created.status).toBe(201);
    expect(communityModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "member-42",
        ownerName: "Ada Member",
        memberIds: ["member-42"],
      }),
    );
  });

  it("rejects client-supplied identity fields", async () => {
    const response = await request(app)
      .post("/api/communities")
      .set("Authorization", `Bearer ${token()}`)
      .send({
        name: "React Builders",
        description: "Build together.",
        topic: "Web Development",
        ownerId: "other-user",
      });

    expect(response.status).toBe(400);
    expect(communityModel.create).not.toHaveBeenCalled();
  });

  it("requires membership before reading or posting community messages", async () => {
    communityModel.exists.mockResolvedValue(false);
    const response = await request(app)
      .get(`/api/communities/${community._id}/messages`)
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(403);
    expect(messageModel.find).not.toHaveBeenCalled();
  });

  it("returns an empty history without a cursor when no messages exist", async () => {
    const response = await request(app)
      .get(`/api/communities/${community._id}/messages`)
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: [],
      pagination: { limit: 50, hasMore: false, nextCursor: null },
    });
    expect(messageModel.find).toHaveBeenCalledWith({
      communityId: expect.anything(),
    });
  });

  it("returns the newest messages in chronological display order when a page is short", async () => {
    const older = storedMessage("665000000000000000000010", "2025-01-01T00:00:01.000Z");
    const newer = storedMessage("665000000000000000000011", "2025-01-01T00:00:02.000Z");
    messageModel.find.mockReturnValue(query([newer, older]));

    const response = await request(app)
      .get(`/api/communities/${community._id}/messages?limit=4`)
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data.map((message: { _id: string }) => message._id)).toEqual([
      older._id,
      newer._id,
    ]);
    expect(response.body.pagination).toEqual({ limit: 4, hasMore: false, nextCursor: null });
    expect(messageModel.find.mock.results.at(-1)?.value.sort).toHaveBeenCalledWith({
      createdAt: -1,
      _id: -1,
    });
  });

  it("fetches one extra newest record and returns a stable cursor for older history", async () => {
    const messages = Array.from({ length: 51 }, (_, index) =>
      storedMessage(
        `6650000000000000000000${String(index + 1).padStart(2, "0")}`,
        new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString(),
      ),
    ).reverse();
    messageModel.find.mockReturnValue(query(messages));

    const response = await request(app)
      .get(`/api/communities/${community._id}/messages?limit=50`)
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(50);
    expect(response.body.data[0]._id).toBe("665000000000000000000002");
    expect(response.body.data.at(-1)._id).toBe("665000000000000000000051");
    expect(response.body.pagination.hasMore).toBe(true);
    expect(messageModel.find.mock.results.at(-1)?.value.limit).toHaveBeenCalledWith(51);
    expect(response.body.pagination.nextCursor).toBe(messageCursor(messages[49]!));
  });

  it("uses both timestamp and ID when loading the next older page", async () => {
    const timestamp = "2025-01-01T00:00:03.000Z";
    const cursorMessage = storedMessage("665000000000000000000020", timestamp);
    const olderSameTime = storedMessage("665000000000000000000019", timestamp);
    const olderTime = storedMessage("665000000000000000000018", "2025-01-01T00:00:02.000Z");
    messageModel.find.mockReturnValue(query([olderSameTime, olderTime]));

    const response = await request(app)
      .get(
        `/api/communities/${community._id}/messages?limit=2&before=${messageCursor(cursorMessage)}`,
      )
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data.map((message: { _id: string }) => message._id)).toEqual([
      olderTime._id,
      olderSameTime._id,
    ]);
    const calledFilter = messageModel.find.mock.calls.at(-1)?.[0];
    expect(calledFilter.$or).toEqual([
      { createdAt: { $lt: new Date(timestamp) } },
      { createdAt: new Date(timestamp), _id: { $lt: expect.anything() } },
    ]);
  });

  it("rejects malformed cursors before querying message history", async () => {
    const response = await request(app)
      .get(`/api/communities/${community._id}/messages?before=not-a-cursor`)
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/valid message cursor/i);
    expect(messageModel.find).not.toHaveBeenCalled();
  });

  it("stores messages using identity from the verified token", async () => {
    const saved = {
      _id: "665000000000000000000002",
      communityId: community._id,
      authorId: "member-42",
      authorName: "Ada Member",
      body: "Hello everyone!",
    };
    messageModel.create.mockResolvedValue(saved);
    const response = await request(app)
      .post(`/api/communities/${community._id}/messages`)
      .set("Authorization", `Bearer ${token()}`)
      .send({ body: "  Hello everyone!  " });

    expect(response.status).toBe(201);
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        authorId: "member-42",
        authorName: "Ada Member",
        body: "Hello everyone!",
      }),
    );
  });

  it("serializes REST history reads after a completed membership removal", async () => {
    let revoked = false;
    communityModel.exists.mockImplementation(async (filter: Record<string, unknown>) =>
      "memberIds" in filter ? !revoked : true,
    );
    const removal = pauseMembershipRemoval(() => {
      revoked = true;
    });
    const apiServer = await startApiServer();
    try {
      const leave = request(apiServer)
        .delete(`/api/communities/${community._id}/membership`)
        .set("Authorization", `Bearer ${token()}`)
        .then((response) => response);
      await removal.started;

      const historyPath = `/api/communities/${community._id}/messages`;
      const historyArrived = waitForApiRequest(apiServer, "GET", historyPath);
      const history = request(apiServer)
        .get(historyPath)
        .set("Authorization", `Bearer ${token()}`)
        .then((response) => response);
      await historyArrived;
      expect(communityModel.exists).not.toHaveBeenCalled();
      removal.release();

      const [leaveResponse, historyResponse] = await Promise.all([leave, history]);
      expect(leaveResponse.status).toBe(200);
      expect(historyResponse.status).toBe(403);
      expect(messageModel.find).not.toHaveBeenCalled();
    } finally {
      removal.release();
      await closeApiServer(apiServer);
    }
  });

  it("does not create a REST message queued behind a completed membership removal", async () => {
    let revoked = false;
    communityModel.exists.mockImplementation(async (filter: Record<string, unknown>) =>
      "memberIds" in filter ? !revoked : true,
    );
    const removal = pauseMembershipRemoval(() => {
      revoked = true;
    });
    const apiServer = await startApiServer();
    try {
      const leave = request(apiServer)
        .delete(`/api/communities/${community._id}/membership`)
        .set("Authorization", `Bearer ${token()}`)
        .then((response) => response);
      await removal.started;

      const messagePath = `/api/communities/${community._id}/messages`;
      const postArrived = waitForApiRequest(apiServer, "POST", messagePath);
      const post = request(apiServer)
        .post(messagePath)
        .set("Authorization", `Bearer ${token()}`)
        .send({ body: "must not be created" })
        .then((response) => response);
      await postArrived;
      expect(communityModel.exists).not.toHaveBeenCalled();
      removal.release();

      const [leaveResponse, postResponse] = await Promise.all([leave, post]);
      expect(leaveResponse.status).toBe(200);
      expect(postResponse.status).toBe(403);
      expect(messageModel.create).not.toHaveBeenCalled();
    } finally {
      removal.release();
      await closeApiServer(apiServer);
    }
  });

  it("serializes membership addition after membership removal", async () => {
    let revoked = false;
    communityModel.exists.mockImplementation(async (filter: Record<string, unknown>) =>
      "memberIds" in filter ? !revoked : true,
    );
    communityModel.findByIdAndUpdate.mockImplementation(
      (_id: string, update: Record<string, unknown>) => ({
        lean: async () => {
          if ("$pull" in update) revoked = true;
          if ("$addToSet" in update) revoked = false;
          return community;
        },
      }),
    );
    const removal = pauseMembershipRemoval(() => {
      revoked = true;
    });
    const apiServer = await startApiServer();
    try {
      const leave = request(apiServer)
        .delete(`/api/communities/${community._id}/membership`)
        .set("Authorization", `Bearer ${token()}`)
        .then((response) => response);
      await removal.started;

      const membershipPath = `/api/communities/${community._id}/membership`;
      const joinArrived = waitForApiRequest(apiServer, "PUT", membershipPath);
      const join = request(apiServer)
        .put(membershipPath)
        .set("Authorization", `Bearer ${token()}`)
        .then((response) => response);
      await joinArrived;
      expect(communityModel.findByIdAndUpdate).toHaveBeenCalledOnce();
      removal.release();

      const [leaveResponse, joinResponse] = await Promise.all([leave, join]);
      expect(leaveResponse.status).toBe(200);
      expect(joinResponse.status).toBe(200);
      expect(communityModel.findByIdAndUpdate).toHaveBeenCalledTimes(2);
      expect(revoked).toBe(false);
    } finally {
      removal.release();
      await closeApiServer(apiServer);
    }
  });
});

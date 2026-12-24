import { generateKeyPairSync, sign } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { blogModel, interactionModel } = vi.hoisted(() => ({
  blogModel: {
    find: vi.fn(),
    countDocuments: vi.fn(),
    findOne: vi.fn(),
    exists: vi.fn(),
    create: vi.fn(),
  },
  interactionModel: {
    find: vi.fn(),
    countDocuments: vi.fn(),
    exists: vi.fn(),
    create: vi.fn(),
    deleteOne: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("../src/models/blog.model.js", () => ({ Blog: blogModel }));
vi.mock("../src/models/blogInteraction.model.js", () => ({ BlogInteraction: interactionModel }));

const issuer = "https://auth.devcraft.test";
const audience = "community-api";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/devcraft_blog_test";
process.env.FRONTEND_URL = "http://localhost:5173";
process.env.AUTH_JWT_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
process.env.AUTH_JWT_ISSUER = issuer;
process.env.AUTH_JWT_AUDIENCE = audience;

const { default: app } = await import("../src/app.js");

function query(result: unknown) {
  const chain = {
    select: vi.fn(),
    sort: vi.fn(),
    skip: vi.fn(),
    limit: vi.fn(),
    lean: vi.fn().mockResolvedValue(result),
  };
  chain.select.mockReturnValue(chain);
  chain.sort.mockReturnValue(chain);
  chain.skip.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  return chain;
}

function token(claimOverrides: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: "author-42",
      iss: issuer,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 300,
      name: "Ada Author",
      ...claimOverrides,
    }),
  ).toString("base64url");
  const content = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url");
  return `${content}.${signature}`;
}

beforeEach(() => {
  blogModel.find.mockReturnValue(query([]));
  blogModel.countDocuments.mockResolvedValue(0);
  blogModel.findOne.mockReturnValue(query(null));
  blogModel.exists.mockResolvedValue(true);
  blogModel.create.mockReset();
  interactionModel.find.mockReturnValue(query([]));
  interactionModel.countDocuments.mockResolvedValue(0);
  interactionModel.exists.mockResolvedValue(null);
  interactionModel.create.mockResolvedValue({});
  interactionModel.deleteOne.mockResolvedValue({ deletedCount: 1 });
  interactionModel.deleteMany.mockResolvedValue({ deletedCount: 0 });
});

describe("public blog endpoints", () => {
  it("lists published blogs with validated pagination, tag, and escaped search", async () => {
    const blog = { title: "API Basics", slug: "api-basics" };
    blogModel.find.mockReturnValue(query([blog]));
    blogModel.countDocuments.mockResolvedValue(1);

    const response = await request(app).get("/api/blogs?page=2&limit=5&tag=TypeScript&q=a.b");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: [blog],
      pagination: { page: 2, limit: 5, total: 1, pages: 1 },
    });
    expect(blogModel.find).toHaveBeenCalledWith({
      status: "published",
      tags: "typescript",
      $or: [
        { title: { $regex: "a\\.b", $options: "i" } },
        { excerpt: { $regex: "a\\.b", $options: "i" } },
        { tags: { $regex: "a\\.b", $options: "i" } },
      ],
    });
  });

  it("rejects invalid pagination and filters before querying storage", async () => {
    const response = await request(app).get("/api/blogs?page=0&limit=51");

    expect(response.status).toBe(400);
    expect(response.body.message).toContain("positive integers");
    expect(blogModel.find).not.toHaveBeenCalled();
  });

  it("returns a published blog by slug and hides drafts", async () => {
    const blog = { title: "A post", slug: "a-post", status: "published" };
    blogModel.findOne.mockReturnValueOnce(query(blog));

    const response = await request(app).get("/api/blogs/a-post");

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(blog);
    expect(blogModel.findOne).toHaveBeenCalledWith({ slug: "a-post", status: "published" });
  });

  it("returns 404 when a published slug does not exist", async () => {
    const response = await request(app).get("/api/blogs/missing-post");

    expect(response.status).toBe(404);
    expect(response.body.message).toBe("Blog not found.");
  });

  it("does not expose a draft from the public slug endpoint", async () => {
    blogModel.findOne.mockReturnValueOnce(query(null));
    const response = await request(app).get("/api/blogs/private-draft");
    expect(response.status).toBe(404);
    expect(blogModel.findOne).toHaveBeenCalledWith({ slug: "private-draft", status: "published" });
  });

  it("supports oldest-first public sorting", async () => {
    const response = await request(app).get("/api/blogs?sort=oldest");

    expect(response.status).toBe(200);
    expect(blogModel.find.mock.results[0]?.value.sort).toHaveBeenCalledWith({
      publishedAt: 1,
      _id: 1,
    });
  });

  it("returns related published blogs by shared tags", async () => {
    const sourceQuery = query({ _id: "507f1f77bcf86cd799439011", tags: ["react"] });
    const relatedQuery = query([{ slug: "another-react-post" }]);
    blogModel.findOne.mockReturnValueOnce(sourceQuery);
    blogModel.find.mockReturnValueOnce(relatedQuery);

    const response = await request(app).get("/api/blogs/react-post/related");

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([{ slug: "another-react-post" }]);
    expect(blogModel.find).toHaveBeenCalledWith({
      status: "published",
      _id: { $ne: "507f1f77bcf86cd799439011" },
      tags: { $in: ["react"] },
    });
  });
});

describe("authenticated blog management", () => {
  it("requires a bearer token for author routes", async () => {
    const response = await request(app).get("/api/blogs/mine");

    expect(response.status).toBe(401);
    expect(response.body.message).toMatch(/bearer token/i);
  });

  it("rejects a token with an invalid issuer", async () => {
    const response = await request(app)
      .get("/api/blogs/mine")
      .set("Authorization", `Bearer ${token({ iss: "https://untrusted.example" })}`);

    expect(response.status).toBe(401);
    expect(blogModel.find).not.toHaveBeenCalled();
  });

  it("lists only the authenticated author's blogs", async () => {
    const response = await request(app)
      .get("/api/blogs/mine")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(blogModel.find).toHaveBeenCalledWith({ authorId: "author-42" });
    expect(response.body.pagination).toEqual({ page: 1, limit: 10, total: 0, pages: 0 });
  });

  it("filters and paginates the authenticated author's drafts", async () => {
    const response = await request(app)
      .get("/api/blogs/mine?page=2&limit=5&status=draft&q=React")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(blogModel.find).toHaveBeenCalledWith({
      authorId: "author-42",
      status: "draft",
      $or: [
        { title: { $regex: "React", $options: "i" } },
        { excerpt: { $regex: "React", $options: "i" } },
        { tags: { $regex: "React", $options: "i" } },
      ],
    });
    expect(response.body.pagination).toEqual({ page: 2, limit: 5, total: 0, pages: 0 });
  });

  it("creates a draft using identity from the verified token", async () => {
    blogModel.create.mockImplementation(async (input: unknown) => input);

    const response = await request(app)
      .post("/api/blogs")
      .set("Authorization", `Bearer ${token()}`)
      .send({ title: "  First post ", excerpt: " Short excerpt ", content: " Body " });

    expect(response.status).toBe(201);
    expect(blogModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "First post",
        slug: "first-post",
        excerpt: "Short excerpt",
        content: "Body",
        authorId: "author-42",
        authorName: "Ada Author",
        status: "draft",
        tags: [],
      }),
    );
  });

  it("rejects invalid blog fields and client-supplied author identity", async () => {
    const invalidBody = await request(app)
      .post("/api/blogs")
      .set("Authorization", `Bearer ${token()}`)
      .send({ title: " ", excerpt: "Excerpt", content: "Content" });
    const forgedIdentity = await request(app)
      .post("/api/blogs")
      .set("Authorization", `Bearer ${token()}`)
      .send({ title: "Title", excerpt: "Excerpt", content: "Content", authorId: "victim" });

    expect(invalidBody.status).toBe(400);
    expect(forgedIdentity.status).toBe(400);
    expect(blogModel.create).not.toHaveBeenCalled();
  });

  it("maps duplicate slugs to a safe conflict response", async () => {
    blogModel.create.mockRejectedValueOnce(
      Object.assign(new Error("duplicate key"), { code: 11000 }),
    );

    const response = await request(app)
      .post("/api/blogs")
      .set("Authorization", `Bearer ${token()}`)
      .send({ title: "Taken slug", slug: "taken-slug", excerpt: "Excerpt", content: "Body" });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      success: false,
      message: "A blog with that slug already exists.",
    });
  });

  it("prevents editing a blog owned by another author", async () => {
    blogModel.findOne.mockResolvedValueOnce(null);
    blogModel.exists.mockResolvedValueOnce(true);

    const response = await request(app)
      .patch("/api/blogs/507f1f77bcf86cd799439011")
      .set("Authorization", `Bearer ${token()}`)
      .send({ title: "Attempted edit" });

    expect(response.status).toBe(403);
    expect(response.body.message).toBe("You cannot edit this blog.");
    expect(blogModel.findOne).toHaveBeenCalledWith({
      _id: "507f1f77bcf86cd799439011",
      authorId: "author-42",
    });
  });

  it("allows an author to delete their blog", async () => {
    const blog = { deleteOne: vi.fn().mockResolvedValue(undefined) };
    blogModel.findOne.mockResolvedValueOnce(blog);

    const response = await request(app)
      .delete("/api/blogs/507f1f77bcf86cd799439011")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.message).toBe("Blog deleted.");
    expect(blog.deleteOne).toHaveBeenCalledOnce();
  });

  it("prevents duplicate likes and returns the current count", async () => {
    blogModel.findOne.mockReturnValueOnce(query({ _id: "507f1f77bcf86cd799439011" }));
    interactionModel.create.mockRejectedValueOnce(
      Object.assign(new Error("duplicate"), { code: 11000 }),
    );
    interactionModel.countDocuments.mockResolvedValueOnce(7);
    interactionModel.exists.mockResolvedValueOnce({ _id: "like" });

    const response = await request(app)
      .put("/api/blogs/507f1f77bcf86cd799439011/like")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ kind: "like", active: true, likeCount: 7 });
    expect(interactionModel.create).toHaveBeenCalledOnce();
  });

  it("requires authentication for bookmarks and removes an existing bookmark", async () => {
    const unauthorized = await request(app).put("/api/blogs/507f1f77bcf86cd799439011/bookmark");
    blogModel.findOne.mockReturnValueOnce(query({ _id: "507f1f77bcf86cd799439011" }));
    const response = await request(app)
      .delete("/api/blogs/507f1f77bcf86cd799439011/bookmark")
      .set("Authorization", `Bearer ${token()}`);

    expect(unauthorized.status).toBe(401);
    expect(response.status).toBe(200);
    expect(interactionModel.deleteOne).toHaveBeenCalledWith({
      blogId: "507f1f77bcf86cd799439011",
      userId: "author-42",
      kind: "bookmark",
    });
  });

  it("returns the authenticated user's interaction state without exposing other users", async () => {
    blogModel.findOne.mockReturnValueOnce(query({ _id: "507f1f77bcf86cd799439011" }));
    interactionModel.exists.mockResolvedValueOnce({ _id: "like" }).mockResolvedValueOnce(null);
    interactionModel.countDocuments.mockResolvedValueOnce(4);

    const response = await request(app)
      .get("/api/blogs/507f1f77bcf86cd799439011/interaction")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ liked: true, bookmarked: false, likeCount: 4 });
    expect(interactionModel.exists).toHaveBeenNthCalledWith(1, {
      blogId: "507f1f77bcf86cd799439011",
      userId: "author-42",
      kind: "like",
    });
  });

  it("returns a paginated list of the authenticated user's bookmarked published blogs", async () => {
    interactionModel.find.mockReturnValueOnce(query([{ blogId: "507f1f77bcf86cd799439011" }]));
    interactionModel.countDocuments.mockResolvedValueOnce(1);
    blogModel.find.mockReturnValueOnce(
      query([{ _id: "507f1f77bcf86cd799439011", slug: "saved-post" }]),
    );

    const response = await request(app)
      .get("/api/blogs/bookmarks/mine")
      .set("Authorization", `Bearer ${token()}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([{ _id: "507f1f77bcf86cd799439011", slug: "saved-post" }]);
    expect(response.body.pagination).toEqual({ page: 1, limit: 10, total: 1, pages: 1 });
    expect(blogModel.find).toHaveBeenCalledWith({
      _id: { $in: ["507f1f77bcf86cd799439011"] },
      status: "published",
    });
  });
});

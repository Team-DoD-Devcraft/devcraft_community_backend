import { generateKeyPairSync, sign } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { blogModel } = vi.hoisted(() => ({
  blogModel: {
    find: vi.fn(),
    countDocuments: vi.fn(),
    findOne: vi.fn(),
    exists: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("../src/models/blog.model.js", () => ({ Blog: blogModel }));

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
});

# devcraft_community_backend
Backend API for DevCraft Blog &amp; Community Module

## Blog API

All responses are JSON. Public endpoints return published blogs only:

- `GET /api/blogs?page=1&limit=10&tag=typescript&q=api` — paginated list; `limit` is at most 50, and `tag`/`q` are optional.
- `GET /api/blogs/:slug` — published blog detail.
- `GET /api/blogs/mine` — current user's blogs, including drafts (Bearer token required).
- `POST /api/blogs` — create a draft or published blog (Bearer token required).
- `PATCH /api/blogs/:id` — edit, publish, or unpublish an owned blog (Bearer token required).
- `DELETE /api/blogs/:id` — delete an owned blog (Bearer token required).

Write requests accept `title`, `slug` (optional; generated from title when omitted), `excerpt`, `content`, `coverImage` (optional), `tags` (up to 10), and `status` (`draft` or `published`). Author identity is taken from the verified JWT `sub` claim; a string `name` claim is used as the display name when present. The API currently verifies RS256 JWTs using `AUTH_JWT_PUBLIC_KEY`, `AUTH_JWT_ISSUER`, and `AUTH_JWT_AUDIENCE`. Configure all three together; the PEM public key may use `\n` for line breaks. These settings are required for protected routes, while public read routes work without them.

## Local setup

Copy `.env.example` to `.env`, set `MONGO_URI`, then run `npm run dev`. Use `npm run typecheck` and `npm run build` to check and compile the service.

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

## Development setup

### Tool versions

- Node.js 24.x LTS (GitHub Actions uses Node 24; this setup was verified locally with Node 24.18.0).
- TypeScript 6.0.3, pinned exactly in `package.json` for compiler and typescript-eslint compatibility.
- npm with the checked-in `package-lock.json`.

Use these versions as the pilot baseline when applying the quality setup to the other DevCraft backend services.

### Install and configure

Install dependencies from the lockfile:

```sh
npm ci
```

Copy `.env.example` to `.env` (for example, `cp .env.example .env` on macOS/Linux or `Copy-Item .env.example .env` in PowerShell). Set `MONGO_URI` to a development database URI. Set `FRONTEND_URL` to the allowed frontend origin or comma-separated origins. Protected blog routes also require `AUTH_JWT_PUBLIC_KEY`, `AUTH_JWT_ISSUER`, and `AUTH_JWT_AUDIENCE`; see the Blog API section above. Do not commit `.env` or real credentials.

Start the development server with:

```sh
npm run dev
```

For a production build, run `npm run build` followed by `npm start`.

### Available scripts

| Command                | Purpose                                                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| `npm run dev`          | Run the API with `tsx` watch mode.                                                |
| `npm run build`        | Compile application code into `dist/`.                                            |
| `npm start`            | Start the compiled service.                                                       |
| `npm run typecheck`    | Typecheck application and test TypeScript using the strict project configuration. |
| `npm run lint`         | Run ESLint with the shared TypeScript rules.                                      |
| `npm run format`       | Format supported project files with Prettier.                                     |
| `npm run format:check` | Check formatting without changing files.                                          |
| `npm test`             | Run the API test suite once with Vitest.                                          |
| `npm run test:watch`   | Run Vitest in watch mode.                                                         |

The API tests use Supertest and mock the Mongoose model, so they do not require a running MongoDB instance. They still exercise the Express routes, validation, JWT verification, and author ownership checks through HTTP requests.

### Continuous integration

The `Code quality` GitHub Actions workflow runs on pull requests and pushes to `main` with Node.js 24 and npm lockfile caching. It installs with `npm ci`, runs `npm audit --audit-level=high`, then checks formatting, lint, types, tests, and the production build.

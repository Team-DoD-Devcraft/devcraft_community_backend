# Contributing to DevCraft Community / Blogs Backend

1. Branch from `main` using a descriptive `feat/`, `fix/`, or `chore/` branch name.
2. Run all local verification commands before opening a pull request:
   ```sh
   npm run format:check
   npm run lint
   npm run typecheck
   npm test
   npm run build
   ```
3. Never commit `.env` files, database URIs, or private keys.
4. Keep at least one independent human approval (including a designated CODEOWNER) before merging.

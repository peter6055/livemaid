# Testing Standards

## Test File Conventions

- Unit tests in TypeScript under `test/`; Playwright specs under `e2e/`.
- Unit: Vitest `*.test.ts` — `npm run test`.
- E2E: Playwright `*.spec.ts` — two entrypoints:
  - `npm run test:e2e` — default/standalone suite (`playwright.config.ts`). It excludes the
    auth-mode specs under `e2e/auth/**`.
  - `npm run test:e2e:auth` — real auth-mode suite (`playwright.auth.config.ts`), requires MongoDB.
- `playwright.config.ts` uses `testDir: "./e2e"`, `testMatch: "**/*.spec.ts"`, and `testIgnore: ["auth/**"]`.
- No co-located tests, no `__tests__/`, no Python/shell ad-hoc test scripts.
- **Commit rule**: Only general, reusable tests are committed to the repo. Verification tests written for a specific one-off fix must be discarded after the fix is verified.

## UI Verification Loop

After UI or interaction changes:

1. Implement the change.
2. Run interactive browser testing on the real user flow. Prefer project Playwright; see
   [`browser-mcp.md`](./browser-mcp.md) for why the in-app Browser MCP can hang and how to recover.
3. Capture screenshots at meaningful checkpoints.
4. Fix every error discovered before considering the task done.
5. Iterate until stable.

## Dev Servers

| Server     | Port               | Command            | Owner                                     |
| ---------- | ------------------ | ------------------ | ----------------------------------------- |
| User dev   | 3434               | `npm run dev`      | Human (tmux `livemaid`) — **never touch** |
| Agent test | random 20000–30000 | `npm run test:dev` | Agent (tmux `livemaid-test`)              |

`npm run test:dev` picks a random free port in 20000–30000 and uses a unique temporary `distDir`
(see AGENTS.md "Random Port Test Server" for the full startup/poll/cleanup flow). When running
Playwright, `scripts/playwright-global-setup.mjs` handles server startup and sets `PLAYWRIGHT_BASE_URL`
automatically.

Never run `pkill -f "next dev"` — it kills both servers.

When done testing: `tmux kill-session -t livemaid-test`.

## Auth-mode E2E

`npm run test:e2e:auth` runs `playwright test --config playwright.auth.config.ts` against real
auth/workspace mode. It is separate from the default `npm run test:e2e`, which uses
`scripts/playwright-global-setup.mjs` with workspace/auth disabled and excludes `e2e/auth/**`
via `testIgnore`.

- **Config:** `playwright.auth.config.ts` at the repo root, `testDir: "./e2e/auth"`, one worker
  (shared test DB), 0 retries, 90s timeout, HTML report in `playwright-report/`.
- **Global setup:** `scripts/playwright-auth-global-setup.mjs` starts a real `next dev` on a random
  free port (20000–30000) with a unique temporary `NEXT_TEST_DIST_DIR` under `tmp/`, and forces auth
  mode with `WORKSPACES_ENABLED=true`, `DEMO_MODE=false`, fixed test `AUTH_SECRET`/`AUDIT_IP_PEPPER`,
  and dummy `AUTH_OIDC_*` credentials (`https://idp.example.test`, `test-client`, `test-secret`).
  `BASE_URL`/`AUTH_URL` stay empty. It prints the `baseURL`.
- **MongoDB:** required. Default `mongodb://localhost:27017/livemaid_e2e_auth`, overridable with
  `MONGODB_URI`. The database name must end with `_e2e_auth`; setup refuses to reset any other
  database. Before the run and at teardown, it drops only `users`, `workspaces`, `memberships`, and
  `auditLogs`, not the whole database. CI needs only a MongoDB service on `localhost:27017` (or `MONGODB_URI`).
- **Seeding:** users, workspaces, and memberships go directly into MongoDB with real 24-hex
  ObjectIds; sessions are real signed `next-auth.session-token` JWTs (`@auth/core/jwt`, salt
  `next-auth.session-token`). Tests never mock the API — they hit the real proxy and route handlers.
- **Data:** diagrams/folders are created through the API and soft-deleted afterwards, like the rest
  of the E2E suite. Both Playwright setups and `npm run test:dev` point `LIVEMAID_DATA_DIR` at a
  temporary directory under `tmp/` (removed on teardown), so specs never write into the repo's real
  `data/` store.
- **Suites:** `e2e/auth/auth-routes.spec.ts` (routing/session basics),
  `e2e/auth/auth-workspace.spec.ts` (workspace data scoping, create dialog, comments,
  member/admin permissions), `e2e/auth/member-settings.spec.ts` (member-readable settings),
  `e2e/auth/session-revocation.spec.ts` (browser cookie and chunk revocation), and
  `e2e/auth/invite-{cancellation,concurrency}.spec.ts` (cancellation, uniqueness, and acceptance).
- Real-Mongo concurrency cases live in the auth suite, not Vitest. They use and drop a separate
  randomly named test database; the default `npm run test` remains database-independent.
- **Debug:** `npx playwright test --config playwright.auth.config.ts` (add `--headed`, `--grep`, or a
  file path). Open the HTML report in `playwright-report/`.

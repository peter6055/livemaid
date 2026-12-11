# Testing Standards

## Layout

Everything test-related lives under `tests/`. Nothing is co-located with `src/`, and there is no
`__tests__/`, `test/`, or root-level `e2e/`. This tree is the contract: a new test that does not fit
an existing folder means this file gets updated in the same PR.

```
tests/
├── unit/                 # Vitest — npm run test
│   ├── diagrams/         # generic diagram code (catalog, mermaid-format, labels)
│   │   ├── flowchart/    #   membership, subgraph, node/link mutation, svg interaction
│   │   ├── sequence/     #   message parsing, mutations, reorder, lifeline order
│   │   ├── timeline/     #   parsing, drop target
│   │   ├── state/        #   style helpers
│   │   ├── mindmap/      #   parse/format helpers
│   │   └── class-er/     #   class diagram style helpers
│   ├── editor/           # InlineTextEditor and editor hooks/components
│   ├── text/             # html-utils, sanitize, plain-text DOM (jsdom.d.ts lives here)
│   ├── preferences/      # preferences core, provider, route
│   ├── telemetry/        # telemetry + consent
│   ├── offline/          # offline storage + offline editor state
│   ├── api/              # api client + route url helpers
│   ├── auth/             # permissions, middleware, OIDC, workspace, invites, audit
│   └── db/               # index definitions
├── e2e/                  # Playwright — npm run test:e2e
│   ├── editor/           # editor shell, inline editor, toolbars, comment mode
│   ├── flowchart/        # membership, subgraph, edge/node, shape picker, text block
│   ├── sequence/         # actors, multiline, toolbar, comments
│   ├── timeline/         # drag, drop target, autopan, toolbar, code highlight
│   ├── mindmap/          # double-click edit, formatting
│   ├── state/            # divider, flow style, title
│   ├── class-er/         # class + ER style and titles
│   ├── dashboard/        # header, lazy load, folders, offline guard (+ preferences stub)
│   ├── settings/         # settings UI, member search/pagination
│   ├── preferences/      # sync + resilience
│   └── auth/             # OIDC protocol suite — npm run test:e2e:oidc (+ auth-helpers.ts, security-fixtures.ts)
└── setup/                # server bootstrap + Playwright global setup
    ├── get-random-port.mjs
    ├── start-test-server.mjs
    └── playwright-global-setup.mjs
```

## Where does a new test go?

| You are testing…                                           | Put it in                               |
| ---------------------------------------------------------- | --------------------------------------- |
| a pure helper or mutation function for one diagram type    | `tests/unit/diagrams/<type>/`           |
| code shared by all diagram types (catalog, mermaid format) | `tests/unit/diagrams/`                  |
| a React editor component or editor hook                    | `tests/unit/editor/`                    |
| HTML/text/label utilities                                  | `tests/unit/text/`                      |
| preferences, telemetry, offline storage                    | the matching `tests/unit/<area>/`       |
| a route handler, proxy guard, permission check             | `tests/unit/auth/` or `tests/unit/api/` |
| a database index or query shape                            | `tests/unit/db/`                        |
| a real user flow in the browser for one diagram type       | `tests/e2e/<type>/`                     |
| a real user flow in the editor shell (toolbars, comments)  | `tests/e2e/editor/`                     |
| the dashboard, settings, or preferences screens            | `tests/e2e/<screen>/`                   |
| sign-in, workspaces, invites, sessions                     | `tests/e2e/auth/`                       |

Rules that follow from the table:

- **The domain folder is mandatory.** Never drop a file straight into `tests/unit/` or `tests/e2e/`.
  If no row fits, propose a new domain folder and add it to this file in the same change.
- **One behaviour per file.** A spec file is named after the feature it covers, not after the module
  path: `flowchart-subgraph-move.test.ts`, not `membership-3.test.ts`.
- **Helpers stay with their consumers.** `tests/e2e/auth/auth-helpers.ts` and
  `tests/e2e/dashboard/dashboard-preferences-stub.ts` are the only shared E2E helpers today. Add a
  helper next to the specs that use it, not in a global helpers folder.
- **Infrastructure goes to `tests/setup/`.** Server bootstrap, port picking and Playwright global
  setup belong there. `scripts/` is reserved for build and deploy tooling (`build.mjs`,
  `railway-*`, `resolve-version`); do not add test scripts to it.
- **Wiring must stay in sync.** `vitest.config.ts` includes `tests/unit/**/*.test.ts(x)`;
  `playwright.config.ts` uses `testDir: "./tests/e2e"` with `testIgnore: ["auth/**"]`;
  `playwright.oidc.config.ts` uses `testDir: "./tests/e2e/auth"`. Moving a test means updating the
  command that runs it if the config is affected.

## Test File Conventions

- **Unit:** Vitest `*.test.ts` / `*.test.tsx` under `tests/unit/<domain>/` — `npm run test`.
- **E2E:** Playwright `*.spec.ts` under `tests/e2e/<domain>/` — two entrypoints:
  - `npm run test:e2e` — default/standalone suite (`playwright.config.ts`). It excludes
    `tests/e2e/auth/**`.
  - `npm run test:e2e:oidc` — real-OIDC suite (`playwright.oidc.config.ts`), requires MongoDB.
- **Commit rule — no bug-specific tests:** never commit a test whose only purpose is to reproduce
  or pin a specific reported bug (`*-fix`, `-<issue>-rejected`, `regression`, "Bug N"). Write it,
  run it against the unfixed code to prove it fails, use it to verify the fix, then delete it before
  committing. There is no `tests/regression/` folder and no regression suite.
- What gets committed instead is the general, reusable behaviour: if the same guarantee can be
  expressed as a normal module or user-flow test, rewrite it that way in `tests/unit/<domain>/` or
  `tests/e2e/<domain>/` and commit that. New committed test names must not contain issue numbers,
  `Bug N`, or "regression" wording.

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
Playwright, `tests/setup/playwright-global-setup.mjs` handles server startup and sets `PLAYWRIGHT_BASE_URL`
automatically.

Never run `pkill -f "next dev"` — it kills both servers.

When done testing: `tmux kill-session -t livemaid-test`.

## Auth-mode (OIDC) E2E

`npm run test:e2e:oidc` runs `playwright.oidc.config.ts` against `oidc-protocol.spec.ts`,
`oidc-invite-acceptance.spec.ts`, and `oidc-popup.spec.ts` in `tests/e2e/auth/` (plus the shared
`auth-helpers.ts` and `security-fixtures.ts`). It is separate from the default `npm run test:e2e`,
which excludes `tests/e2e/auth/**` via `testIgnore`.

- **Global setup:** `tests/setup/playwright-oidc-global-setup.mjs` starts a real `next dev` in auth
  mode plus a disposable fake IdP (`tests/setup/fake-oidc-idp.mjs`).
- **MongoDB:** required via `MONGODB_URI`; the database name must end with `_e2e_auth`.
- **CI:** the `auth-e2e` job in `ci/pr-checks` runs only the ID-01 baseline (`--grep "ID-01 real OIDC"`).

---
sidebar_position: 2
---

# Contributing

Thanks for your interest. This page shows you how to run the project locally, follow the workflow, and open a pull request. It also explains the license and contribution rules.

## Licensing and contribution policy

We distribute LiveMaid under the [LiveMaid Source Available License 1.0 (LSAL-1.0)](https://github.com/peter6055/livemaid/blob/main/LICENSE). It is source-available software, not OSI open-source software. Read the LICENSE file before you contribute.

### Private modifications

You can make private or internal modifications to LiveMaid. You do not have to upstream or share those changes. The license allows private modifications. You do not need to open a PR for changes you keep private.

### Contributing back upstream

You do not have to contribute back. If you do:

- Submit changes by pull request (PR) to this repository. Target the `main` branch.
- Your PR must follow the contribution workflow and pass the CI checks below.
- When you submit a PR, you confirm that you have the right to contribute the code under the project's license (see [Licensing of contributions](#licensing-of-contributions) below).

### Licensing of contributions

By submitting a Pull Request, you confirm that:

- You have the right to contribute the submitted code.
- Your contribution may be distributed under the LSAL-1.0 license governing this repository.
- You do not have to assign copyright. You keep ownership of your contribution, but you give the project the right to use it under LSAL-1.0.

### Public issues

Public issues, PRs, and comments should contain only sanitized, contributor-facing information. Do not post credentials, secrets, private diagram content, or personal context there.

## Getting started

### Prerequisites

- Node.js 20.18.1 or newer
- npm 10 or newer

### Installation

```bash
cd livemaid
npm install
```

### Running the development server

```bash
npm run dev
```

Open [http://localhost:3434](http://localhost:3434) with your browser to see the dashboard.

The app updates automatically when you edit files in the `src/` directory.

### Working on the documentation

The public docs site is a Docusaurus project in `docs/`:

```bash
npm run docs:dev   # http://localhost:4545
npm run docs:build # production build; also validates links
```

Run `npm run docs:build` before opening a PR that changes anything under `docs/`.

## Contribution workflow

We use a feature branch workflow. We squash and merge each PR.

1. Create a feature branch. Start a new epic or feature from `main` (for example, `git checkout -b feature/your-epic-name`).
2. Develop and commit. Make your changes. Use Conventional Commits (for example, `feat: ...`, `fix: ...`).
3. Open a pull request. When you finish, open a PR that targets `main`. Your PR title must follow Conventional Commits (see below). We squash and merge, so your PR title becomes the commit message on `main`.
4. Squash and merge. Merge the PR with the "Squash and merge" option. This keeps the `main` history clean with one commit per epic.

_(Note: PRs do not need a separate approving reviewer right now. LiveMaid has one maintainer. We will reconsider required approvals when we add more maintainers.)_

## Pull request titles

The `ci/pr-title` workflow checks PR titles automatically. Titles must follow the [Conventional Commits](https://www.conventionalcommits.org/) format: `<type>(optional scope): <description>`.

- Allowed types: `feat`, `fix`, `build`, `chore`, `ci`, `docs`, `style`, `refactor`, `perf`, `test`, `revert`.
- Be concise and descriptive. Use the imperative mood. Start the description with a lowercase letter.
- Reference issues when applicable.

Examples:

- ✅ `feat: implement user profile view (closes #123)`
- ✅ `fix: resolve null pointer error in authentication module`
- ✅ `docs: update usage examples for API endpoints`
- ❌ `fix bug` (missing type, not descriptive)
- ❌ `feat: Add CSV export` (description should not start with an uppercase letter)

## CI/CD flow

```mermaid
flowchart TD
    A([PR raised → main]) --> B[ci/pr-checks<br/>typecheck · lint · format · test · build]
    A --> C[ci/pr-title<br/>validate Conventional Commit title]
    A --> P[cd/railway-pr<br/>deploy PR preview environment]
    B --> D{All checks green?}
    C --> D
    D -->|No| A
    D -->|Yes| E[Squash & merge to main]
    E --> T[cd/railway-pr-teardown<br/>delete PR preview environment]
    E --> F[ci/release<br/>compute SemVer from PR title]
    F --> G{Release-worthy<br/>type?}
    G -->|No: docs / chore / …| H([No release])
    G -->|Yes: feat / fix / perf / breaking| I[Build & push Docker image to GHCR<br/>tag vX.Y.Z · GitHub Release · changelog]
    I --> J[cd/railway-sandbox<br/>deploy to Railway sandbox]
```

### 1) PR raised

Open a pull request targeting `main`.

### 2) PR checks

A PR must pass all checks below before you can merge it:

| Check                              | Workflow / Job                          | What it enforces                                                                                                                           |
| ---------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Type check**                     | `ci/pr-checks` → _Lint, format & types_ | TypeScript compiles with no type errors.                                                                                                   |
| **Lint**                           | `ci/pr-checks` → _Lint, format & types_ | ESLint reports no errors.                                                                                                                  |
| **Format check**                   | `ci/pr-checks` → _Lint, format & types_ | The tree is Prettier-formatted (run `npm run format` to fix drift).                                                                        |
| **Tests**                          | `ci/pr-checks` → _Lint, format & types_ | Unit and integration tests pass.                                                                                                           |
| **Build**                          | `ci/pr-checks` → _Build_                | The production build succeeds.                                                                                                             |
| **PR title (Conventional Commit)** | `ci/pr-title`                           | PR title follows Conventional Commits via [`amannn/action-semantic-pull-request`](https://github.com/amannn/action-semantic-pull-request). |

:::tip

Before you push, run `npm run prepush` locally. It runs all five checks (typecheck, lint, format check, tests, build). It helps you catch failures early.

:::

### 3) PR preview environment (Railway)

- Workflow: `cd/railway-pr` (`.github/workflows/railway-deploy-pr.yml`)
- Trigger: a non-draft PR from this repository targets `main` and is opened, updated, reopened, or marked ready for review.
- Action: the workflow uses the GitHub Environment `railway-pr` (deployment requires reviewer approval) and finds the Railway environment named `livemaid-pr-<number>` (or `pr-<number>`). If it does not exist yet, the workflow creates it by duplicating the `pr-env-template` environment, so each PR environment is fully self-contained (app, MongoDB, variables). It points the app at an off-peak region, sets `BASE_URL`, and deploys the PR branch with `railway up`. The workflow log shows the environment it deployed to.
- OIDC: when `CLOUDFLARE_API_TOKEN` is configured, the workflow also creates a PR-scoped Cloudflare Access OIDC SaaS application named `pr-<number> / Livemaid` cloned from the template Access app (same policies, IdPs, scopes and OIDC settings, with the redirect URL set to `<BASE_URL>/api/auth/callback/oidc`). It sets `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_CLIENT_SECRET` on the Railway service before `railway up`; redeploys reuse the existing PR app and its credentials.
- Teardown: `cd/railway-pr-teardown` (`.github/workflows/railway-teardown-pr.yml`) runs automatically without reviewer approval when the PR is closed or merged. It uses the `railway-teardown` GitHub Environment, whose deployment branch policy allows only `main`, so the default-branch workflow can read its secrets while branch-triggered workflows cannot. It deletes that PR environment with everything in it, including its MongoDB volume, and deletes the PR's Cloudflare Access OIDC app.

:::info

The `railway-pr` GitHub Environment holds `RAILWAY_API_TOKEN` and the four Cloudflare secrets for PR deployments and requires reviewer approval. The `railway-teardown` environment holds the same provider secrets for automatic teardown, has no required reviewers, and must restrict deployments to the `main` branch. Both environments need `CLOUDFLARE_API_TOKEN` (Cloudflare token with **Access: Apps and Policies Edit**), `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_OIDC_TEMPLATE_APP_ID` (the template "Preprod / Livemaid" Access app) and `CLOUDFLARE_ACCESS_TEAM_DOMAIN` (for example `elogy.cloudflareaccess.com`); keep these out of repository secrets so branch workflows cannot read them. The repository provides the `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_NAME` and `RAILWAY_TEMPLATE_ENV_ID` variables. Without the token the workflow skips Cloudflare app management and leaves the template environment's OIDC values untouched. Redeploying a PR (pushing commits) never resets its database: the MongoDB volume persists across deployments and is only removed when the PR environment is torn down.

:::

:::warning Temporary diagram/folder persistence

Diagrams and folders are stored on disk, not in MongoDB. Because Railway's Free plan allows one volume per project and the MongoDB service already uses it, Railway deployments replace the container filesystem and lose diagrams/folders on every deploy. Until diagram/folder storage moves to MongoDB (tracked in [`peter6055/livemaid-project#260`](https://github.com/peter6055/livemaid-project/issues/260)), `cd/railway-pr` registers an ephemeral Railway SSH key, archives `/app/data` from the outgoing deployment over the Railway SSH relay (no LiveMaid data API), keeps the snapshot in a job-local file on the runner (not a GitHub artifact), and extracts it into the new container once the deployment is healthy. The script refuses to run outside a GitHub Actions `pull_request` job for a PR environment; it is not a production backup. Writes between snapshot and restore are lost, `/app/data/.livemaid` (locks, rate limits, mutation journal, local secrets) is excluded, and restore is not deployment-id-bound or quiesced. `cd/railway-sandbox` does not snapshot or restore, so sandbox filesystem diagrams are lost on deploy. Remove this workaround once #260 lands.

:::

### 4) Merge

Merge the PR into `main` using squash and merge.

### 5) Release

- Workflow: `ci/release` (`.github/workflows/docker-publish.yml`)
- Trigger: `push` to `main`
- Action: the workflow derives the next [SemVer](https://semver.org/) version from the squashed merge commit (the PR title). It builds and publishes the Docker image to GHCR. It then creates a GitHub Release tagged `vX.Y.Z`.

#### Automatic versioning from the PR title

We squash and merge. So your PR title becomes the one commit message on `main`. The `ci/pr-title` workflow already checked that the title follows Conventional Commits.

The `ci/release` workflow reads the `type` in that commit. It bumps the version. It tags the release and creates a GitHub Release. It creates the changelog. You do not need to bump the version by hand.

| PR title prefix                                                               | SemVer bump           | Example: `1.4.2` → |
| ----------------------------------------------------------------------------- | --------------------- | ------------------ |
| `fix:`, `perf:`                                                               | **patch**             | `1.4.3`            |
| `feat:`                                                                       | **minor**             | `1.5.0`            |
| `feat!:` / `<type>!:` / `BREAKING CHANGE`                                     | **major**             | `2.0.0`            |
| `docs:`, `chore:`, `ci:`, `style:`, `refactor:`, `test:`, `build:`, `revert:` | **none** (no release) | `1.4.2`            |

```mermaid
flowchart LR
    A[PR opened] --> B[ci/pr-title validates<br/>Conventional title]
    B --> C[Squash & merge to main]
    C --> D[ci/release reads<br/>merge commit message]
    D --> E{Determine bump<br/>from type}
    E -->|feat| F[minor]
    E -->|fix / perf| G[patch]
    E -->|BREAKING| H[major]
    E -->|docs / chore / ...| N[no release]
    F --> I[Tag vX.Y.Z +<br/>GitHub Release + changelog]
    G --> I
    H --> I
```

The `ci/release` workflow computes the new version from the latest `vX.Y.Z` git tag. If no tag exists, it starts from `v0.0.0`. Releases stay continuous across merges.

### 6) Sandbox deployment

- Workflow: `cd/railway-sandbox` (`.github/workflows/railway-deploy-sandbox.yml`)
- Trigger: successful completion of `ci/release` (`workflow_run`)
- Action: it deploys the latest release to the Railway sandbox service automatically, using the `railway-sandbox` GitHub Environment (deployment branch policy: `main` only; no reviewer approval). Its `RAILWAY_API_TOKEN` secret lives on that environment.

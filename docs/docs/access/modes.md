---
sidebar_position: 1
---

# Modes: standalone, workspace, and demo

LiveMaid runs in one of three modes. The mode decides whether users sign in, where diagrams are stored, who can see them, and whether writes are persisted. Switching modes never rewrites diagram or folder ownership.

## At a glance

|                            | Standalone (local)                      | Workspace                                                                                        | Demo                                |
| -------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------- |
| **Sign-in**                | none                                    | OIDC via Auth.js                                                                                 | none                                |
| **Who uses it**            | one local user                          | invited members of a workspace                                                                   | anonymous visitors                  |
| **Diagram storage**        | `./data` (MongoDB only for preferences) | `./data`, plus MongoDB for users/workspaces/audit/preferences                                    | `./demo`                            |
| **Writes**                 | allowed, persisted                      | allowed for records you can access, persisted                                                    | rejected (`403`) or read-only no-op |
| **What you can see**       | every diagram and folder                | only your own records, plus standalone-era records for admins (see [Permissions](./permissions)) | everything in `./demo`              |
| **Sessions**               | none                                    | JWT cookie, membership re-checked per request                                                    | none                                |
| **Settings / members UI**  | not available                           | all members; read-only for non-admins                                                            | not available                       |
| **Typical use**            | laptop, single-user self-host           | self-hosted team instance                                                                        | public read-only showcase           |
| **Required configuration** | —                                       | `WORKSPACES_ENABLED`, `MONGODB_URI`, `AUTH_OIDC_*`                                               | `DEMO_MODE=true`                    |

## How the mode is chosen

- **Demo** wins: `DEMO_MODE=true` short-circuits authentication entirely.
- **Workspace** needs all of `WORKSPACES_ENABLED` (truthy), a MongoDB connection, and the three `AUTH_OIDC_*` values.
- **Standalone** is the fallback, and the default for `npm run dev` and a plain container.

The mode is read at runtime — the dashboard and editor opt out of prerendering — so changing environment variables needs a restart, not a rebuild. (The path of `BASE_URL` is the exception: it is baked into Next.js `basePath` at build time.) The OIDC issuer, client id, and client secret are read at startup only.

## Demo mode

Demo mode runs a **public, read-only instance** pre-loaded with sample diagrams. Visitors can freely explore and edit diagrams in-browser, but nothing is ever persisted to disk.

### How it works

- Diagrams are read from the `./demo/` folder instead of `./data/`.
- Write requests are rejected with `403` (create, save, delete, preferences) or turn into no-ops, and the UI disables the matching actions. Nothing is ever written to disk.
- A persistent amber banner is displayed on every page informing users they are in demo mode.

### Setup

1. Populate the `./demo/` folder with sample diagram JSON files (same format as `./data/`).

2. Run the demo service defined in the included `docker-compose.yml`:

   ```bash
   docker-compose up -d livemaid-demo
   ```

   This starts the demo instance on port `3001` with `DEMO_MODE=true` and mounts `./demo` as read-only. In your own stack, set `DEMO_MODE=true` in `.env` and mount `./demo` as read-only.

:::note

Only `DEMO_MODE=true` is required. It is read at **runtime** (the dashboard and editor pages opt out of static prerendering via `connection()`), so it works on platforms like Railway that inject env vars at container start. `DEMO_MODE` controls everything: the server-side storage path, the write guards, and — passed down as a prop to the client — the demo banner, the disabled write buttons, and the read-only labels.

:::

## What each mode does to records

| Created in | `workspaceId`           | `createdBy`        |
| ---------- | ----------------------- | ------------------ |
| Standalone | unset                   | unset              |
| Workspace  | the creator's workspace | the signed-in user |

- Neither field is rewritten by an update, and switching modes never reassigns anything. There is no import step and no ownership transfer.
- Records created in standalone mode have no `workspaceId`, and the visibility policy never grants access without it — not even to an admin. To see them after switching to workspace mode, adopt them explicitly:
  `node scripts/adopt-legacy-documents.mjs --workspace-id <id> --user-id <id> [--apply]`
- Demo mode never writes, so it has no ownership to speak of.

## Moving a deployment between modes

1. Stop the app.
2. Change the environment (`WORKSPACES_ENABLED` / `DEMO_MODE` / OIDC + Mongo values).
3. Start the app again.

:::warning

Switching from workspace to standalone removes access control: every diagram and folder becomes visible and writable to anyone who can reach the instance, including records created by other members.

:::

Nothing needs to be migrated. If you want existing standalone diagrams to be visible to a specific member later, that requires assigning a creator to those records — LiveMaid has no such endpoint today, so they stay admin-only.

## Related

- [Permissions and visibility](./permissions)
- [Environment variables](../deployment/environment-variables)

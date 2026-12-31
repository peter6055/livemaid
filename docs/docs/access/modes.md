---
sidebar_position: 1
---

# Modes: standalone, workspace, and demo

LiveMaid runs in one of three modes. The mode sets sign-in, diagram storage, visibility, and whether LiveMaid saves writes. Switching modes never changes the owner of a diagram or folder.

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

- **Demo** comes first. `DEMO_MODE=true` turns off sign-in completely.
- **Workspace** needs `WORKSPACES_ENABLED` set to a truthy value, a MongoDB connection, and all three `AUTH_OIDC_*` values.
- **Standalone** is the fallback. It is the default for `npm run dev` and a plain container.

LiveMaid reads the mode at runtime. The dashboard and editor do not use prerendering. So you restart the app after you change environment variables. You do not need to rebuild it. One exception: LiveMaid bakes the path of `BASE_URL` into Next.js `basePath` at build time. LiveMaid reads the OIDC issuer, client ID, and client secret only at startup.

## Demo mode

Demo mode is a public, read-only copy with sample diagrams. Visitors can explore diagrams and edit them in the browser. LiveMaid never saves those edits to disk.

### How it works

- LiveMaid reads diagrams from `./demo/` instead of `./data/`.
- LiveMaid rejects write requests with `403`. This covers create, save, delete, and preferences. Some writes do nothing instead of saving. The UI disables the matching actions. LiveMaid never writes to disk in demo mode.
- Every page shows an amber banner. The banner tells users they are in demo mode.

### Setup

1. Put sample diagram JSON files in `./demo/`. Use the same format as `./data/`.

2. Run the demo service defined in the included `docker-compose.yml`:

   ```bash
   docker-compose up -d livemaid-demo
   ```

   This starts the demo on port `3001` with `DEMO_MODE=true`. It mounts `./demo` as read-only. In your own stack, set `DEMO_MODE=true` in `.env` and mount `./demo` as read-only.

:::note

You only need `DEMO_MODE=true`. LiveMaid reads it at runtime. The dashboard and editor pages do not use static prerendering. They call `connection()` instead. So demo mode works on platforms such as Railway. Those platforms add environment variables when the container starts. `DEMO_MODE` controls the storage path on the server. It also controls the write guards. The server passes it to the client as a prop. There it controls the demo banner, the disabled write buttons, and the read-only labels.

:::

## What each mode does to records

| Created in | `workspaceId`           | `createdBy`        |
| ---------- | ----------------------- | ------------------ |
| Standalone | unset                   | unset              |
| Workspace  | the creator's workspace | the signed-in user |

- Updates never change either field. Switching modes never reassigns records. There is no import step. There is no way to transfer ownership.
- Standalone records have no `workspaceId`. In workspace mode, owners and admins can read and write them; members cannot. You can optionally stamp them into a workspace and user with:
  `node scripts/adopt-legacy-documents.mjs --workspace-id <id> --user-id <id> [--apply]`
- Standalone mode skips the visibility filter, so every diagram and folder is readable and writable there, including records workspace users created.
- Demo mode never writes records. Ownership does not apply.

## Moving a deployment between modes

1. Stop the app.
2. Change the environment variables for `WORKSPACES_ENABLED`, `DEMO_MODE`, OIDC, and MongoDB.
3. Start the app again.

:::warning

If you switch from workspace to standalone mode, LiveMaid turns off access control. Anyone who can reach the instance can see and change every diagram and folder. This includes records other members created.

:::

You do not need to migrate anything. After switching to workspace mode, owners and admins can see and edit standalone-era diagrams and folders; members cannot. To give a specific member access, assign the records to that user with `scripts/adopt-legacy-documents.mjs` and stamp them into the workspace. LiveMaid has no API endpoint for this today.

## Related

- [Permissions and visibility](./permissions)
- [Environment variables](../deployment/environment-variables)

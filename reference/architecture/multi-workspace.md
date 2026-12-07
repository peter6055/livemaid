# Multi-Workspace & Staff Portal (future design, ready today)

> **Status: DESIGN ONLY.** The next release ships the single-workspace MVP. This document captures the
> target design for a staff portal and multiple workspaces per user, and — more importantly — which
> parts of today's model are load-bearing so the move is **additive** (code + one optional field), not
> a data migration.
>
> Companions: [`auth.md`](./auth.md) (modes, data model, visibility), [`mongodb-migration.md`](./mongodb-migration.md)
> (diagram/folder storage), [`preferences.md`](./preferences.md) (per-user documents).

## TL;DR

- **The data model already supports N workspaces per user.** `memberships` is one document per
  `(userId, workspaceId)` with a **partial unique index on active memberships**; diagrams/folders
  already carry `workspaceId` + `createdBy`; routes are already workspace-addressed
  (`/workspace/{id}/…`).
- **Only the session and the bootstrap flow assume one workspace.** Switching becomes: verify the
  membership in MongoDB, re-issue the JWT with the new `workspaceId`/`role`; every existing route and
  the proxy's per-request check keep working unchanged.
- **No schema migration and no record movement.** A staff portal provisions `memberships` rows; it
  never moves diagrams, folders, or audits.
- **Three decisions are load-bearing — keep them:** (1) the server always pins `workspaceId` from the
  session, never the request body; (2) membership is keyed by `(user, workspace)`; (3) visibility
  requires **both** the record's `workspaceId` **and** its `createdBy`, so joining a workspace never
  exposes a colleague's work — and workspace-less legacy is never adopted into a workspace.
- **Sharing is a separate future feature** (a `shares`/ACL seam). Do not smuggle it into membership.

## 1. Today's design (single-workspace MVP)

### 1.1 Modes and bootstrap

- Auth/mode resolution is env-only: `WORKSPACES_ENABLED` + `MONGODB_URI` + all three `AUTH_OIDC_*`
  (`src/lib/auth/appConfig.ts`); demo mode always bypasses auth.
- First OIDC login bootstraps one workspace + admin membership; every later account is invite-only
  (`ensureDefaultWorkspace` refuses when any workspace exists).
- Invites are `memberships` rows with `status: "pending"`, `userId: null`, normalized `invitedEmail`.
  A verified first login claims the exact selected pending membership under the workspace lock;
  an existing linked subject keeps its current active role instead of consuming a redundant invite.
- Every admin membership writer (`inviteMember`, `mutateMembership`) uses the same canonical
  `workspace:<24-hex>` durable lock as the identity-owned invite claim, so an invite, role change,
  removal/cancellation and first-login claim cannot interleave. Last-admin checks re-read the actor,
  workspace, scoped target and usable survivor count after the lock is held.

### 1.2 Data model (all of it already multi-workspace-friendly)

| Collection        | Key fields                                                                                | Multi-workspace status                                            |
| ----------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `users`           | `_id`, `email` (unique index), `active`, timestamps                                       | unchanged                                                         |
| `workspaces`      | `_id`, `name`, `createdBy`                                                                | unchanged                                                         |
| `memberships`     | `userId`, `workspaceId`, `role: admin\|member`, `status: active\|pending`, `invitedEmail` | **already N per user**; unique index `{userId, workspaceId}`      |
| `auditLogs`       | `actorId`, `workspaceId`, `action`, `targetId`, `metadata`, `ipHash`                      | per workspace already                                             |
| `userPreferences` | `_id` = owner id (`local` in standalone), theme/view/sort/folder/consent                  | per user, not per workspace (a product decision to revisit later) |

Diagrams and folders live on the storage adapter (file system today, MongoDB later) and carry
`workspaceId` + `createdBy`; **workspace and creator together are the visibility key**, not membership.

### 1.3 Session and routing

- JWT carries `sub`, `workspaceId`, `role` (`src/lib/auth/config.ts`); `getActiveWorkspace` returns an
  arbitrary first active membership (`$limit 1`).
- `src/proxy.ts` is responsible for revalidating the user (`active !== false`) and membership on
  **every** protected request. `/workspace/{id}/settings` admits active members; mutations require
  the admin role checked by the API against MongoDB.
- Routes are workspace-addressed; API routes take the workspace from the session
  (`getUserWorkspaceId`) and never from the body.

### 1.4 Visibility rule (unchanged by multi-workspace)

`src/lib/auth/visibility.ts` (pure) with `src/lib/auth/routeAuth.ts` building the scope: everyone sees
only records where `workspaceId` equals the selected session workspace **and** `createdBy === self`;
an admin additionally sees genuinely creator-less records (`createdBy` absent or `null`) in that same
workspace (legacy/standalone data that already carries it). Another member's records stay private,
even from an admin. A record with no `workspaceId`, or a malformed non-null `createdBy`, is never
access — the workspace check runs first. Parsing keeps malformed non-null creators as an invalid marker
(non-strings become `""`) rather than dropping them to missing, so normalization never turns them into
legacy. Writing pins `createdBy` and `workspaceId` server-side; both
are immutable on update.

### 1.5 What the release fix set already hardened (P0 done)

These were release-test findings; they are prerequisites for multi-workspace and are already in the
working tree:

- `workspaceId` from a request body is ignored on diagram/folder create (session wins).
- `folderId` / `parentId` must exist and be visible to the caller; the folder delete cascade reparents
  only the root's authorized live direct children into an authorized live destination (or `null` root)
  and rejects the whole operation with a generic 409 when any child or destination is forbidden.
- Diagram `PUT` only accepts mutable fields; ownership/workspace are pinned.
- `/settings` admits active members. General and Members are read-only for non-admins; mutations
  remain admin-only, with the API checking the role against MongoDB.
- Audit rows are written with the session workspace.

## 2. Target design (staff portal + multiple workspaces)

### 2.1 Personas and capabilities

| Persona         | Needs                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| Member          | Belong to one or more workspaces, switch between them, see only their own diagrams in each              |
| Workspace admin | Manage that workspace's members/roles/audit; still cannot read other members' diagrams                  |
| Staff operator  | Create workspaces, provision users into workspaces, see workspace/membership inventory (a staff portal) |

Non-goals for this step: cross-workspace search, org hierarchy/billing, moving diagrams between
workspaces, and **diagram sharing** (separate, below).

### 2.2 Data model additions (additive only)

| Change                                       | Why                                             | Migration                        |
| -------------------------------------------- | ----------------------------------------------- | -------------------------------- |
| `users.defaultWorkspaceId?: ObjectId`        | deterministic "last used" instead of `$limit 1` | none (optional field)            |
| `workspaces.slug?` (optional)                | stable staff-portal URLs if desired             | none (optional field)            |
| `memberships` unique `{userId, workspaceId}` | prevent duplicate membership on reprovisioning  | already enforced in `indexes.ts` |
| `shares` collection (**later, separate**)    | diagram sharing without touching membership     | new collection, no rewrite       |

Indexes to keep/add (already partly created in `src/lib/db/indexes.ts`):

- `memberships`: partial unique `{userId, workspaceId}` (`partialFilterExpression: {status: "active"}`),
  `{userId, workspaceId, status}`, `{invitedEmail, status}`, `{workspaceId, status}`.
- `auditLogs`: `{workspaceId, createdAt}`.
- Mongo diagram adapter (when it lands): `{workspaceId, createdBy, deletedAt, updatedAt}`,
  `{workspaceId, folderId}` — see §6.

### 2.3 Session and switching (the one real code change)

**Keep `workspaceId` + `role` in the JWT as the _current_ workspace.** That keeps the proxy, every API
route, the UI and the audit writer unchanged. Switching is a re-issue:

1. `switchWorkspace(workspaceId)` (server action / route) calls `requireMemberRole(userId, target)`.
2. Re-issue the session token with the target `workspaceId`/`role` (Auth.js v5 JWT session; use the
   supported update/re-auth path for the installed version — verify against the vendored docs in
   `node_modules/next-auth` before implementing).
3. Return the target dashboard (`/workspace/{id}`); the switcher renders the memberships list.
4. If the token cannot be re-issued safely in the current Auth.js beta, fall back to a short IdP
   round-trip for the switcher's first version; the data model does not change either way.

The proxy's per-request membership/role check remains the authority, so a failed/partial switch can
never leak another tenant.

### 2.4 Bootstrap, provisioning, invites

| Concern            | Self-host (today)                                   | Multi-workspace / staff portal                                            |
| ------------------ | --------------------------------------------------- | ------------------------------------------------------------------------- |
| Workspace creation | first login only; "a workspace already exists" gate | staff portal creates workspaces explicitly; keep bootstrap for greenfield |
| User provisioning  | invite by email per workspace                       | staff portal inserts `memberships` rows (admin/member) — no email needed  |
| Invite acceptance  | first pending invite globally                       | accept the invite **for a specific workspace**; show all pending invites  |
| Demo mode          | unchanged read-only, auth bypass                    | unchanged                                                                 |

Rules: never auto-create a workspace for an unknown login once provisioning exists; keep invites
idempotent (`status: pending` → `active` once, `userId` set); re-provisioning is an upsert. The
partial unique index already rejects a second active membership for the same user/workspace, so a
re-provisioning bug surfaces as a logged `createIndex`/write error instead of silent duplicates.

### 2.5 UI surfaces

- Account menu: **Workspace switcher** (membership list, current checked, "last used" persisted via
  `users.defaultWorkspaceId` or a preference).
- `/workspaces` (staff only): list/create workspaces, member counts, provision members.
- Existing `/workspace/{id}/settings` unchanged — General/Members read-only for members (P0 done).
- No diagram/folder movement between workspaces: records keep their `workspaceId`.

## 3. Gap matrix: today → target

| #   | Assumption in code today                                                | Target                                                             | Change type             | Where                                   |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------- | --------------------------------------- |
| 1   | JWT has exactly one `workspaceId`/`role`                                | same, re-issued on switch                                          | code (action)           | `src/lib/auth/config.ts` (jwt callback) |
| 2   | `getActiveWorkspace` returns first active membership (`$limit 1`)       | deterministic last-used workspace                                  | code                    | `src/lib/auth/workspace.ts`             |
| 3   | "workspace exists → deny bootstrap"                                     | explicit policy (bootstrap greenfield / staff provisioning)        | code                    | `ensureDefaultWorkspace`                |
| 4   | Accepting the first pending invite globally by email                    | claim the exact selected pending membership for a verified subject | code                    | `src/lib/auth/oidcIdentity.ts`          |
| 5   | No switcher                                                             | account-menu switcher + `switchWorkspace`                          | code (UI + action)      | `SettingsDialog` / header menu          |
| 6   | Workspace+creator predicate filters in memory after loading all records | unchanged; push into the Mongo query when the adapter lands        | code (adapter only)     | `visibility.ts` + `storageMongoAdapter` |
| 7   | Audit rows stamp the session workspace                                  | unchanged                                                          | none                    | `src/lib/auth/audit.ts`                 |
| 8   | Routes workspace-addressed; body `workspaceId` ignored                  | unchanged                                                          | none (already hardened) | `src/app/api/**`, `src/proxy.ts`        |
| 9   | Members API per workspace; unique `(userId, workspaceId)`               | unchanged; provisioning = upsert                                   | none                    | `src/lib/db/indexes.ts`, members API    |
| 10  | Settings admin-only for writes; member read-only view                   | unchanged                                                          | none (P0 done)          | `SettingsDialog`, `src/proxy.ts`        |

## 4. Diagram sharing (future, explicitly separate)

Sharing is **not** membership and must not widen the creator rule by accident. When it ships:

- Add a `shares` collection (`diagramId`, `subject: userId|workspaceId`, `role: viewer|editor`) or a
  per-record ACL field; resolve it in one place (`assertDiagramAccess`) so every route inherits it.
- The comment seam is already marked in `src/app/api/diagrams/[id]/comments/route.ts`.
- Keep "admin sees creator-less" behaviour; sharing adds access, it never removes the owner.
- Multi-workspace makes "share with a workspace" natural, but the access decision must stay explicit.

## 5. Phased plan

| Phase | Deliverable                                                                                                                            | Depends on                      |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| P0    | Release fix set: server-pinned `workspaceId`, folder authz, owner-scoped cascade, membership-gated settings, member read-only settings | — (done)                        |
| P1    | `switchWorkspace` + deterministic `getActiveWorkspace` + account-menu switcher + tests                                                 | Auth.js re-issue path confirmed |
| P2    | Multi-workspace admin: per-workspace invites, pending-invite list, remove global accept                                                | P1                              |
| P3    | Staff portal: workspace list/create, provisioning (membership upserts), audit surfacing                                                | P2                              |
| P4    | Diagram sharing (`shares`), only after the comment seam is generalised                                                                 | P2/P3                           |

Each phase is reversible and leaves single-workspace installs untouched.

## 6. Interaction with the diagram/folder MongoDB migration

`mongodb-migration.md` keeps the diagram/folder backend behind `StorageAdapter`. Multi-workspace adds **no
new migration burden**, but it fixes the indexes and the predicate placement:

- Diagram documents already hold `workspaceId` + `createdBy`; the Mongo adapter must index
  `{workspaceId: 1, createdBy: 1, deletedAt: 1, updatedAt: -1}` and `{workspaceId: 1, folderId: 1}` so
  "my diagrams in this workspace" stays a covered query.
- Keep the workspace+creator predicate in the pure leaf (`src/lib/auth/visibility.ts`, re-exported by
  `routeAuth`). When record counts grow, push the same predicate into the query
  (`{workspaceId: sessionWorkspace, $or: [{createdBy: userId}, ...(admin ? [{createdBy: null}] : [])]}`)
  inside the adapter — semantics must not drift, and records with no `workspaceId` must stay excluded.
- The `versions` collection (migration §4) keys on `diagramId` only; it inherits scoping through the
  diagram and needs no `workspaceId`.
- The folder cascade becomes one complete destination/direct-child preflight followed by two scoped
  `updateMany`, inside a transaction — the FS adapter already accepts the caller predicate and rejects
  an incomplete cascade (P0).
- No backfill: existing rows keep their current `workspaceId`/`createdBy`.

## 7. Invariants and anti-patterns

- **Workspace membership never implies access to another member's diagrams.** The visibility key is
  `workspaceId` **and** `createdBy`; admins add only creator-less records already inside that
  workspace, and a missing `workspaceId` never grants access.
- **Never trust a client-provided `workspaceId`** on data routes; the session is the only source. A
  list `?workspaceId=` may repeat the selected workspace but a mismatch is a 403.
- **Never auto-provision a workspace on login** once multi-workspace ships (except the greenfield
  bootstrap path).
- **Do not cache membership/role decisions** beyond a request; the proxy re-check is what makes token
  staleness harmless.
- **Do not put workspace switching into the data layer.** Switching changes the session, not records.
- **Audit always stamps the session workspace**, never a body value.

## 8. Testing strategy when implemented

- Unit: membership/role helpers with two memberships for one user; `switchWorkspace` rejects a
  workspace the caller is not an active member of; provisioning upserts (no duplicates).
- Auth E2E (the harness from the reworked auth suite): one user seeded in two workspaces → switch →
  each dashboard lists only that workspace's own records; opening the other workspace's URL as a
  non-member → `/restricted`; a stale token after removal → 401/login.
- Visitors/roles: member read-only settings still cannot mutate; admin of workspace A cannot read
  workspace B unless a member there.
- Regression: single-workspace installs, invites, audit, demo mode unchanged.

## 9. Code map (where the seams live)

| File                                    | Role today                                                        | Change for multi-workspace           |
| --------------------------------------- | ----------------------------------------------------------------- | ------------------------------------ |
| `src/lib/auth/config.ts`                | provider, JWT/session callbacks, bootstrap policy                 | token re-issue + workspace claims    |
| `src/lib/auth/workspace.ts`             | `getActiveWorkspace`, `ensureDefaultWorkspace`                    | deterministic selection, policy gate |
| `src/lib/auth/invites.ts`               | invite/accept/remove/role, last-admin guard                       | per-workspace accept, provisioning   |
| `src/lib/auth/visibility.ts`            | pure workspace+creator predicate (no I/O)                         | none (shared with store + routes)    |
| `src/lib/auth/routeAuth.ts`             | session scope build, `assert*Access`, 403 header                  | none (reuse for sharing)             |
| `src/lib/auth/permissions.ts`           | `isMember`/`isAdmin`/`requireMemberRole`                          | none                                 |
| `src/proxy.ts`                          | route protection, membership gate, revocation, base-path          | none                                 |
| `src/app/api/workspace/[id]/members/**` | member list/invite/role/remove                                    | provisioning upserts                 |
| `src/lib/api/storage.ts` + adapters     | diagram/folder persistence (`workspaceId`/`createdBy` on records) | adapter indexes only (Mongo)         |
| `src/components/SettingsDialog.tsx`     | account/workspace/admin settings, read-only member view           | workspace switcher entry             |

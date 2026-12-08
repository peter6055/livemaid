---
sidebar_position: 2
---

# Permissions and visibility

In workspace mode every request passes three gates: **signed in**, **member of the workspace you are addressing**, and **owner of the record**. Standalone and demo mode skip them (see [Modes](./modes)).

## Roles

Roles live in the `memberships` collection, one row per user (or pending invite) per workspace:

| Role       | Granted by                                                           | Can do                                                                            |
| ---------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **admin**  | being the first member of a workspace, or being promoted by an admin | everything a member can, plus invite, change roles, deactivate and remove members |
| **member** | invitation                                                           | use the workspace; see and edit only the records they created                     |

- Roles are **per workspace**. There is no global admin.
- The API re-reads the role from MongoDB on every request, so a promotion or demotion applies to API responses immediately.
- Pages under `/workspace/<id>/settings` are open to active workspace members. Non-admins see read-only settings; mutations require the admin role checked by the API against MongoDB.
- An admin cannot demote, deactivate, or remove the last remaining active admin (shown as "Protected").

## The visibility rule

```ts
if (resource.workspaceId !== scope.workspaceId) return false; // exact workspace first, always
if (resource.createdBy === scope.userId) return true; // your own record — both roles
return scope.role === "admin" && !resource.createdBy; // admin: creator-less records
```

| Viewer                    | Standalone mode          | Workspace mode                                                                                         |
| ------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| **Member**                | every diagram and folder | only records with `createdBy` = their user id                                                          |
| **Admin**                 | every diagram and folder | their own records **plus** records with no `createdBy` (created before accounts or in standalone mode) |
| **Another member's work** | —                        | hidden from everyone, **including admins**                                                             |

Two consequences worth internalising:

- Sharing a workspace does **not** share diagrams. Membership only unlocks the workspace itself (members list, settings); the data is per creator.
- An admin sees creator-less data in the same workspace but not other people's diagrams. There is currently no moderation view and no "assign owner" action. Records created in standalone mode carry no `workspaceId`, so they are invisible until adopted — see [Modes](./modes).

## Modes and the API

| Mode           | Session  | What the API returns     | Writes                          |
| -------------- | -------- | ------------------------ | ------------------------------- |
| **Standalone** | none     | every diagram and folder | allowed, persisted              |
| **Workspace**  | required | the ownership rule above | allowed for accessible records  |
| **Demo**       | none     | everything in `./demo`   | `403` or no-op; never persisted |

Standalone mode never filters and stamps neither `createdBy` nor `workspaceId`. After switching to workspace mode those records are invisible — every read requires the exact workspace — until an operator adopts them with `scripts/adopt-legacy-documents.mjs`. See [Modes](./modes).

## Status codes

| Situation                                              | Response                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| No session                                             | `401 Unauthorized`                                                                        |
| Signed in, but not a member of the addressed workspace | `403 Workspace membership required`                                                       |
| Admin-only endpoint, member caller                     | `403 Admin access required`                                                               |
| Record does not exist **or** is not yours              | `404 Diagram not found` / `404 Folder not found` (existence is not disclosed)             |
| Write in demo mode                                     | Create/save/delete endpoints return `403`; all writes are no-ops, so nothing is persisted |

## Endpoints

"Own" means `createdBy` equals the caller's user id. "Creator-less" means the record has no `createdBy` (created in standalone mode or before accounts existed). "Shared" is not implemented yet.

The admin rule is **own + creator-less + shared**: an admin is not a superuser, so they never see another member's records. A create is the exception to reading the rule as a precondition — a created record always belongs to whoever created it, so `creator-less` and `shared` are not creation modes.

| Endpoint                                                   | Member                                         | Admin                                                           |
| ---------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| `GET /api/diagrams`                                        | own records                                    | own + creator-less records                                      |
| `POST /api/diagrams`                                       | `createdBy` = caller, own workspace            | same — creates an **own** record; no creator-less/shared option |
| `GET /api/diagrams/:id`                                    | own → `200`, otherwise `404`                   | own or creator-less → `200`, otherwise `404`                    |
| `PUT /api/diagrams/:id`                                    | own → `200`, otherwise `404`                   | own or creator-less → `200`, otherwise `404`                    |
| `DELETE /api/diagrams/:id`                                 | own → `204`, otherwise `404`                   | own or creator-less → `204`, otherwise `404`                    |
| `GET/POST/PATCH /api/diagrams/:id/comments`                | own diagram, otherwise `404` (shared: planned) | own or creator-less diagram, otherwise `404`                    |
| `GET /api/folders`                                         | own records                                    | own + creator-less records                                      |
| `POST /api/folders`                                        | `createdBy` = caller, own workspace            | same — creates an **own** record; no creator-less/shared option |
| `GET/PATCH/DELETE /api/folders/:id`                        | own → allowed, otherwise `404`                 | own or creator-less → allowed, otherwise `404`                  |
| `GET /api/workspace/:id/members`                           | member of that workspace → `200`               | member of that workspace → `200`                                |
| `POST/PATCH/DELETE /api/workspace/:id/members[/:memberId]` | `403`                                          | allowed                                                         |

### Planned: diagram sharing

Sharing is not implemented yet. When it ships, the comments endpoints will widen to:

| Caller     | Allowed                                                          |
| ---------- | ---------------------------------------------------------------- |
| **Member** | own **or** a diagram shared with them                            |
| **Admin**  | own **or** shared with them **or** creator-less (standalone-era) |

Viewing, editing, and deleting a diagram keep the stricter own/creator-less rule unless that changes at the same time — sharing grants commenting, not full control.

**Addressing.** List endpoints accept `?workspaceId=` and fall back to the session's workspace; item endpoints always use the session's workspace, so a query string cannot probe another workspace. A caller with no workspace receives an empty list (`{"items":[],"total":0}` for diagrams, `[]` for folders) or `404` on an item.

## Ownership fields

| Field         | Set by                                                       | Mutable?                                                 |
| ------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| `createdBy`   | `POST /api/diagrams`, `POST /api/folders` (from the session) | no — pinned on update; `PUT` payloads cannot reassign it |
| `workspaceId` | same create calls                                            | no — pinned on update                                    |
| `deletedAt`   | delete endpoints (soft delete)                               | reads exclude soft-deleted records                       |

Because ownership is immutable and visibility is derived at request time, promoting a user widens what they see without touching a single file.

## Pages

- `/`, `/workspace/:id`, `/workspace/:id/editor/:diagramId`, `/editor/:id` — require a session; the page shell renders and the data comes from the API, so a diagram you cannot access shows as not found rather than leaking its name.
- `/workspace/:id/settings` and `/workspace/:id/settings/members` — open to active workspace members, read-only for non-admins. Non-members are redirected to `/restricted`; mutations remain admin-only in the API.
- Deactivating a user or removing their workspace membership revokes an existing session on the next request.

## Related

- [Modes](./modes)
- [Environment variables](../deployment/environment-variables)

---
sidebar_position: 2
---

# Permissions and visibility

In workspace mode, each request must pass three checks. The user must sign in. The user must belong to the workspace in the request. The user must own the record. Standalone and demo mode skip these checks. See [Modes](./modes).

## Roles

LiveMaid stores roles in the `memberships` collection. Each user has one row for each workspace. A pending invite also has one row.

| Role       | Granted by                                                           | Can do                                                                            |
| ---------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **admin**  | being the first member of a workspace, or being promoted by an admin | everything a member can, plus invite, change roles, deactivate and remove members |
| **member** | invitation                                                           | use the workspace; see and edit only the records they created                     |

- Roles apply per workspace. There is no global admin.
- The API reads the role from MongoDB again on every request. A promotion or demotion takes effect in API responses at once.
- Active workspace members can open pages under `/workspace/<id>/settings`. Non-admins see read-only settings. Only admins can make changes. The API checks the admin role in MongoDB for each change.
- An admin cannot demote, deactivate, or remove the last active admin. The UI shows this admin as "Protected".

## The visibility rule

```ts
const privileged = scope.role === "owner" || scope.role === "admin";
if (resource.workspaceId == null || resource.workspaceId === "") return privileged; // standalone/legacy
if (resource.workspaceId !== scope.workspaceId) return false; // exact workspace first, always
if (resource.createdBy === scope.userId) return true; // your own record — both roles
return privileged && resource.createdBy == null; // owner/admin: creator-less in same workspace
```

| Viewer                    | Standalone mode                                | Workspace mode                                                                                                                   |
| ------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Member**                | every diagram and folder                       | only records with `createdBy` = their user id in their workspace                                                                 |
| **Owner / Admin**         | every diagram and folder                       | their own records, creator-less records in the same workspace, **and** workspace-less standalone/legacy records (read and write) |
| **Another member's work** | visible (standalone has no per-user filtering) | hidden from everyone, **including admins**                                                                                       |

This rule has two effects:

- Joining a workspace does not share diagrams. Membership gives access to the workspace only, such as the members list and settings. Each creator owns their own data.
- Owners and admins can read and write creator-less records in the same workspace and all workspace-less standalone/legacy records. An admin cannot see another member's workspace diagrams. Standalone records have no `workspaceId`; they are visible to owners/admins without migration. You can still stamp them explicitly with `scripts/adopt-legacy-documents.mjs` if you want to assign them to one user. See [Modes](./modes).

## Modes and the API

| Mode           | Session  | What the API returns                                                   | Writes                          |
| -------------- | -------- | ---------------------------------------------------------------------- | ------------------------------- |
| **Standalone** | none     | every diagram and folder, including records created by workspace users | allowed, persisted              |
| **Workspace**  | required | the ownership rule above                                               | allowed for accessible records  |
| **Demo**       | none     | everything in `./demo`                                                 | `403` or no-op; never persisted |

Standalone mode does not filter records and does not set `createdBy` or `workspaceId`. After you switch to workspace mode, owners and admins can still read and write standalone-era records; members cannot. The adopt script can stamp workspace and creator metadata if you want to assign those records to a specific user. See [Modes](./modes).

## Status codes

| Situation                                              | Response                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| No session                                             | `401 Unauthorized`                                                                        |
| Signed in, but not a member of the addressed workspace | `403 Workspace membership required`                                                       |
| Admin-only endpoint, member caller                     | `403 Admin access required`                                                               |
| Record does not exist **or** is not yours              | `404 Diagram not found` / `404 Folder not found` (existence is not disclosed)             |
| Write in demo mode                                     | Create/save/delete endpoints return `403`; all writes are no-ops, so nothing is persisted |

## Endpoints

"Own" means the record's `createdBy` equals the caller's user ID. "Creator-less" means the record has no `createdBy`. "Legacy/standalone" means the record has no `workspaceId`, as records created in standalone mode or before accounts existed do.

Owners and admins can see their own records, creator-less records in the same workspace, and workspace-less legacy/standalone records. Admins are not superusers. They never see another member's workspace records. A new record always belongs to the user who created it.

| Endpoint                                                   | Member                              | Owner / Admin                                                    |
| ---------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| `GET /api/diagrams`                                        | own records                         | own + same-workspace creator-less + legacy/standalone records    |
| `POST /api/diagrams`                                       | `createdBy` = caller, own workspace | same — creates an **own** record                                 |
| `GET /api/diagrams/:id`                                    | own → `200`, otherwise `404`        | own or accessible legacy/creator-less → `200`, otherwise `404`   |
| `PUT /api/diagrams/:id`                                    | own → `200`, otherwise `404`        | own or accessible legacy/creator-less → `200`, otherwise `404`   |
| `DELETE /api/diagrams/:id`                                 | own → `204`, otherwise `404`        | own or accessible legacy/creator-less → `204`, otherwise `404`   |
| `GET/POST/PATCH /api/diagrams/:id/comments`                | own diagram, otherwise `404`        | own or accessible legacy/creator-less diagram, otherwise `404`   |
| `GET /api/folders`                                         | own records                         | own + same-workspace creator-less + legacy/standalone records    |
| `POST /api/folders`                                        | `createdBy` = caller, own workspace | same — creates an **own** record                                 |
| `GET/PATCH/DELETE /api/folders/:id`                        | own → allowed, otherwise `404`      | own or accessible legacy/creator-less → allowed, otherwise `404` |
| `GET /api/workspace/:id/members`                           | member of that workspace → `200`    | member of that workspace → `200`                                 |
| `POST/PATCH/DELETE /api/workspace/:id/members[/:memberId]` | `403`                               | allowed                                                          |

Addressing works this way. List endpoints accept `?workspaceId=`. If you do not supply one, they use the session's workspace. Item endpoints always use the session's workspace. So a query string cannot reach another workspace. If the caller has no workspace, list endpoints return an empty list (`{"items":[],"total":0}` for diagrams, `[]` for folders). Item endpoints return `404`.

## Ownership fields

| Field         | Set by                                                       | Mutable?                                                 |
| ------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| `createdBy`   | `POST /api/diagrams`, `POST /api/folders` (from the session) | no — pinned on update; `PUT` payloads cannot reassign it |
| `workspaceId` | same create calls                                            | no — pinned on update                                    |
| `deletedAt`   | delete endpoints (soft delete)                               | reads exclude soft-deleted records                       |

Ownership never changes. LiveMaid checks visibility on each request. So you can promote a user to widen their access. You do not need to change any file.

## Pages

- `/`, `/workspace/:id`, `/workspace/:id/editor/:diagramId`, `/editor/:id` — Each path needs a session. The page shell loads first. The API then supplies the data. If you cannot access a diagram, the page shows not found. It does not show the diagram's name.
- `/workspace/:id/settings` and `/workspace/:id/settings/members` — Active workspace members can open these pages. Non-admins get read-only pages. LiveMaid redirects non-members to `/restricted`. Only admins can make changes through the API.
- If you deactivate a user or remove their workspace membership, LiveMaid ends their current session on the next request.

## Related

- [Modes](./modes)
- [Environment variables](../deployment/environment-variables)

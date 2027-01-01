# User Preferences

Per-user settings (dashboard layout, theme, telemetry consent) are stored in MongoDB and follow the
account across devices and browsers. This is the **only** persistence path that requires MongoDB in
every runtime mode — diagrams remain file-system backed (see [`storage.md`](./storage.md)).

## Data model

One document per owner in the `userPreferences` collection. `_id` is the owner id, so a read is a
point lookup and no secondary index is needed.

```json
{
  "_id": "user-42",
  "viewMode": "grid",
  "sortBy": "edited",
  "currentFolderId": "folder-7",
  "theme": "system",
  "usageAnalytics": true,
  "debugReporting": false,
  "updatedAt": "2026-11-23T05:00:00.000Z"
}
```

| Mode       | Owner (`_id`)                                        |
| ---------- | ---------------------------------------------------- |
| Standalone | `local` — a standalone install has one implicit user |
| Workspace  | The signed-in user's id (`session.user.id`)          |
| Demo       | None — preferences are read-only defaults            |

Preferences are **user-scoped, not workspace-scoped**. `currentFolderId` points at workspace
content, so it is validated against the loaded folder tree on hydrate and falls back to root.

## Layers

| File                               | Responsibility                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/lib/preferences/core.ts`      | Shape, defaults, validation. Pure — shared by server and client.                               |
| `src/lib/preferences/store.ts`     | Mongo reads/writes, owner resolution.                                                          |
| `src/app/api/preferences/route.ts` | `GET` / `PATCH`, session-derived owner, owner precondition, demo read-only, 503 without Mongo. |
| `src/lib/preferences/provider.tsx` | Client source of truth: lifetime-bound cache, outbox, theme restore, `usePreferences()`.       |

## Validation rules (trust boundary)

- Unknown keys and invalid values are **dropped, never coerced**. `usageAnalytics: "yes"` is not
  `true`; a payload bug must never opt a user into telemetry.
- The owner is always derived from the session on the server — never accepted from the client.
- Preferences are **user-scoped**: the precondition header is the user projection
  `[deploymentId, userId, null]` (workspace deliberately omitted). The exact raw header is compared
  after demo/session validation and **before the JSON body is parsed**.
- `PATCH` requires that header from every caller. Missing, malformed, duplicate/comma-joined,
  another deployment/user, or a workspace-specific tuple all return `409 {error:'owner_changed'}`
  with no preference read/write and no expected-owner disclosure. A `GET` with a captured header is
  fenced the same way; an ordinary headerless `GET` stays session-scoped.
- Demo mode returns defaults on `GET` and rejects `PATCH` with 403.
- Without `MONGODB_URI` the route returns 503; the client then keeps working from its local cache.

## Client synchronization

1. localStorage (`livemaid:preferences:v2:<encoded owner projection>`) is read first so the UI
   paints saved values only for the current account and keeps working offline or without a
   database. Cache and outbox are envelopes — `{ownerKey, patch}` — and an envelope whose
   `ownerKey` does not match the captured owner is ignored. Obsolete unscoped/ownerId-only keys are
   deleted on sight, never adopted. With no session in workspace mode there is no owner, so nothing
   is read or written.
2. Every read/write is bound to one #244 client lifetime (owner + generation). A `GET` sends the
   captured user-projected header; a late response from a dead lifetime may not hydrate, seed,
   schedule, or acknowledge anything.
3. `GET /api/preferences` then overrides the cache, except for writes still queued in the outbox
   (`livemaid:preferences:pending:v2:<encoded owner projection>`).
4. A change writes the cache, queues itself in the outbox, and debounces a `PATCH` (500 ms). Initial
   seeding and later writes share one serialized sender per captured lifetime. The sender always
   sends the owner captured when the edit was queued — never the newly-current owner. Only a live
   `200` acknowledges sent values that still match the outbox; newer edits remain queued.
   `503`/network retains the outbox for validated same-owner recovery. `401/403/404/owner_changed`
   stops replay and invokes the shared identity invalidation; the durable outbox is retained for the
   validated owner, not replayed into the next account.
5. `stored: false` means the account has no document yet: it adopts cached presentation settings,
   but not inherited telemetry consent. Consent explicitly queued for this owner is replayed.
6. Theme is applied through `next-themes` and seeded from the stored value only on a device with no
   theme yet — and never when the stored value is `system` (a fresh device already defaults to it).
   Picking a colour mode (or any existing device theme) writes `livemaid:theme-chosen`, after which
   the account snapshot never overrides this device. Otherwise a stale/`system` account value
   snapped the UI back to `system` right after the user picked light or dark.
7. An explicit logout blanks in-memory state immediately but **deletes nothing durable at begin**. Only
   after the server-confirmed revocation does the #235 success path clear the captured owner's
   preference cache/outbox (plus its drafts/snapshots); a failed/503 logout or a local 401 expiry
   keeps the validated owner's queue intact and retryable. Other owners' v2 envelopes and the device
   theme choice are never touched.

The dashboard follows cached and then server-provided folder preferences until an explicit URL
folder or user selection takes precedence. Passive cache restoration never writes a stale folder
back over the server preference. Theme controls update both the shared preference and `next-themes`.

The dashboard's place is mirrored in the URL so a refresh (or a shared link) restores it:
`?folder=<id>`, `?view=all|recent|starred`, `?sort=edited|created|name`, and `?q=<search>`. Values
are written with `replaceState`, except folder selection, which pushes a history entry so the
browser Back/Forward buttons step through visited folders (`popstate` restores the URL state). The
default sort is omitted to keep URLs clean, and untrusted query values outside the known enums are
ignored. URL state wins over saved preferences; an explicit `view` wins over the saved folder.

Telemetry consent lives in this document too. `TelemetryProvider` reads the hydrated flags from
`usePreferences()` but only enables a client for a ready, current #244 owner lifetime. The consent
tuple is committed in a layout effect; a tier or identity change retires the whole epoch, and the
UI/console setters revoke synchronously before the preference write. There is no pre-consent backlog
and no cross-owner relabelling.

## Adding a preference

1. Add the field to `UserPreferences`, `PREFERENCE_DEFAULTS`, and `VALIDATORS` in `core.ts`.
2. Consume/update it through `usePreferences()` — never read or write a new localStorage key.
3. Add the control to the relevant UI (dashboard or `SettingsDialog`).
4. Extend `tests/unit/preferences-core.test.ts` with one valid and one invalid value.

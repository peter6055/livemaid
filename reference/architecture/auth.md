# Authentication & Workspaces

This document describes LiveMaid's authentication modes, the workspace data model, and how to run and test the auth features.

## Runtime modes

Auth state is determined by `MODE` (`STANDALONE`, `DEMO`, or `WORKSPACE`; defaults to `STANDALONE`), plus `MONGODB_URI` and `AUTH_OIDC_*` for workspace mode. `AUTH_SECRET` and `AUDIT_IP_PEPPER` are generated automatically and persisted under `data/.livemaid/`.

Local development uses a single `.env` file (copy from `.env.example`). Do not use `.env.local`.

### Standalone mode (`MODE=STANDALONE`, default)

Active when `MODE` is unset or `STANDALONE`.

Behavior:

- No login required; visiting `/login` redirects to the dashboard.
- All diagrams/folders in `data/` are globally visible and editable.
- Per-user preferences are stored in MongoDB under the fixed `local` owner; `MONGODB_URI` is required for them (see [`preferences.md`](./preferences.md)).
- New diagrams and folders are created without a `workspaceId`.
- New comments are stored with `authorId: "anonymous"` and no `authorName`; the UI labels them
  "Standalone User".
- URLs are flat: `/`, `/editor/{id}`, `/editor/{id}/duplicate`.
- Writes are allowed.

### Auth / workspaces mode (`MODE=WORKSPACE`)

Active when `MODE=WORKSPACE`. Auth is enabled even when `MONGODB_URI` or the three `AUTH_OIDC_*` values are missing, so a partial configuration fails closed instead of serving on-disk data anonymously. Restart the process after changing these.

Behavior:

- Login is mandatory. Unauthenticated requests are redirected to `/login`.
- Auth.js v5 with a generic OIDC provider and JWT sessions.
- Users, workspaces, memberships, and audit logs live in MongoDB.
- Diagrams stay on disk but are scoped by `workspaceId`.
- Comments are attributed to the signed-in user via the session (`authorId` = user id, plus an
  `authorName` display-name snapshot from `session.user.name ?? session.user.email`). Messages
  without `authorName` (standalone comments and pre-existing workspace comments) render as
  "Standalone User".
- URLs are workspace-scoped: `/workspace/{id}`, `/workspace/{id}/editor/{id}`, etc.
- Roles: **owner** (the first workspace admin; permanent, cannot be removed or demoted), **admin** (invite/remove/change roles) vs. **member** (create/edit/delete diagrams, view workspace settings read-only). Owner and admin share the same workspace privileges; only the owner is protected. Admins created through invites/dashboard are unprotected and can be removed or downgraded to member.
- Every workspace member can open `/workspace/{id}/settings`: General renders read-only for everyone; Members is read-only for non-admins. A signed-in user who is not a member of that workspace is redirected to `/restricted`. Mutations (invite, role change, remove) stay admin/owner-only in the API — the view being open does not widen write access. Account activation is a global setting, not a workspace-admin capability; members show an Active/Inactive status but no control.
- Admins and the owner change a member's role from a select in each Members row (`PATCH {role}`, audited as `membership.role_change`). The owner row is labeled Owner and carries the Protected badge with no role or removal controls; other admin rows have no Protected badge and can be demoted or removed. The row of the signed-in user and the last remaining admin in legacy/admin-only workspaces never show the role control; the API enforces the same owner and last-admin rules.
- `PATCH`/`DELETE /api/workspace/{id}/members/{memberId}` checks the URL-workspace authority before anything else: 401 without a session, 403 with `x-livemaid-workspace-denied: 1` without current admin/owner authority (also for a malformed workspace id), and only then 400 for a malformed target id. The PATCH body accepts exactly one own key `role` with `"admin"` or `"member"` (`owner` is never assignable); `active` alone is 403 (global account state is not a workspace-admin capability) and `role` plus `active` is 400, both before any target lookup or write. A nonexistent or foreign target of a supported command returns the same `404 {"error":"Membership not found"}` with no success audit, and a request for the target's current role returns an empty 204 without writing `updatedAt` or an audit row. Any demotion or removal targeting the owner is refused with 403 and leaves the membership unchanged.
- Workspaces created before the owner role existed derive ownership from the workspace creator (`workspaces.createdBy`) when that creator still holds an active admin membership, so the first admin remains protected and is listed as Owner without a data migration.

Every membership grant/revocation (invite, role change, remove/cancel) is one serialized service operation (`mutateMembership`/`inviteMember` in `src/lib/auth/invites.ts`) under the durable `workspace:<24-hex>` security lock. The service re-reads the enabled actor, the workspace, the scoped target and the surviving usable admins _after_ acquiring the lock, so two concurrent last-admin changes cannot both pass the guard. Admission denials and identical-role no-ops leave the membership and its `updatedAt` unchanged and write no success audit; a real change is one conditional write followed by exactly one audit row. An uncertain lock/write outcome keeps exclusion until operator recovery — see [`security-lock-recovery.md`](./security-lock-recovery.md).

Changing modes is an env change (`MODE=STANDALONE`, `MODE=DEMO`, or `MODE=WORKSPACE`). There is no Settings UI to flip the mode.

## Configuration flow

1. Copy `.env.example` to `.env` (or set the same vars in Compose / the host platform).
2. Set `MODE=WORKSPACE`, `MONGODB_URI`, and the three `AUTH_OIDC_*` variables.
3. Restart LiveMaid so Auth.js picks up the OIDC provider config.
4. Sign in via `/login`. Only the first account (when no workspace exists yet) gets a default workspace and an owner membership. Every later account must be invited first; an uninvited sign-in is denied with `AccessDenied` on the login page.

Sign-in opens the identity provider in a separate window without an opener. That window first shows
the public `/auth-popup/preparing` placeholder (no data, no session) until the provider URL is ready,
so it is never a blank page. After the protected `/auth-popup/complete` page signals completion, the
original tab revalidates the session through
`/api/client-owner` before continuing to the requested app path. The signal is only a hint, not
authority. If popups or the required browser storage and messaging are unavailable, sign-in continues
in the original tab. A denied sign-in reports an error in the original tab. Closing the verification
window reports a cancellation there and recovers the sign-in button for a fresh attempt. An
identity provider can isolate its window with COOP, which makes a live provider window look closed,
so a cancellation notice can be wrong for such a provider and a fresh attempt may be needed.
Closing or reloading does not cancel an in-flight provider callback or undo an existing session.
Before retrying, ensure the previous sign-in has finished or failed; overlapping callbacks can
otherwise replace the active session.

## Environment variables

```bash
# Dev settings
ALLOWED_DEV_ORIGINS=

# System settings
MODE=WORKSPACE
BASE_URL="https://acme.example.com"
MONGODB_URI="mongodb://localhost:27017/livemaid"

# Workspace settings
AUTH_OIDC_ISSUER="https://idp.example.com"
AUTH_OIDC_CLIENT_ID="your-client-id"
AUTH_OIDC_CLIENT_SECRET="your-client-secret"
```

`AUTH_SECRET` and `AUDIT_IP_PEPPER` are generated automatically and persisted under `data/.livemaid/`. OIDC credentials live in the environment — not in MongoDB. Auth.js's `AUTH_URL` is derived as `${BASE_URL}/api/auth`.

Environment overrides take precedence. Generated secrets are published atomically with a same-directory hard link, so the data volume must support hard links. Concurrent initializers reuse the winning key. Unreadable or empty existing secret files fail rather than being replaced; repair the file or permissions instead of deleting a key to work around the error.

## Reverse proxy / sub-path deployment

Next.js `basePath` is derived from the pathname of `BASE_URL` at build time. The reverse proxy must forward the prefix intact: a request to `https://example.com/livemaid/login` must reach the app as `/livemaid/login`. Changing that path requires a rebuild: readiness compares the baked `LIVEMAID_BUILD_BASE_PATH` with runtime `BASE_URL` and returns `503` when they disagree.

The published `ghcr.io/peter6055/livemaid` image is built with `BASE_URL` unset (root `basePath`), so at runtime it supports only root `BASE_URL` values (changing scheme/host/port needs only a container restart via `env_file`). A sub-path deployment must build its own image with `BASE_URL` set as a build arg. The repo's `docker-compose.yml` passes `BASE_URL` from `.env` into `build.args` as well as `env_file`, so source builds must run `docker compose up -d --build` after changing `BASE_URL`.

Auth.js also uses its own `basePath`, derived from the pathname of `AUTH_URL` (for example `/livemaid/api/auth`). The auth route rewrites requests onto that path when needed so OIDC `redirect_uri` values keep the proxy prefix.

When LiveMaid is served behind a reverse proxy, Auth.js cannot infer the correct public URL from request headers alone. Without `BASE_URL` it may use the internal bind address, producing callback URLs that point at the wrong host.

Set `BASE_URL` to the full public URL including the prefix:

```bash
BASE_URL="https://example.com/livemaid"
```

LiveMaid derives `AUTH_URL` as `${BASE_URL}/api/auth`, so the callback URL to configure in your OIDC provider is:

```
https://example.com/livemaid/api/auth/callback/oidc
```

`BASE_URL` is required in every deployment and mode, not only behind a reverse proxy: production `/health` readiness returns `503` when `BASE_URL` is unset or its path disagrees with the build, and custom mutations fail closed with `503` on a missing or malformed `BASE_URL`.

## Request-origin boundary for custom mutations

Every custom mutation (`POST`/`PUT`/`PATCH`/`DELETE` on diagrams, folders, comments, preferences and workspace members) requires the exact canonical origin of `BASE_URL` — scheme, host and port — in both workspace and standalone modes. `GET`/`HEAD`/`OPTIONS` are unaffected. Auth.js protocol routes have their own CSRF and origin checks.

- A malformed or missing `BASE_URL` fails closed with `503` for mutations; a production workspace additionally requires an `https:` URL.
- `Origin: null`, a missing header, a path/query form, a different port or scheme, an alias such as `localhost` vs `127.0.0.1`, or a duplicate `Origin` field is rejected with `403 Untrusted mutation origin`. The response never carries `x-livemaid-workspace-denied`.
- `Sec-Fetch-Site` may be absent or exactly `same-origin`; anything else is rejected.
- Denials happen before body parsing, authorization side effects, the storage lock, business writes and success audit rows. Origin is intent validation, never authorization: a valid Origin still needs a real session and a permitted role/ownership.
- Clients that are not browsers must send the same canonical `Origin` header. There is no token/client-type bypass.

The guard lives in `src/lib/auth/requestBoundary.ts`; `handleRouteError` maps `MutationOriginError` without the workspace-denial header.

## Session revocation

OIDC sign-in is subject-first: the identity is the configured provider plus the exact `sub` bound in `accounts`, never the email, cookie or a caller-supplied user id. Admission requires a literal `email_verified === true` claim and the exact configured issuer, runs every read-only eligibility check under the `auth:bootstrap` lock (plus the selected workspace lock for an invite claim), and only then performs one journaled identity write. A new subject whose normalized email already belongs to a user is denied even when the email is verified; it never adopts an existing account. An already linked subject may change to an unowned email without moving its memberships, ownership or workspace; an email owned by another user is rejected. Disabled linked accounts remain denied. Non-unique or conflicting subject links fail closed.

Sign-in cannot complete until the exact provider/subject row is committed; the Auth.js adapter only reads that row and refuses a second raw user/account write. A prelogin session is revoked through the prepared child plan immediately before the identity write, so a denied login never bumps its epoch and a successful A=B login keeps the post-hook epoch.

Each authorization binds a fresh browser nonce plus `state` and S256 PKCE; Auth.js validates them natively. Before admission, `verifyOidcIdToken` separately verifies the ID-token signature with the configured issuer's published RS256 JWKS (never token `jku`/`x5u`/`iss`) and returns the signature-verified claims, so identity never comes from a separately supplied profile. Unknown kid, bad signature, `alg:none`, wrong issuer/audience/azp and expiry are denials; an unreachable discovery/JWKS is a request-local `503` with no grant. The provider's custom fetch caches only the bodyless public GET at the issuer's exact canonical `.well-known/openid-configuration` URL, and only validated 200 JSON metadata for five minutes; token/userinfo, authenticated, bodyful, redirected, cookie-bearing and failed responses are never cached.

The `accounts` collection carries the required unique `account_subject_unique` index on `{provider:1, providerAccountId:1}`. A deployment upgraded from the old non-unique index must run `scripts/replace-account-subject-index.mjs` (dry run by default, `--verify`, `--apply`); it refuses to run while duplicate subjects exist and never deduplicates. The first clean admission persists the `authConfiguration` singleton `{_id: "oidc-issuer", issuer}`. A changed issuer, or an extant account with no binding, fails closed: runtime never auto-binds, so an operator must bind it explicitly with `node scripts/replace-account-subject-index.mjs --set-issuer <issuer> --confirm`. The issuer must equal `AUTH_OIDC_ISSUER` when that variable is configured. The command is idempotent for the same issuer, refuses to change an already-bound different issuer, and `--verify` also checks the singleton.

When auth/workspace mode is enabled, every protected request revalidates the session against MongoDB in `src/proxy.ts`. The user must still be active (`users.active !== false`) and still have an active membership in the workspace encoded in the JWT.

A removed or deactivated user is logged out on their next request: the session cookie is expired and pages redirect to `/login`, while API requests receive `401 Unauthorized`. If MongoDB cannot be reached, the request fails closed with a 503 instead of trusting the stale JWT.

### Cookie namespace and deployment boundary

All seven Auth.js cookies are host-only and namespaced as `[__Secure-]livemaid.<deploymentId>.…`, where `deploymentId` is the first 16 hex of SHA-256(origin + normalized pathname) from `BASE_URL`. HTTPS is always `Secure`. Session tokens also carry `deploymentId`; a token minted for another deployment is rejected even if the cookie name matches. Every auth and protocol cookie carries exactly the normalized application pathname as its `Path` (`/` for a root deployment, `/livemaid` for a `/livemaid` deployment) on issuance, renewal and deletion alike — never the Auth.js endpoint prefix (`/livemaid/api/auth`). That scope keeps the credential from being sent automatically to sibling paths; it is not a trust boundary and does not isolate a hostile same-origin app or another port. Each trust domain needs its own HTTPS ingress, generated `AUTH_SECRET`, data/backup volume and Mongo principal.

## Data model

Invitation creation first ensures a partial unique index on `(workspaceId, invitedEmail)` for pending memberships. Invites, role changes and removal/cancellation all run under the canonical `workspace:<24-hex>` durable lock (lowercase id). Concurrent duplicate requests return a conflict. If old duplicate pending records prevent index creation, new invitations fail closed, but login and member cancellation remain available: cancel the duplicate rows and retry. Pending admin invitations are cancellable and are not protected by the last-active-admin guard; pending or disabled admin rows never count as a survivor.

MongoDB collections:

- `users` — `{ email, name, image, active, createdAt, updatedAt }`
- `accounts` — exact OIDC subject links `{provider, type, providerAccountId, userId}` written by the admission resolver (unique `account_subject_unique` index); the adapter only reads them.
- `authConfiguration` — `{_id: "oidc-issuer", issuer}`; the first clean admission writes it and later logins must match it.
- `workspaces` — `{ name, createdBy, createdAt, updatedAt }`
- `memberships` — `{ userId, workspaceId, role, invitedEmail, status, createdAt, updatedAt }`; `role` is `owner`, `admin`, or `member` (workspaces created before the owner role derive ownership from `workspaces.createdBy` while that user remains an active admin)
- `auditLogs` — `{ actorId, workspaceId, action, targetId, metadata, ipHash, createdAt }`
- `userPreferences` — per-user preferences keyed by owner id (`local` in standalone mode); see [`preferences.md`](./preferences.md).

JWT sessions still use the MongoDB adapter for users and account links; session records are not stored in MongoDB.

## Standalone ↔ workspace transitions

Changing modes never rewrites diagram or folder ownership.

Every diagram and folder carries the user id that created it (`createdBy`, stamped by the create endpoints) and, in workspace mode, the `workspaceId` it belongs to. Visibility requires **both** the selected workspace and the creator boundary: joining a workspace never reveals a colleague's records.

- **Standalone mode:** the single local user can list, read, and write every diagram and folder, regardless of `createdBy` or `workspaceId` — including records created by workspace users.
- **Every role, workspace mode:** only records where `workspaceId === session workspace` **and** `createdBy === session.user.id`. Another member's workspace diagrams stay private even inside the same workspace.
- **Workspace-less records (`workspaceId` absent, `null` or `""`):** the exact creator (`createdBy === session.user.id`) reads and writes them in any role (member, admin or owner). Owners and admins additionally reach them only when `createdBy` is genuinely absent or `null`; a workspace-less record created by another real user, or with any malformed non-null `createdBy`, is not accessible to them.
- **Admin/owner, additionally inside a workspace:** genuinely creator-less records (`createdBy` absent or `null`) **in that same workspace** read and write. Cross-workspace records stay unreachable.
- **Malformed ownership never widens access inside a workspace:** `""`, whitespace, a number or any other non-null `createdBy` is not "creator-less" for a scoped record; a non-empty malformed `workspaceId` never matches access. Parsing and saving preserve invalid non-null creators (non-strings become the `""` invalid marker) and invalid non-null non-string workspace ids (they become the stable `INVALID_WORKSPACE_ID` sentinel) instead of dropping them to missing, so normalization can never manufacture creator-less or workspace-less workspace data.
- **Writes:** create pins `workspaceId` and `createdBy` from the server scope; updates preserve the stored `workspaceId`/`createdBy`; edits and mode changes never transfer ownership.
- **Login:** creates or resolves the user/workspace membership only. It does not scan or mutate diagram/folder files.

Comment endpoints use the same workspace+creator rule.

The pure predicate lives in `src/lib/auth/visibility.ts` (`canAccessResource`, `filterVisibleResources`); `src/lib/auth/routeAuth.ts` builds the scope from the session + current Mongo membership and owns the 404 assertions. List routes filter file-backed records using this predicate, so their scan cost increases with the size of the store.

In the file-system adapter the rule runs in memory over `normalizeDiagramDocument()`/`normalizeFolder()` output; a record with `workspaceId: undefined` is a workspace-less legacy/standalone record, visible to its exact creator in any role and otherwise only to workspace owners/admins when `createdBy` is absent.

Promoting a member to admin widens what they see to creator-less data already inside the selected workspace and genuinely creator-less workspace-less legacy/standalone records; no migration step rewrites records.

## Demo mode

`MODE=DEMO` always bypasses auth, even when workspace/OIDC settings are present:

| Mode       | Auth required | Data source                       | Writes                           |
| ---------- | ------------- | --------------------------------- | -------------------------------- |
| Demo       | No            | `demo/`                           | Never persisted (`403` or no-op) |
| Standalone | No            | `data/`                           | Allowed                          |
| Workspace  | Yes           | MongoDB accounts + scoped `data/` | Allowed by role                  |

## Testing

### Unit / integration

```bash
npm run test -- tests/unit/auth/
```

### Manual end-to-end

1. Copy `.env.example` to `.env`, start MongoDB, and set `MODE=WORKSPACE`, `MONGODB_URI`, and `AUTH_OIDC_*`.
2. Run `npm run dev` (restart after any env change).
3. Open `http://localhost:3434/login` and sign in.
4. Visit `/workspace/{id}/settings/members` to invite another user.
5. Have the invited user sign in with the matching email.

### Automated auth-mode E2E

Automated auth E2E is the real-OIDC suite: `npm run test:e2e:oidc` runs
`playwright.oidc.config.ts` against the specs in `tests/e2e/auth/oidc-*.spec.ts`. It requires
MongoDB (database name ending in `_e2e_auth`) and has its own global setup that starts a real
`next dev` in auth mode plus a disposable fake IdP. The default `npm run test:e2e` excludes
`tests/e2e/auth/**`.

## Rate limiting (#251)

All decisions use one fixed UTC-minute window (no token bucket, no per-path bucket). Budgets are
fixed constants in `src/lib/security/rateLimitPolicy.ts` — `IP / identity / global`:

| Category           | IP   | identity               | global | Used by                                                            |
| ------------------ | ---- | ---------------------- | ------ | ------------------------------------------------------------------ |
| `login-initiation` | 10   | —                      | 100    | Auth.js sign-in GET/POST                                           |
| `auth-callback`    | 20   | —                      | 100    | callback GET/POST (invalid protocol included)                      |
| `admin`            | 100  | 20 per actor+workspace | 100    | member invite/role/remove                                          |
| `list`             | 1000 | 120 per actor          | 1000   | diagram/folder/comment reads, pages, client-owner, providers/error |
| `write`            | 1000 | 120 per actor          | 1000   | diagram/folder/comment/preferences/session updates, duplicate      |
| `logout`           | 20   | —                      | 100    | signout/back-channel logout                                        |

Order: the proxy spends the deployment/category **global + trusted-IP** admission before any
session, OIDC, body or storage work. Custom routes then spend the **identity** budget from the
current server-validated session before business work. Auth.js paths are admitted by the auth
boundary itself before `createAuthConfig`, so one request is charged exactly once. Health, real
static assets and `GET /api/auth/csrf` bypass; `/login` and dynamic pages use `list`. Actor identity
is never taken from request headers; unknown trusted IP is one `unknown` key.

The trusted-IP seam is `getTrustedClientIp(request)` in
`src/lib/security/trustedClientIp.ts` (installed into the #251 resolver by
`src/proxy.ts`, `sessionBoundary.ts` and `loginBoundary.ts`). It returns `null` in `direct`
mode (never raw `X-Forwarded-For` / `X-Real-IP` / `Forwarded`) and in `signed` mode returns only
a canonical address authenticated by this deployment's ingress. See

Storage: workspace mode uses MongoDB `rateLimitBuckets` with `_id = deploymentId + ':' + category`
(at most six rows per deployment). One atomic `findOneAndUpdate` pipeline validates the stored row,
clamps the window forward, resets only when the server window advances, and returns the post-image
including `lastAllowed` / `lastRetryAfterSeconds`. A missing row is created once with insert-only
semantics, then the admission update is retried once; a partial/corrupt row is 503, never a reset.
Explicit standalone/demo uses six files under `<DATA_DIR>/.livemaid/rate-limits/<category>.json`
inside #237's canonical data-root lock (temp + fsync + rename + directory fsync). Demo content stays
in `demo/`; counters always use the writable configured data root.

Exhaustion returns exactly `429 {"error":"Too many requests","code":"rate_limited"}` with an integer
`Retry-After >= 1`; counter/dependency failure returns `503
{"error":"Service unavailable","code":"rate_limit_unavailable"}` with `Retry-After: 1`. Both are
`private, no-store, max-age=0` with `Vary: Cookie`. Denials never mutate business state or write a
success audit. Logout accounting never rejects a genuinely authenticated revocation because an
ordinary budget is exhausted.

## Security observations and alerts (#253)

Denials are recorded separately from business `auditLogs`; see
[`security-events.md`](security-events.md) for the typed sanitized payload, the atomic
`securityEvents` aggregate, collector receipts, the dedicated Sentry alert sink and the fail-closed
admission behavior.

## Key files

- `src/lib/auth/visibility.ts` — pure workspace+creator predicate and filter (no I/O).
- `src/lib/auth/routeAuth.ts` — session→scope builder (current DB role), 404 assertions, 403 header.
- `src/lib/auth/config.ts` — Auth.js configuration, JWT/session callbacks.
- `src/lib/auth/appConfig.ts` — env-only workspace/OIDC enablement checks.
- `src/lib/auth/secrets.ts` — auto-generated auth secret and audit pepper.
- `src/instrumentation.ts` — derives `AUTH_URL` from `BASE_URL` at startup.
- `src/lib/auth/workspace.ts` — user/workspace creation and membership resolution.
- `src/lib/auth/permissions.ts` — role and membership checks.
- `src/lib/auth/invites.ts` — invite/accept/remove/role-change flow.
- `src/lib/auth/audit.ts` — audit log writing and IP hashing.
- `src/lib/db/client.ts` — cached MongoDB client.
- `src/lib/db/collections.ts` — typed collection accessors.
- `src/lib/security/rateLimitPolicy.ts` — fixed budgets, classification, pure bounded transition.
- `src/lib/security/rateLimit.ts` — Mongo/FS durable decision store.
- `src/lib/security/rateLimitRequest.ts` — pre/identity admission, trusted-IP resolver seam, exact responses.
- `src/lib/security/trustedClientIp.ts` — ingress-authenticated client attribution and signed admission.
- `src/lib/security/ingressProtocol.mjs` — shared canonical IP/target parser and assertion verifier.
- `src/lib/security/securityEvents.ts` — typed observations, bounded aggregate, receipt reconciliation.
- `src/lib/security/securityEventContext.ts` — one-terminal-recorder context and route finalizer.
- `src/lib/security/securityObservationTransport.ts` — local durable feed and signed collector client.
- `src/lib/security/securityAlertTransport.ts` — typed 4096-byte Sentry envelope and ack rules.
- `src/lib/security/securityAlertDispatcher.ts` — once-per-process leased durable alert delivery.
- `src/instrumentation.ts` — `AUTH_URL`, dedicated Sentry init, dispatcher startup.
- `src/proxy.ts` — route protection, pre-budget admission and workspace membership enforcement.
- `src/app/api/auth/[...nextauth]/route.ts` — Auth.js route handler.
- `src/app/api/workspace/[id]/members/route.ts` — member list + invite.
- `src/app/api/workspace/[id]/members/[memberId]/route.ts` — role change + removal.

## Current limitations

- The JWT carries one `workspaceId` and one `role`; there is no workspace switcher.
- Invite-only: a second account can never bootstrap its own workspace. Upgrading from a build that auto-provisioned one workspace per account leaves those workspaces and admin memberships in place; delete them to apply invite-only to the existing accounts.
- Every admin and the owner can access genuinely creator-less data inside their own workspace and workspace-less legacy/standalone records; other workspaces stay unreachable, and login/mode changes never transfer ownership.
- `removeMember` hard-deletes the membership doc because `DbMembership.status` is typed as `"active" | "pending"`. Audit logs retain the history.
- Last-admin checks are not atomic across concurrent membership/account mutations. Overlapping changes targeting different admins can still remove the final admins; standalone-compatible coordination remains unresolved.
- Back-channel logout revokes by `sub`; a standards-valid logout token carrying only `sid` is rejected until OIDC session-id linkage is stored.

## Client identity and draft ownership (#244)

- `GET /api/client-owner` returns `{ owner }` derived from the validated session + canonical
  deployment id (anonymous `401`, dependency/config `503`, standalone `{userId:"local",workspaceId:null}`,
  demo `{owner:null}`), always `cache-control: no-store` and `Vary: Cookie`.
- `ClientIdentityProvider` receives the server owner/mode from `RootLayout`, keeps an in-memory
  generation, and remounts its keyed subtree on every identity change. Broadcast/storage events and
  URL state are invalidation **hints** only; only the server answer establishes identity.
- `apiFetch(input, init, lifetime?)` fences before the request and before any redirect effect,
  sends the captured `X-LiveMaid-Owner` header, and never replaces it with a newly-current owner.
- Every diagram/folder mutation requires that header; `assertClientOwner` compares the exact
  deployment/user/workspace owner and answers `409 {"error":"owner_changed"}` on missing, malformed,
  duplicate or mismatched values. Routes revalidate session/scope _after_ acquiring #237's store
  lock, before private reads/writes. Ordinary headerless reads keep their current auth/scope.
- Offline drafts and duplicate snapshots are v2, owner-scoped, and keyed by the full owner plus the
  exact diagram id / token. Legacy unowned keys are deleted without adoption.
- `signOutClient` captures a `LogoutTransition`, blanks first, sends the user-projected owner
  precondition after CSRF validation, and clears only the captured user's drafts after a confirmed
  `200`. A `409 owner_changed`/`503` never clears the new account or claims success.

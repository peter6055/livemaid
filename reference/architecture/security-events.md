# Security observations and alerts (#253)

Authorization and login denials are recorded as **typed, sanitized security observations**. They are
deliberately separate from the business success rows in `auditLogs`, so authorization denials never
change a success-audit count or create a false business event.

## What is observed

One terminal observation per request for the allowlisted reasons:

`ingress_denied · unauthenticated · session_invalid · user_inactive · membership_inactive ·
workspace_denied · role_denied · resource_unavailable · invalid_callback · login_denied ·
origin_denied · owner_changed · rate_limited · security_unavailable`

The recorded payload is strictly allowlisted: server-generated 32-hex `eventId`/`requestId`, reason,
status, target type, deployment id (16 hex), `actorKind`, and only a **validated** 24-hex actor /
workspace or a 64-hex trusted-IP hash (the #254 seam). No target id, path, query, body, email, code,
header, exception or credential is stored. An actor that is not an exact server shape is dropped and
the subject stays `anonymous`; an unknown actor is never promoted.

Terminal boundaries:

- `src/proxy.ts` records anonymous/revoked/unavailable sessions, workspace denials, and rate/origin
  denials before the response leaves. Public paths, `NextResponse.next`, login and static assets are
  never observed.
- `src/lib/security/securityEventContext.ts › finalizeRouteError` maps the actual typed error
  (`RouteAuthError.reason`, `AuthorizationError`, `MutationOriginError`, rate-limit errors,
  `owner_changed`) to one reason. Direct authenticated denials (absent/foreign folder or parent,
  global-activation role denial) go through `finalizeDeniedResponse` with the same finalizer. Foreign
  and absent resources both use `resource_unavailable` with the same 404 body.
- The Auth.js route wrapper records a rejected sign-in as `login_denied` (request-local marker from
  the `signIn` admission path) and a protocol rejection as `invalid_callback`; the internal marker is
  stripped from the native `302`. Terminal `401/403` are observed once.

## Durability (fail closed)

`recordSecurityEvent` resolves only after durable storage:

1. **Primary** — workspace: one MongoDB `securityEvents` document per deployment
   (`_id = "security:" + deploymentId`), updated by a revision CAS that atomically applies the
   rolling counters, subject slot, bounded pending marker and alert outbox entry. Standalone: the
   same aggregate in the dedicated security state dir — `LIVEMAID_SECURITY_DIR`, default
   `<os tmpdir>/livemaid-security-<deploymentId>`, never inside `LIVEMAID_DATA_DIR` or the demo
   tree — written temp + fsync + rename + directory
   fsync, with every observation appended to an fsynced `observations.jsonl` feed.
2. **Collector** — if the primary state is unknown/failed, a configured #256 collector must return a
   signed receipt (store id, event id, digest, ordered sequence, recorded time). `2xx` alone, a
   timeout, a redirect or an unsigned body is never an acknowledgement.
3. **Neither** — the pipeline marks itself unavailable and readiness is false. The denial response
   itself is still returned (it has no business effect), but the independently supervised dispatcher
   promotes the failure to the admission gate. The latch is **not time-bounded**: protected work stays
   `503` and readiness stays false until a durable write probe plus the absence of a persisted sink
   fault (or an acknowledged alert) proves recovery. A bounded stderr line is diagnostic only and
   never durable acceptance evidence.

Bounded state:

- 256 subject slots; excess dimensions fold into an explicitly labelled `overflow` bucket with
  preserved counts and a five-event overflow alert.
- 256 pending-observation markers and 256 pending alerts; capacity exhaustion fails closed and never
  evicts an unacknowledged marker/alert.
- 60s rolling threshold: the fifth denial for a subject, the fiftieth global denial, or the fifth
  overflow denial triggers one episode. A duplicate episode is suppressed for 60s while lifetime
  counters continue. Samples are capped at four per slot and 50 global timestamps.
- The `securityEvents` document carries no TTL. It is never exposed through a public reader.

## Collector receipts and reconciliation

`securityObservationTransport.ts` defines the signed observation endpoint:

`POST /v1/stores/{storeId}/security/observations` with `{eventId, digest, payload}`.

Exact replay returns the same receipt; a conflicting digest is `409`. The dispatcher publishes
pending observations at most ten per tick, one at a time. A receipt removes the matching pending
marker by eventId and advances an ordered watermark under one revision CAS. An external observation
with no pending marker is counted once and the watermark advances in the same CAS; a replayed or
delayed receipt at/below the watermark is ignored. A later original CAS cannot double count because
reconciliation changed the revision.

Without a configured collector, primary durability is the acknowledgement and the transient pending
marker is removed after the successful primary write.

## Alerts

Workspace mode uses the dedicated server-only Sentry client (`ALERT_SECURITY_SENTRY_DSN`) initialized
in `src/instrumentation.ts` with default integrations disabled, PII off, zero traces/logs/client
reports and error/transaction capture rejected. `securityAlertTransport.ts` sends exactly one
`event` item per envelope, at most 4096 bytes, for the typed messages
`security.denial_threshold`, `security.pipeline_ready` and `security.pipeline_failure`, with
allowlisted counters/timestamps/tags only. A custom transport posts to the exact DSN project over
verified TLS, follows no redirects, rejects any non-security envelope before opening a socket, and
destroys the socket on the 3s timeout.

If workspace mode has no dedicated DSN, the dispatcher uses the supervised fsynced local feed as the
durable fallback rather than leaving alerts pending forever.

`securityAlertDispatcher.ts` runs once per process from instrumentation (also started by the first
observation if the hook was skipped): 1s poll, at most ten due alerts per tick, one send in flight,
random owner token + 15s lease, deterministic 32-hex alert id persisted before send, and backoff
1/2/4…60s with jitter. Only an explicit `2xx` without an applicable Sentry rate-limit header
acknowledges, using an owner-token + alert-id CAS; a stale sender cannot acknowledge a replacement.
Missing status, 429, 5xx, 401/403, redirects, TLS failures and timeouts keep the alert pending.
A permanent fault persists `sinkFailureAt` and latches admission closed until an acknowledged send.
Shutdown stops the timer and aborts the send without clearing durable state. Crash after acceptance
may resend the same event id: at-least-once, not exactly-once paging.

Standalone/demo never initializes browser telemetry or requires Internet/Sentry: the dispatcher
acknowledges alerts into the local fsynced `alerts.jsonl` feed, which is the independently supervised
local destination.

## Readiness

`getSecurityEventReadiness({signal, deadline})` reads the same durable aggregate observations use:
ready requires a fresh supervised heartbeat and no persisted sink/observation fault. Known failure
wins and it performs no DDL, key creation, telemetry or recovery. A stale heartbeat means the loop
has not actually recovered, so readiness stays false until a real durable probe succeeds. The health
route (#252) consumes this hook; this module does not modify the health endpoint.

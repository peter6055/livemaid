# Browser Telemetry

Browser telemetry is consent-gated and epoch-scoped. It is not the server security-alert channel
(#253) and does not share its SDK, DSN or lifetime.

## Invariants

- An anonymous, demo, checking, offline or both-tiers-off browser sends zero optional requests.
- Every event belongs to the currently validated owner/lifetime and an enabled tier, checked when
  the event is captured and again immediately before fetch dispatch.
- A tier change, identity change or sign-out retires the whole client epoch: new sends stop,
  pending data is discarded and outstanding fetches are aborted.
- Reconsent starts a fresh epoch with a fresh random session ID. A retired epoch can never drain its
  old events into the new one.
- Usage-only and debug-only are independent. Support reports require debug consent.
- Server security alerts remain enabled independently of browser consent.

## Files

| File                                      | Responsibility                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `src/lib/telemetry/index.ts`              | Consent entry point, epoch lifecycle, public capture API and console diagnostics.      |
| `src/lib/telemetry/telemetryProvider.tsx` | Consumes `useClientIdentity()` + `usePreferences()`; commits consent at layout effect. |
| `src/lib/telemetry/sentryAdapter.ts`      | Owns one `BrowserClient` + private `Scope`; no global binding or integrations.         |
| `src/lib/telemetry/consentTransport.ts`   | Per-epoch fetch transport: envelope validation, abort, no keepalive/retry.             |
| `src/lib/telemetry/sanitizer.ts`          | Outbound schema: finite event names/properties, stack-frame and envelope bounds.       |
| `src/lib/telemetry/config.ts`             | Runtime `SENTRY_BROWSER_DSN` validation; malformed/missing disables transport.         |

## Consent lifecycle

1. The provider reads the frozen #244 `ClientLifetime` and the hydrated #243 preferences.
2. The consent key is `ownerKey({ ...lifetime.owner, workspaceId: null })`; the full lifetime and
   generation stay internal and are never transmitted.
3. `setConsent()` validates owner key, status `ready`, current generation, DSN and enabled tier. An
   identical live tuple is idempotent; anything else retires the old epoch first.
4. UI and console setters call `revokeTelemetry()` synchronously **before** the preference write, so
   a failed persistence cannot undo an opt-out.
5. The provider registers `registerClientCleanup()` before enabling a client. Identity
   invalidation runs the cleanup in the same call stack.

## Transport boundary

- `BrowserClient` is constructed with `defaultIntegrations: false`, `integrations: []`, no PII, no
  logs/metrics/client reports, replay rates 0, no tracing sampler, and no automatic integration.
- Only a single `event` envelope item is accepted. Session, replay, log, metric, transaction/span,
  profile, attachment, client report, feedback/check-in, unknown and mixed envelopes are rejected
  whole.
- The transport re-sanitizes the event at send. Fetch is forced to `keepalive: false`,
  `credentials: omit`, `referrerPolicy: no-referrer`, `redirect: error`, the exact SDK DSN endpoint
  and the epoch's `AbortController` signal.
- Retirement order: publish off → dispose/abort transport → remove app listeners → clear the owned
  scope → disable the client → bounded `close(1)` behind the sealed transport. Never flush first.

## Data schema

- Usage: finite action names (`diagram_loaded`, `auto_save_succeeded`, `export_triggered`,
  `undo`, `redo`, …) with bounded known properties only.
- Debug: fixed failure code, known exception type, ≤20 bundled-app stack frames. No raw error text,
  parser message, source line, local, request/cookie/header/URL/user data.
- Support: `support_report` plus a known reason code or `other`.
- Envelope size is capped at 32 KiB.

## Configuration

`SENTRY_BROWSER_DSN` is optional runtime configuration. It must be HTTPS with a public key and no
password. Missing, empty or malformed input disables browser transport. The server security SDK/DSN
is configured separately and is not controlled by browser consent.

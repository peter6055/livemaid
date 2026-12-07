# Deployment isolation and cookie admission

LiveMaid treats a **deployment** as the trust domain: one canonical `BASE_URL` (origin + path
prefix), one generated `AUTH_SECRET`, one data/backup volume and one Mongo principal. Two apps on
the same host are separate deployments even when they only differ by port or path.

## What is and is not a boundary

- **Not a boundary:** ports, path prefixes, `Path=` cookie scope and audience claims alone. A
  hostile sibling on the same origin, or one that knows the shared `AUTH_SECRET`, defeats them.
- **Boundary:** a dedicated HTTPS ingress per deployment, independent keys/volumes/principals,
  and host-only, deployment-namespaced cookies. If DNS/TLS/SNI/workload separation cannot be
  enforced, relocate the trust domain instead of documenting an exception.

## Cookie policy

`getCookiePolicy()` in `src/lib/auth/cookiePolicy.ts` derives the deployment id (first 16 hex of
SHA-256 of canonical origin + normalized pathname) and returns the session cookie descriptor.
All seven Auth.js cookies share the namespace `[__Secure-]livemaid.<deploymentId>.` and are
host-only (no `Domain`, no `__Host-`). HTTPS is always `Secure`, including dev. Path stays `/`
until #249 finalizes prefix scoping. There is no legacy-name lookup or migration: old sessions
reauthenticate, and cleanup only ever matches the current deployment namespace.

`validateSessionIdentity` (#235) rejects claims whose `deploymentId` is missing or not this
deployment's, so a correctly salted token for a sibling is still denied. Cookie names/salts and
`deploymentId` are detection oracles, not a cure for a shared secret or same-origin compromise.

## Ingress (`deploy/nginx.conf.template`)

- Only the ingress publishes `:443`, bound to an explicit address. The app publishes nothing.
- Unknown SNI is rejected (`ssl_reject_handshake`); a mismatched `Host` is `421`.
- Client forwarding headers are overwritten; WebSocket/streaming and the path prefix pass through.
- Fallback security headers (HSTS, nosniff, XFO, Referrer-Policy, Permissions-Policy, CSP) are
  emitted only when the app did not set them. The renderer asset keeps its own CSP/XFO contract.
- TLS material is operator-owned and mounted read-only at `/etc/livemaid/tls`.

## Compose topologies

- `docker-compose.yml`: private app network + `livemaid-data`/`livemaid-backups` named volumes,
  no `AUTH_SECRET` pass-through (generated and persisted per project), ingress-only `:443`.
- `deploy/compose-demo.yml`: separate project/hostname/address/network/volume and read-only
  demo data behind the same template.

## Disposable isolation fixture

`tests/setup/cookie-isolation-harness.mjs` + `cookie-isolation.compose.yml` build two independently
keyed workloads on `a.livemaid.test` / `b.livemaid.test` (same host, distinct loopback ingress
addresses), with an owned CA, per-domain volumes and Mongo URIs ending `_e2e_auth`. It fails loudly
when docker/compose/openssl, TLS material or the Mongo/IdP fixtures are missing — it never skips.
`LIVEMAID_E2E_KEEP=1` leaves the stack up and writes a `0600` `runtime.json` for
`tests/e2e/auth/cookie-isolation.spec.ts`.

Real DNS/TLS/SNI/IPv4+IPv6 port controls and independent workload credentials remain a release
prerequisite; a green local namespace run is not evidence of external provisioning.

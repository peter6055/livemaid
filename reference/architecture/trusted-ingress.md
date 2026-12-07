# Trusted ingress and client attribution (#254)

Audit and rate-limit attribution may use only a **canonical client address authenticated by this
deployment's ingress for this request**. Public `X-Forwarded-For`, `X-Real-IP`, `Forwarded`,
`True-Client-IP`, `CF-Connecting-IP` and any client-supplied assertion header are attacker input.

## Modes

`LIVEMAID_INGRESS_MODE`:

- `direct` (also unset/empty): every forwarding/assertion header is ignored. `getTrustedClientIp`
  returns `null`, which #251 stores as one shared `unknown` rate-limit key plus the global budget.
  A cryptographically valid supplied assertion is still ignored.
- `signed`: only the protocol below is accepted. An invalid/missing/malformed key, audience or
  mode is a configuration failure (`assertIngressConfiguration`, 503-class); it never downgrades
  to `direct`.

Authenticated actor and workspace identity remain session/DB-derived; the client IP is metadata,
not authorization.

## Signed flow

1. `deploy/ingress-sign.js` (`ngx_http_js_module`) runs in the only public TLS listener. It uses
   the edge's real connected peer (`r.remoteAddress` / `$remote_addr`), canonicalises it, builds
   the canonical application-relative target digest `SHA256(pathname + exact query)`, and signs
   one assertion per request. There is no `real_ip_header`/`set_real_ip_from`; claimed load
   balancer CIDRs are not trusted.
2. The edge overwrites `Forwarded`, `X-Forwarded-For`, `X-Real-IP`, `True-Client-IP`,
   `CF-Connecting-IP` and both assertion headers, then forwards (URI preserved) to the replay
   gate over a restricted Unix socket. The ingress has no application-network attachment.
3. `deploy/ingress-gate.mjs` verifies the singleton assertion, HMAC, audience, freshness, method
   and target. It atomically claims the nonce in a durable shared replay directory **before**
   the upstream request. Duplicate/invalid/missing => 403 generic `Invalid ingress assertion`;
   store failure => 503 generic `Ingress unavailable`; Next is never invoked. Fresh valid
   assertion => exactly one upstream request, no retry on errors/redirects/disconnect/timeout.
4. The application (`getTrustedClientIp` / `assertTrustedIngress`) independently revalidates the
   assertion from the **original `NextRequest.nextUrl`** pathname/search, before base-path/Auth.js
   rewrites. It never consumes the nonce, so the rate-limit and audit calls on the same physical
   request see the same address. A generic `Request` without the captured original target is
   unknown, never an alternate prefix candidate.

## Wire format

`X-LiveMaid-Ingress` = unpadded base64url of UTF-8
`JSON.stringify([1,audience,ip,issuedAtMs,method,targetHash,nonce])`, max 512 ASCII bytes.
`X-LiveMaid-Ingress-Signature` = 43-character unpadded base64url HMAC-SHA256 of
`livemaid-ingress-v1\n` + encoded header. Canonical IPs are strict IPv4 or one deterministic
lowercase IPv6 form (IPv4-mapped reduces to dotted IPv4). Freshness is `0 <= now - issuedAtMs <=
30000`. `targetHash` is SHA256 of the application-relative pathname plus exact query; trailing
and repeated slashes and query order are preserved, valid percent-escape hex is uppercased and
`%2F` is never decoded. Dot-only path segments, controls, backslashes, fragments, absolute-form
targets and invalid escapes are rejected before signing/forwarding.

`audience` is `getDeploymentId()` (first 16 hex of SHA256 of canonical BASE_URL origin + pathname),
precomputed into trusted NGINX/gate configuration; it is never derived from request Host. Signed
deployments require a non-empty `LIVEMAID_INGRESS_AUDIENCE` at startup (signer, gate and app all
fail closed when it is missing).

## Replay ledger

Nonce record path is `SHA256(audience + NUL + nonce)` under a 2-hex shard, created with
`open(..., 'wx', 0600)` and fsynced with its parent directory before forwarding. EEXIST is 403;
any other persistence failure is 503. Records are never unlinked on response/error. A bounded
sweeper deletes only records whose stored expiry plus grace has passed and never evicts a live
nonce. The gate bounds concurrent admissions (256) and ledger records (8192), fails closed on
saturation, and refuses admissions/cleanup while its persisted clock high-water mark is ahead.
Missing/reset ledger with old live assertions requires key rotation or a >30s ingress fence.

## Deployment

`deploy/Dockerfile.nginx` pins `nginx:1.31-alpine` and asserts `nginx-module-njs >= 0.9.7` at
startup; missing module/HMAC, a missing/empty audience or an unreadable/malformed 32-byte key
fails startup. The gate and NGINX emit bounded status/reason/request-id operational records only
(no peer, URL, assertion, signature or key bytes), and internal Next rewrite/override headers are
stripped before upstream. `deploy/Dockerfile.ingress-gate` runs the gate.
`docker-compose.yml` and `deploy/compose-demo.yml` wire the signing image, gate, read-only key
secret, persistent replay volume, and a socket volume. Only the ingress publishes 443; the gate
alone reaches the app network. `deploy/nginx.conf.template` disables raw access/error logging so
no peer, URL/query, assertion, signature, cookie, authorization or key bytes are emitted.

The key is `LIVEMAID_INGRESS_KEY_FILE`, exactly 32 random bytes, independent of `AUTH_SECRET`,
`AUDIT_IP_PEPPER`, OIDC and audit-integrity keys. Key replacement is a coordinated stop/drain/
restart; there is no old-key acceptance overlap.

## Tests

- `tests/unit/auth/ingress-protocol.test.ts` — canonical IP/target vectors, timestamp boundaries,
  HMAC/tamper/audience/method/target rejection, and the real replay gate (valid => exact IP and
  one upstream request; tampered/expired/replayed/wrong-deployment => 403 before upstream; store
  failure => 503).
- `tests/unit/auth/trusted-client-ip.test.ts` — app verifier: direct mode spoof => null/shared
  unknown bucket, signed valid => exact IP, repeated reads do not consume the nonce, tampered/
  expired/wrong-audience/misbound => null or 403, invalid config => 503.
- `tests/unit/auth/audit.test.ts` — XFF/X-Real-IP direct-mode inputs are explicit null denials;
  signed fixture hashes the authenticated address with the existing pepper algorithm.
- `tests/e2e/auth/security-observability.spec.ts` AU-03 — direct deployment stores `ipHash: null`
  for forged forwarding headers and keeps the #253 observation subject free of the forged IP.

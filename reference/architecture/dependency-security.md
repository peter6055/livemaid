# Dependency Security

Dependency advisories are release blockers until every implicated copy is patched or independently
proven clean. No dev-only, Linux-only, build-only or consent exemption applies: lockfiles, installed
trees, vendored framework bundles, the Mermaid renderer artifact and standalone output are all in
scope.

## Runtime floor

Node `>=22.12.0 <23` is required (root and docs `engines`, CI, Docker `node:22-alpine`).

Reasons:

- `@sentry/nextjs@11` requires `>=20.19.0 <22 || >=22.12.0 <23 || >=23.2.0`.
- Several patched transitive dependencies are ESM-only (`parse5@8`, `css-what@8`, `domutils@4`,
  `tinypool@2`). Node 22.12+ enables `require(esm)` so CommonJS build tooling can load them.
- The local auth/OIDC suites still run against MongoDB 4.4 via the `mongodb@7` driver.

## Current graph

Root `npm audit` (full and `--omit=dev`): clean.

Docs `npm audit` still reports two build-time chains. Both have no compatible patched release:

- `html-minifier-terser` (all published versions through 8.0.0 are affected; no patched version
  exists). Pulled by `@docusaurus/bundler` and `html-webpack-plugin`. Build-time only; docs input is
  trusted repository content.
- `domutils@3` (patched only in 4.x) under `cheerio`/`cheerio-select`/`css-select@5`. Forcing
  `domutils@4` or `css-select@7` breaks Docusaurus's Cheerio build (the adapter loses `isTag` and
  `cheerio-select` relies on `css-select@5` internals). Do not override these until Docusaurus or
  Cheerio ships a compatible stack.

Vendored Next.js copies (blocker): Next 16.4.6 and 16.5.3 ship byte-identical compiled copies of
`cross-spawn@7.0.6`, `ws@8.21.0` and `zod@4.4.3` (plus a second zod inside `next-devtools`) under
`node_modules/next/dist/compiled/`. These are traced into standalone output and remain vulnerable.
Never monkeypatch or delete them; replace them only by upgrading to an independently verified Next
artifact and updating `tests/setup/vendored-dependencies.json` with the new hashes.

## Remediation rules

- Bump the vulnerable package or its parent to the latest patched version; use version-scoped
  `overrides` only when a parent range cannot resolve the patched version.
- Never force global `minimatch@3` → 11 or `ws@7` → 8 major lines; scope overrides by major
  (`semver@6`, `postcss-selector-parser@7`, `ws@7`, `@auth/mongodb-adapter.mongodb`).
- `@auth/mongodb-adapter@3.11.3` declares peer `mongodb@^6`. The root override
  `"@auth/mongodb-adapter": { "mongodb": "$mongodb" }` points it at the root `mongodb@^7.10.1`
  driver. The adapter only uses ObjectId and basic collection CRUD, verified against the driver's
  exports; the auth/OIDC suites cover the adapter.
- Sentry v11 removed `Scope.clear()`, `sendDefaultPii`, `enableLogs` and `enableMetrics`, and makes
  wide `dataCollection` the default. `src/lib/telemetry/sentryAdapter.ts` passes an explicit
  all-off `dataCollection` block and relies on `scope.setClient(undefined)` to detach the private
  scope. The consent transport adapts to the v11 3-argument `recordDroppedEvent(reason, category,
count)`.
- Run `npm install` in root and `docs` so both lockfiles update together. Rebuild the Mermaid
  renderer through `npm run build`/`npm run test:dev` after dependency changes.

## Checker

`tests/setup/dependency-security.mjs` evaluates the installed tree, audit JSON and build artifacts
against two public inventories:

- `tests/setup/dependency-advisories.json` — GHSA/CVE, package, severity, vulnerable ranges and
  first patched versions (includes historical ranges so fixed advisories stay covered).
- `tests/setup/vendored-dependencies.json` — SHA-256 fingerprints and advisory status for
  versionless embedded copies (Next compiled bundles).

```bash
node tests/setup/dependency-security.mjs --root . --mode installed --output sbom.cdx.json
node tests/setup/dependency-security.mjs --root . --mode artifact --dist .next \
  --renderer public/renderer/mermaid.html --output runtime.cdx.json
node tests/setup/dependency-security.mjs --root . --mode audit --audit audit.json
```

Exit codes: `0` clean and complete, `1` vulnerable copy detected, `2` incomplete/blocked evidence
(missing file, lock/installed drift, unknown vendored hash, malformed/truncated audit JSON).

Output is a sanitized CycloneDX 1.6 BOM with PURL (scoped package names keep their `/` namespace
separator), version, license, path, SHA-256 and evidence status per component, dependency edges
(limited to emitted components), and detected vulnerabilities. The checker never reads env
secrets, installs packages, or runs a server.

Installed mode verifies that every lockfile entry exists on disk at the locked version and blocks
any installed package that is absent from the lockfile. Any drift, missing package or unknown
vendored hash is `BLOCKED` (`2`). Audit mode requires `auditReportVersion: 2`, a `vulnerabilities`
object and numeric `metadata.vulnerabilities` whose severity counts sum to `total`; error text,
empty JSON, contradictory counts or partial output is `BLOCKED`, never a clean bill. Artifact mode
hashes vendored copies in the supplied dist tree, hashes trace-resolved compiled dependencies
outside that tree against the same inventory, and verifies the renderer fingerprint against the
current build/dependency evidence before marking it verified.

`tests/unit/auth/dependency-advisories.test.ts` covers the version boundaries, each affected copy
path, drift/unknown/missing evidence, audit validation and artifact scanning. The former pure
security E2E deployment spec (including OP-12) was removed with the rest of the dedicated security
suite; the checker and unit tests carry that coverage now.

## Runtime safety guards

`tests/unit/auth/dependency-runtime-guards.test.ts` pins the behavior that makes the patched
libraries safe, independent of version numbers:

- glob/minimatch: literal `!`, `#`, backslash-escaped braces and `magicalBraces` match literally;
  `braceExpandMax` caps expansion, including `optimizationLevel: 2` `**/..` expansion.
- zod: oversized constrained arrays/sets/maps reject (`too_big`) before visiting elements, sync and
  async; unconstrained collections still work.
- ws: automatic pong responses are bounded by `maxPendingAutoPongs`; the next ping terminates the
  connection instead of queueing unbounded pongs.

## Windows spawn verification

`tests/setup/windows-spawn-security.cjs` checks the cross-spawn batch-argument fixes
(GHSA-ghv9-86vm-4v8m and related Windows command/argument injection advisories) against the root
copy and Next's embedded copy.

On Windows it runs real spawn tests in a temp directory: executable and batch positives, exact
argv preservation for spaces, trailing dots, `%VAR%`, `!VAR!`, quotes, backslashes and shell
metacharacters, `TypeError` on line breaks, and no injection marker file. On Linux it verifies the
patched escape helpers and `/e:on /v:off` source provenance only — this is not Windows
exploitation evidence. The Next embedded copy currently fails these checks and keeps the release
blocked. Because it must fail until Next ships patched bytes, the script is run explicitly and is
not wired into the blocking PR job yet; a mandatory Windows job belongs with the Next fix.

## Verification gates after dependency changes

```bash
npm ci --no-fund --audit=false
npm --prefix docs ci --no-fund --audit=false
npx vitest run tests/unit/auth/dependency-advisories.test.ts \
  tests/unit/auth/dependency-runtime-guards.test.ts tests/unit/telemetry
node tests/setup/dependency-security.mjs --root . --mode installed --output sbom.cdx.json
npm audit --json
npm --prefix docs audit --json
npm run docs:build
npm run prepush
```

A clean install must be used for proof; do not certify a stale `node_modules`. The current tree
still returns non-zero from the checker and Windows script because Next's embedded copies are
unpatched. Keep the ticket blocked until an immutable Next 16-compatible artifact with verified
hashes and provenance replaces them (and until docs' `html-minifier-terser`/`domutils` chains have
compatible upstream fixes).

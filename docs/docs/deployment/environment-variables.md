---
sidebar_position: 3
---

# Environment variables

For local development, copy `.env.example` to `.env` and edit that file. Do not use `.env.local`. A deployed stack uses the same `.env` file, because Docker Compose reads it by default.

Workspace mode uses environment variables only. Set the System and Workspace variables below, then restart. There is no Settings UI for these values.

## Quick reference

- [`ALLOWED_DEV_ORIGINS`](#allowed_dev_origins)
- [`MODE`](#mode)
- [`BASE_URL`](#base_url)
- [`AUTH_SECRET`](#auth_secret)
- [`AUDIT_IP_PEPPER`](#audit_ip_pepper)
- [`MONGODB_URI`](#mongodb_uri)
- [`AUTH_OIDC_ISSUER`](#auth_oidc_issuer)
- [`AUTH_OIDC_CLIENT_ID`](#auth_oidc_client_id)
- [`AUTH_OIDC_CLIENT_SECRET`](#auth_oidc_client_secret)
- [`AUTH_OIDC_TRUST_UNVERIFIED_EMAIL`](#auth_oidc_trust_unverified_email)

## Local setup

```bash
cp .env.example .env
# edit .env, then restart `npm run dev`
```

Next.js loads `.env` automatically. Keep secrets out of git. Git ignores `.env`.

## Dev settings

### `ALLOWED_DEV_ORIGINS`

<p className="env-var-status"><span className="env-var-badge env-var-badge--optional">Optional</span></p>

Development only. This is a comma-separated list of extra origins for the Next.js dev server. Use it when you develop over Tailscale or a similar setup:

```bash
ALLOWED_DEV_ORIGINS=*.mytail.ts.net,my-machine.mytail.ts.net
```

## System settings

### `MODE`

<p className="env-var-status"><span className="env-var-badge env-var-badge--optional">Optional</span></p>

Set to `STANDALONE`, `DEMO`, or `WORKSPACE`. Defaults to `STANDALONE`. See [Modes](../access/modes).

### `BASE_URL`

<p className="env-var-status"><span className="env-var-badge env-var-badge--required">Required</span></p>

Set this to the full public URL of the app:

```bash
BASE_URL=https://acme.example.com
```

LiveMaid uses this URL for OIDC callbacks, server-side redirects, and links in the browser. It must match the address in the browser exactly, including in local development. Saving changes checks that the browser's `Origin` matches it. For local development at the root, set `BASE_URL=http://localhost:3434`.

LiveMaid is deployed at `/`, and the prebuilt Docker image reads `BASE_URL` at container start. When you build the image yourself, Compose also passes `BASE_URL` to the build; rebuild with `docker compose up -d --build` after changing `BASE_URL` so build and runtime stay in sync.

### `MONGODB_URI`

<p className="env-var-status"><span className="env-var-badge env-var-badge--required">Required</span></p>

MongoDB stores users, workspaces, memberships, audit logs, and preferences for each user.

```bash
MONGODB_URI=mongodb://mongo:27017/livemaid
```

- Preferences use MongoDB in every mode. If MongoDB is unavailable, the preferences API returns `503` and the settings UI stores values in browser storage only.
- Workspace mode uses MongoDB for accounts, memberships, and audit logs.

LiveMaid stores diagrams and folders on disk in every mode. MongoDB does not store diagrams. Point `MONGODB_URI` at the MongoDB container in the same Compose stack or at an external database. See the [Quick start](./docker).

Prefer a `mongodb://` URI with explicit hosts. The bundled MongoDB driver still has an open SRV-lookup advisory that is fixed only in the next major driver release; an SRV/Atlas deployment needs a verified DNS path until that upgrade.

## Workspace settings

Set `MODE=WORKSPACE`, configure MongoDB under System settings, and provide the OIDC credentials under Authentication to enable workspace mode. If OIDC or MongoDB is missing, LiveMaid fails closed instead of serving on-disk data anonymously. There is no Settings UI for these values.

### Authentication

These settings configure authentication. In workspace mode, `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`, and `AUTH_OIDC_CLIENT_SECRET` sign users in with an external identity provider (OIDC).

#### `AUTH_SECRET`

<p className="env-var-status"><span className="env-var-badge env-var-badge--optional">Optional</span></p>

Session signing secret for Auth.js. Leave it empty to let LiveMaid generate one and persist it under `data/.livemaid/`. Set it only when you need to pin or rotate the value. Deployments whose `data/` filesystem is replaced on deploy (for example Railway containers) must set it explicitly, or every deploy generates a new secret and invalidates all sessions.

#### `AUDIT_IP_PEPPER`

<p className="env-var-status"><span className="env-var-badge env-var-badge--optional">Optional</span></p>

Pepper used when hashing IP addresses in audit logs. Leave it empty to let LiveMaid generate one and persist it under `data/.livemaid/`. Set it only when you need to pin or rotate the value. Deployments whose `data/` filesystem is replaced on deploy must set it explicitly to keep audit IP hashes consistent.

Register this callback URL with your identity provider: `<BASE_URL>/api/auth/callback/oidc`.

#### `AUTH_OIDC_ISSUER`

<p className="env-var-status"><span className="env-var-badge env-var-badge--required">Required when workspace mode is on</span></p>

The OIDC issuer URL, for example `https://idp.example.com`. The issuer must expose `/.well-known/openid-configuration`.

#### `AUTH_OIDC_CLIENT_ID`

<p className="env-var-status"><span className="env-var-badge env-var-badge--required">Required when workspace mode is on</span></p>

The OIDC client ID that your identity provider issues to LiveMaid.

#### `AUTH_OIDC_CLIENT_SECRET`

<p className="env-var-status"><span className="env-var-badge env-var-badge--required">Required when workspace mode is on</span></p>

The OIDC client secret that goes with `AUTH_OIDC_CLIENT_ID`. Keep it secret, like other secrets.

#### `AUTH_OIDC_TRUST_UNVERIFIED_EMAIL`

<p className="env-var-status"><span className="env-var-badge env-var-badge--optional">Optional</span></p>

Off by default. Set it to `true` (or `1` / `yes`) only for an issuer that signs the user in but leaves `email_verified` out of the ID token, as Cloudflare Access does. LiveMaid then trusts the issuer's email even though the claim is missing. An explicit `email_verified: false` is always denied. A pending invite is claimed by email address, so only enable this for an issuer that controls email verification.

See [Modes](../access/modes) to compare standalone, demo, and workspace modes. See [Permissions](../access/permissions) to learn who can see which diagrams.

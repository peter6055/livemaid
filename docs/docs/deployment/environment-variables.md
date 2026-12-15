---
sidebar_position: 3
---

# Environment variables

For local development, copy `.env.example` to `.env` and edit that file. Do not use `.env.local`. A deployed stack uses the same `.env` file, because Docker Compose reads it by default.

Workspace mode uses environment variables only. Set the System, Workspace, and Authentication variables below, then restart. There is no Settings UI for these values.

## Quick reference

| Variable                           | Required                           | Description                                                                                                               |
| ---------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `ALLOWED_DEV_ORIGINS`              | No                                 | Extra origins the Next.js dev server allows, separated by commas.                                                         |
| `DEMO_MODE`                        | No                                 | Set to `true` for a read-only demo instance. See [Demo mode](../access/modes#demo-mode).                                  |
| `BASE_URL`                         | For sub-path setups                | Full public URL of the app, with any reverse-proxy prefix. For example, `https://example.com/livemaid`.                   |
| `AUTH_SECRET`                      | No                                 | Session signing secret.                                                                                                   |
| `AUDIT_IP_PEPPER`                  | No                                 | Pepper for audit IP hashes.                                                                                               |
| `MONGODB_URI`                      | For preferences and workspace mode | MongoDB connection string. Preferences need it in every mode. Workspace mode uses it for accounts and audit logs.         |
| `WORKSPACES_ENABLED`               | For workspace mode                 | Set to `true`, `1`, or `yes`. Also needs MongoDB and OIDC.                                                                |
| `AUTH_OIDC_ISSUER`                 | For workspace mode                 | OIDC issuer URL. The issuer must expose `/.well-known/openid-configuration`.                                              |
| `AUTH_OIDC_CLIENT_ID`              | For workspace mode                 | OIDC client ID.                                                                                                           |
| `AUTH_OIDC_CLIENT_SECRET`          | For workspace mode                 | OIDC client secret.                                                                                                       |
| `AUTH_OIDC_TRUST_UNVERIFIED_EMAIL` | No                                 | Trust the issuer's email when `email_verified` is missing, for example with Cloudflare Access. `false` is never accepted. |

## Local setup

```bash
cp .env.example .env
# edit .env, then restart `npm run dev`
```

Next.js loads `.env` automatically. Keep secrets out of git. Git ignores `.env`.

## Dev settings

### `ALLOWED_DEV_ORIGINS`

Development only. This is a comma-separated list of extra origins for the Next.js dev server. Use it when you develop over Tailscale or a similar setup:

```bash
ALLOWED_DEV_ORIGINS=*.mytail.ts.net,my-machine.mytail.ts.net
```

### `DEMO_MODE`

Set it to `true` to turn on a read-only demo. See [Demo mode](../access/modes#demo-mode).

## System settings

### `BASE_URL`

Set this if people reach LiveMaid at a public URL that differs from the container's internal address. Set it in particular if a reverse proxy serves LiveMaid under a sub-path, for example `https://example.com/livemaid/`. Use the full public URL, prefix included:

```bash
BASE_URL=https://example.com/livemaid
```

LiveMaid uses this URL for OIDC callbacks, server-side redirects, and links in the browser. Next.js also puts the path into `basePath` at build time. Your reverse proxy must pass the prefix through unchanged. A request to `https://example.com/livemaid/login` must reach the container as `/livemaid/login`. If you change the path, rebuild the app.

For local development at the root, leave `BASE_URL` unset (`http://localhost:3434`).

Auth.js sets its own `basePath` from the path in `AUTH_URL`, for example `/livemaid/api/auth`. The auth route rewrites requests to that path when needed. This keeps the proxy prefix in OIDC `redirect_uri` values.

### `MONGODB_URI`

MongoDB stores users, workspaces, memberships, audit logs, and preferences for each user.

```bash
MONGODB_URI=mongodb://mongo:27017/livemaid
```

- **Preferences** need it in every mode, including standalone. Without it, the preferences API returns `503`. The settings UI then stores values in browser storage only.
- **Workspace mode** needs it for accounts, memberships, and audit logs. Without it, or without the OIDC values, LiveMaid stays in no-auth / local mode.

LiveMaid stores diagrams and folders on disk in every mode. MongoDB does not store diagrams. Point `MONGODB_URI` at the MongoDB container in the same Compose stack or at an external database. See the [Quick start](./docker).

## Workspace settings

Workspace mode needs the MongoDB settings under System settings above, the setting below, and the OIDC credentials under Authentication settings below.

If a required value is missing, or `WORKSPACES_ENABLED` is not truthy, LiveMaid stays in no-auth / local mode. There is no Settings UI for these values.

See [Modes](../access/modes) to compare standalone, workspace, and demo modes. See [Permissions](../access/permissions) to learn who can see which diagrams.

### `WORKSPACES_ENABLED`

Set it to `true`, `1`, or `yes`. Case does not matter. Without this setting, LiveMaid stays in no-auth / local mode, even if MongoDB and OIDC are set up.

## Authentication settings

These settings sign users in with an external identity provider (OIDC). Workspace mode needs the first three environment variables below: `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`, and `AUTH_OIDC_CLIENT_SECRET`.

Register this callback URL with your identity provider: `<public URL>/api/auth/callback/oidc`.

### `AUTH_OIDC_ISSUER`

The OIDC issuer URL, for example `https://idp.example.com`. The issuer must expose `/.well-known/openid-configuration`.

### `AUTH_OIDC_CLIENT_ID`

The OIDC client ID that your identity provider issues to LiveMaid.

### `AUTH_OIDC_CLIENT_SECRET`

The OIDC client secret that goes with `AUTH_OIDC_CLIENT_ID`. Keep it secret, like other secrets.

### `AUTH_OIDC_TRUST_UNVERIFIED_EMAIL`

Optional, and off by default. Set it to `true` (or `1` / `yes`) only for an issuer that signs the user in but leaves `email_verified` out of the ID token, as Cloudflare Access does. LiveMaid then trusts the issuer's email even though the claim is missing. An explicit `email_verified: false` is always denied. A pending invite is claimed by email address, so only enable this for an issuer that controls email verification.

---
sidebar_position: 4
---

# Upgrade from 1.x to 2.x

LiveMaid 2.x adds optional sign-in and shared workspaces. It also tightens how the app checks incoming changes. If you stay on a standalone install, your diagrams and folders in `./data` keep working as they are. There is no import step.

This page lists what changed and the few settings you need to check before you upgrade.

## What changed

| Area                | 1.x                              | 2.x                                                                 |
| ------------------- | -------------------------------- | ------------------------------------------------------------------- |
| Sign-in             | None                             | Optional workspace mode with OIDC sign-in and roles. Off by default |
| Diagram storage     | `./data` JSON files and `./demo` | Same. MongoDB never stores diagrams                                 |
| Preferences         | Browser `localStorage` only      | Stored in MongoDB per user; browser cache is the fallback           |
| Saving changes      | No origin check                  | Requires `BASE_URL` to match the address in the browser             |
| Config file         | `.env.local` allowed             | One `.env` file for local dev, Docker Compose, and deployment       |
| Export button       | In the editor header             | Removed                                                             |
| Hidden state folder | None                             | `./data/.livemaid/` holds generated secrets, locks, and audit state |
| Node.js             | 20 or newer                      | 20.18.1 or newer                                                    |

## Before you upgrade

1. Back up your `./data` folder, your `.env` file, and (if you use Docker) your Compose file.
2. If you pull `ghcr.io/peter6055/livemaid:latest`, note that it now points at 2.x. Pin the 1.x tag for now if you need an easy rollback.
3. Stop the app while you swap the image or restart with new settings.

## Upgrade a standalone install

Most 1.x users run standalone. Do these steps.

### 1. Set `BASE_URL`

Every deployment must now set `BASE_URL` to the exact address people use in the browser:

```bash
# local development
BASE_URL=http://localhost:3434

# public server
BASE_URL=https://diagrams.example.com
```

Without it, create, save, and delete return `503 Mutation origin configuration unavailable`. If it does not exactly match the browser address, they return `403 Untrusted mutation origin`.

### 2. Keep your data folder writable

Your existing `./data` volume works as-is. The container still runs as user `1001`. Make sure that user can write to the folder:

```bash
sudo chown -R 1001:1001 ./data
```

### 3. Add MongoDB

MongoDB is not required to keep using your diagrams. Add it if you want your theme and dashboard settings to follow the account across browsers.

Set `MONGODB_URI` in `.env`, then restart. Without it, settings stay in the browser and the preferences API returns `503`. Your old 1.x browser layout settings are not carried over, so those reset once.

### 4. Start and check

Start the app, open the dashboard, and save a change to a diagram. If the save works, the upgrade is done.

## If you already used OIDC workspace sign-in

Only deployments that already stored workspace accounts in MongoDB need this; standalone installs do not.

2.x requires a unique `account_subject_unique` index on `accounts {provider, providerAccountId}` and pins the first OIDC issuer in `authConfiguration`. An older install can have a non-unique index on the same keys. MongoDB cannot create the unique index while that one exists, so readiness returns `503` and sign-in stops until an operator replaces it. Runtime never drops the old index itself because duplicate subjects may exist.

Stop writes and back up MongoDB first. Then run the script from the repository (it never deduplicates accounts):

```bash
# inspect only
node scripts/replace-account-subject-index.mjs --verify

# replace the index; refuses while duplicate subjects exist
node scripts/replace-account-subject-index.mjs --apply
```

If accounts already exist without a stored issuer binding, login fails closed until the operator binds it explicitly. The issuer must match `AUTH_OIDC_ISSUER` if that variable is set:

```bash
node scripts/replace-account-subject-index.mjs --set-issuer "$AUTH_OIDC_ISSUER" --confirm
```

Changing the issuer later is refused; the script is idempotent for the same issuer. A fresh 2.x workspace does not need either command: startup creates the unique index and the first clean login writes the issuer binding.

## If something goes wrong

| Symptom                                           | Check                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------- |
| `503 Mutation origin configuration unavailable`   | `BASE_URL` is missing, malformed, or uses HTTP in production workspace mode |
| `403 Untrusted mutation origin`                   | `BASE_URL` does not exactly match the browser address                       |
| Saving works in one browser tab but not from curl | Add the matching `Origin` header                                            |
| `503` from preferences, settings stay local       | `MONGODB_URI` is unset or MongoDB is unreachable                            |
| `EACCES` or permission errors on `./data`         | `sudo chown -R 1001:1001 ./data`                                            |
| Login loops or sessions drop                      | `./data/.livemaid/` secrets are missing or were replaced                    |

## Related

- [Modes: standalone, workspace, and demo](../access/modes)
- [Permissions and visibility](../access/permissions)
- [Environment variables](./environment-variables)
- [Quick start](./docker)

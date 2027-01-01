---
sidebar_position: 4
---

# Upgrade from 1.x to 2.x

## What is new in 2.x

- **Sign-in is optional.** Standalone mode (no sign-in) keeps working exactly as before. Turn it on with `MODE=WORKSPACE`.
- **Your diagrams stay yours.** In workspace mode you see and edit only the diagrams and folders you created. Joining a workspace does not share your diagrams with the team.
- **Admins manage the team, not the diagrams.** Admins invite people, change roles, and remove members. They cannot see another member's diagrams.
- **Your settings follow your account.** With MongoDB set up, your theme and dashboard settings carry across browsers.

LiveMaid 2.x also tightens how the app checks incoming changes. This page lists what changed and the few settings you need to check before you upgrade.

## What changed

| Area                | 1.x                              | 2.x                                                                 |
| ------------------- | -------------------------------- | ------------------------------------------------------------------- |
| Sign-in             | None                             | Optional workspace mode with OIDC sign-in and roles. Off by default |
| Diagram storage     | `./data` JSON files and `./demo` | Same. MongoDB never stores diagrams                                 |
| Preferences         | Browser `localStorage` only      | Stored in MongoDB per user; browser cache is the fallback           |
| Saving changes      | No origin check                  | Requires `BASE_URL` to match the address in the browser             |
| Config file         | `.env.local` allowed             | One `.env` file for local dev, Docker Compose, and deployment       |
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

:::info
MongoDB is not a breaking change yet: if you skip it, your diagrams keep working and your settings stay in the browser. Future versions will strictly require MongoDB, so treat this as a required step in the v2 upgrade.
:::

Set `MONGODB_URI` in `.env`, then restart. Without it, settings stay in the browser and the preferences API returns `503`. Your old 1.x browser layout settings are not carried over, so those reset once.

### 4. Set up authentication (optional)

Skip this step if you want to keep using LiveMaid without signing in. To require sign-in, set `MODE=WORKSPACE` in `.env`, configure MongoDB as described in step 3, and follow [Authentication in the environment variables guide](./environment-variables#authentication) to set up OIDC.

### 5. Put Nginx in front (optional)

If you serve LiveMaid through a reverse proxy, such as Nginx, make sure `BASE_URL` matches the public HTTPS address and that the proxy forwards the browser's `Host` and origin headers. Use the [Nginx config](./nginx#nginx-config) as a starting point, then run `sudo nginx -t` and reload Nginx.

### 6. Start and check

Start the app, open the dashboard, and save a change to a diagram. If the save works, the upgrade is done. If the dashboard warns that some diagrams could not be listed because their stored version history could not be validated, the original files were not changed and the other diagrams remain usable. Back up `./data`, then correct or restore the affected file before opening it again.

## If something goes wrong

| Symptom                                           | Check                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------- |
| `503 Mutation origin configuration unavailable`   | `BASE_URL` is missing, malformed, or uses HTTP in production workspace mode |
| `403 Untrusted mutation origin`                   | `BASE_URL` does not exactly match the browser address                       |
| Saving works in one browser tab but not from curl | Add the matching `Origin` header                                            |
| `503` from preferences, settings stay local       | `MONGODB_URI` is unset or MongoDB is unreachable                            |
| `EACCES` or permission errors on `./data`         | `sudo chown -R 1001:1001 ./data`                                            |
| Login loops or sessions drop                      | `./data/.livemaid/` secrets are missing or were replaced                    |
| Dashboard warns a diagram's history is invalid    | Back up `./data`, then correct or restore that file; it was left unchanged  |

## Related

- [Modes: standalone, workspace, and demo](../access/modes)
- [Permissions and visibility](../access/permissions)
- [Environment variables](./environment-variables)
- [Quick start](./docker)

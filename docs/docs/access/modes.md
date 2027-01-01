---
sidebar_position: 1
---

# Modes: standalone, demo, and workspace

LiveMaid uses one setting, `MODE`, with three values: `STANDALONE`, `DEMO`, and `WORKSPACE`. The mode sets sign-in, diagram storage, visibility, and whether LiveMaid saves writes. Switching modes never changes the owner of a diagram or folder.

## At a glance

|             | Standalone               | Demo                      | Workspace                                                                               |
| ----------- | ------------------------ | ------------------------- | --------------------------------------------------------------------------------------- |
| **For**     | One local user           | Public read-only showcase | A team on a shared instance                                                             |
| **Sign-in** | None                     | None                      | OIDC (Auth.js)                                                                          |
| **Data**    | `./data`                 | `./demo` (read-only)      | `./data` + MongoDB for accounts/workspaces                                              |
| **Writes**  | Saved                    | Blocked                   | Saved for records you can access                                                        |
| **Can see** | All diagrams and folders | Everything in `./demo`    | Your own records; admins also see standalone-era records ([Permissions](./permissions)) |
| **Config**  | `MODE=STANDALONE`        | `MODE=DEMO`               | `MODE=WORKSPACE`, `MONGODB_URI`, `AUTH_OIDC_*`                                          |

## How the mode is chosen

Set `MODE` in `.env` to one of the three values:

```bash
MODE=STANDALONE
MODE=DEMO
MODE=WORKSPACE
```

- **Standalone** is the default. No sign-in; all diagrams and folders in `./data` are visible and editable.
- **Demo** is a public, read-only showcase. No sign-in; LiveMaid reads `./demo` and never saves writes.
- **Workspace** needs `MODE=WORKSPACE`, a MongoDB connection, and all three `AUTH_OIDC_*` values. Login is required.

LiveMaid reads the mode at runtime, so restart the app after you change `.env`. You do not need to rebuild it.

## Switching modes

1. Stop the app.
2. Set `MODE` in `.env`. For `WORKSPACE`, also set `MONGODB_URI` and `AUTH_OIDC_*`.
3. Start the app again.

For workspace mode, also register `<BASE_URL>/api/auth/callback/oidc` with your identity provider. Then sign in: the first account creates the workspace and becomes its owner; later users must be invited.

:::warning
Switching to standalone turns off access control. Anyone who can reach the instance can see and change every diagram and folder, including records created in a workspace.
:::

Switching modes never changes ownership. Standalone-era diagrams (no owner/workspace) stay readable and editable by workspace owners and admins; members cannot see them. See [Permissions](./permissions).

## Related

- [Permissions and visibility](./permissions)
- [Environment variables](../deployment/environment-variables)

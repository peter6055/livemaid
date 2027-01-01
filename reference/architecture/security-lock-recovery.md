# Security lock recovery

LiveMaid serializes every supported membership grant/revocation under one durable
`securityLocks` document per workspace (`workspace:<24-hex>`). The lock has two phases:

- `admitting`: every actor/workspace/target/count read has run, no business write yet.
- `writing`: an owner-CAS transitioned the row before the first business write.

There is no TTL, lease expiry, age-based takeover or process-local mutex. An uncertain owner keeps
exclusion until the exact owner recovers it. A crashed request therefore blocks that workspace until
an operator completes the fence-and-reconcile procedure below; it never silently unblocks on a timer.

## When recovery is required

- A request failed or timed out after `markWriteStarted()` (the API answers `503`).
- The process died while holding a `workspace:<id>` row in `writing` (or during the marker CAS).
- The row's `acquiredAt` is old. Age is **not** evidence of death and must never be used to steal it.

## Mandatory fence

1. Stop every application worker and prevent supervisor restart (deploy scale-to-zero / stop unit).
2. Deny application writers at the ingress and the database network/credential boundary; keep one
   exclusive maintenance principal.
3. Drain and terminate outstanding matching Mongo operations/sessions. The application clients are
   tagged `appName: livemaid-<deploymentId>` (`src/lib/db/client.ts`). Use `currentOp`/`killOp` or
   session termination, then verify no matching operation remains while the fence is enforced.
4. A PID check, one momentary empty `currentOp`, elapsed time or an `--assume-dead` flag is **not**
   sufficient evidence.

## Reconcile decision

Run the script only inside the fence. Dry run is the default.

```bash
RECOVERY_FENCE_CONFIRMED=1 node scripts/recover-security-lock.mjs \
  --key workspace:<24hex> \
  --owner-token <ownerToken from the row> \
  --operation-id <operationId from the row> \
  --app-name livemaid-<deploymentId>
# then repeat with --apply only after the report is understood
```

The script scans, after the fence:

- `securityLocks` for the exact `_id`, `ownerToken`, `operationId` tuple.
- `mutationJournal` for `_id = operationId`.
- `_mutation.operationId` markers in `users`, `workspaces`, `memberships`, `accounts`,
  `userPreferences`, and `metadata.operationId` in `auditLogs`.

Outcomes:

| State                                                    | Result                                                |
| -------------------------------------------------------- | ----------------------------------------------------- |
| `writing`/`admitting`, no intent, no target/audit marker | proven pre-business-write abort: CAS-clear is allowed |
| any journal intent exists                                | refuse: run the #255 replay/abort state machine first |
| target or audit marker without a terminal intent         | contradictory: refuse                                 |
| tuple mismatch, unknown phase, CAS delete count ≠ 1      | refuse; leave the row in place                        |

`--apply` first records a sanitized `system.security_lock_recovery` audit entry (key, operationId,
phase, reason; never the owner token) with `w:1, j:true`, then clears with
`deleteOne({_id, ownerToken, operationId})` so an old owner can never clear a newer owner's row. If
the audit insert cannot be acknowledged the script refuses to unlock and leaves the row in place.

Remove the maintenance fence only after the invariant checks pass and the next ordinary
administration request succeeds.

## Database safety

Recovery normally runs against a real deployment database. For tests and drills it refuses any
database name that does not end in `_e2e_auth` unless `--allow-non-e2e` is passed. Never run recovery
against the user's live dev server (`:3434`, tmux `livemaid`).

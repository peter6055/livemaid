# Local audit collector (#256)

The audit collector is an independently administered append-only authority. It holds an Ed25519
receipt key and a ledger HMAC key that the application never receives. Every success audit needs
a signed `prepare` receipt before the Mongo row is inserted and a signed `commit` receipt before
the API can succeed.

## Boundary

| Component        | UID                     | Access                                                                                                              |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| application      | `livemaid`              | read app keyring/token/binding; submit over `/run/livemaid-audit/collector.sock`; no ledger or collector-key access |
| collector        | `livemaid-audit`        | read collector signing/ledger keys; append to the active ledger segment                                             |
| verifier         | `livemaid-audit-verify` | read ledger + public binding only; runs every 60s and a daily `--full` sweep                                        |
| root provisioner | root                    | create/rotate ledger, keys and systemd units; never runs in the app request path                                    |

`livemaid-audit.socket` is root/systemd-owned (`SocketMode=0660`, group `livemaid-audit`). The
collector additionally checks `SO_PEERCRED` and rejects peer UIDs outside
`AUDIT_COLLECTOR_ALLOWED_UIDS`. A POSIX ACL can grant the app UID access without group membership
where `setfacl` is available; this host does not ship it, so socket mode + group + `SO_PEERCRED`
is the enforced transport boundary here (ACL remains an OS prerequisite).

## Provisioning

```sh
install -d -m 0750 /etc/livemaid-audit /var/lib/livemaid-audit
python3 deploy/audit-collector/provision.py \
  --out /etc/livemaid-audit \
  --store "$AUDIT_STORE_ID" \
  --endpoint unix:///run/livemaid-audit/collector.sock \
  --app-uid "$(id -u livemaid)" --app-gid "$(id -g livemaid)" \
  --collector-uid "$(id -u livemaid-audit)" --collector-gid "$(id -g livemaid-audit)"
```

The provisioner creates `ledger/segments.json`, pre-creates `ledger/ledger.0.jsonl` mode `0660`
root:collector and sets the ext4 append-only flag (`+a`), plus `collector.env`/`verify.env`
examples. The collector refuses to start unless it can open the segment with
`O_NOFOLLOW|O_APPEND`, `FS_IOC_GETFLAGS` reports `FS_APPEND_FL`, and (optionally) the inode
owner/group match. It writes and `fsync`s the decision frame **before** signing, then appends and
`fsync`s the exact signed receipt **before** acknowledging.

## Rotation

Quiesce the collector first (stop the service and prove no writer FDs), then:

```sh
python3 deploy/audit-collector/provision.py --out /etc/livemaid-audit --rotate \
  --expected-sequence "$HEAD_SEQUENCE" --expected-hash "$HEAD_CHAIN_HASH"
```

The rotator validates the whole HMAC chain, clears `+a`, changes the sealed segment to `0440`,
sets `+i`, fsyncs, creates the next `+a` segment with a predecessor link and writes a
root-control-signed `rotation.N.json` transition. A torn/interrupted transition keeps every byte;
restore or reconcile before starting the collector. Never truncate a tail or delete a segment.

## Checkpoints and inventory

The collector appends an Ed25519 daily checkpoint per partition at/after 00:05 UTC (including
idle partitions). `head`/`inventory` bind an unpredictable nonce and collector time; `entries`
and inventory are paginated (≤100, ≤64 KiB). A full-history scan is never promised in constant
time: incomplete work must report `unavailable`/`scan_incomplete`.

## Verification

- `livemaid-audit-verify.timer` runs every 60s and at 00:10 UTC (`--full`).
- `getAuditIntegrityReadiness()` (health seam) reports false on tampered/unavailable; a tampered
  partition is never `verified`.
- The application's periodic supervisor (`startAuditIntegritySupervisor`, started after Mongo
  initialisation) verifies active partitions and emits an essential security event on failure.

## What this host cannot prove

- Actual systemd activation and unit sandboxing: the units are validated with
  `systemd-analyze verify` where available, but this environment is not the target host.
- POSIX ACL: `setfacl`/`getfacl` are absent here.
- True WORM/compliance storage: the local reference uses ext4 `+a/+i`; a compliance-WORM
  deployment requires an independently administered object store.

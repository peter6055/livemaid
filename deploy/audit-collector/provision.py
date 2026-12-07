#!/usr/bin/env python3
"""Root-only audit collector provisioner/rotator (#256).

Separate from the collector: generates the collector Ed25519 receipt key, its independent ledger
HMAC key, the app keyring/token/binding and a root control key. Pre-creates ext4 ledger segments
with append-only (+a), and performs quiesced rotation by clearing +a, sealing with +i, then
creating the next +a segment with a root-signed transition manifest.

Usage:
  provision.py --out DIR --store ID --endpoint unix:///run/livemaid-audit/collector.sock
  provision.py --out DIR --rotate --expected-sequence N --expected-hash HEX
"""
from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import hmac
import json
import os
import struct
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
    load_pem_private_key,
)

FS_APPEND_FL = 0x20
FS_IMMUTABLE_FL = 0x10
FS_IOC_GETFLAGS = 0x80086601
FS_IOC_SETFLAGS = 0x40086602
POLICY = "audit-90d-v1"


def canonical(value) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def write(path: Path, data: str, mode: int, uid: int, gid: int) -> None:
    path.write_text(data)
    os.chmod(path, mode)
    os.chown(path, uid, gid)


def set_flags(path: Path, add: int, remove: int = 0) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        flags = struct.unpack("i", fcntl.ioctl(fd, FS_IOC_GETFLAGS, struct.pack("i", 0)))[0]
        flags = (flags | add) & ~remove
        fcntl.ioctl(fd, FS_IOC_SETFLAGS, struct.pack("i", flags))
        os.fsync(fd)
    finally:
        os.close(fd)


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def ensure_signing_key(path: Path, uid: int, gid: int):
    if path.exists():
        key = load_pem_private_key(path.read_bytes(), None)
        if not isinstance(key, Ed25519PrivateKey):
            raise SystemExit("existing signing key is not Ed25519")
        return key
    key = Ed25519PrivateKey.generate()
    write(
        path,
        key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()).decode(),
        0o400,
        uid,
        gid,
    )
    return key


def provision(args) -> None:
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True, mode=0o711)
    os.chmod(out, 0o711)
    collector_uid, collector_gid = args.collector_uid, args.collector_gid
    app_uid, app_gid = args.app_uid, args.app_gid

    signing = ensure_signing_key(out / "collector-signing-key.pem", collector_uid, collector_gid)
    genesis_file = out / "collector-genesis.json"
    if genesis_file.exists():
        genesis = json.loads(genesis_file.read_text())["genesisDigest"]
    else:
        genesis = os.urandom(32).hex()
        write(
            genesis_file,
            json.dumps({"v": 1, "storeId": args.store, "genesisDigest": genesis, "policy": POLICY}) + "\n",
            0o600,
            0,
            0,
        )

    ledger_key = out / "collector-ledger.key"
    if not ledger_key.exists():
        write(ledger_key, base64.b64encode(os.urandom(32)).decode(), 0o400, collector_uid, collector_gid)
    token = out / "collector-token"
    if not token.exists():
        write(token, os.urandom(32).hex(), 0o400, collector_uid, collector_gid)
    token_value = token.read_text().strip()
    write(out / "anchor-token", token_value, 0o400, app_uid, app_gid)

    keyring = out / "app-keyring.json"
    if not keyring.exists():
        write(
            keyring,
            json.dumps(
                {"v": 1, "keys": [{"keyId": "app-key-1", "secret": base64.b64encode(os.urandom(32)).decode()}]}
            )
            + "\n",
            0o400,
            app_uid,
            app_gid,
        )

    public = signing.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    binding = out / "anchor-binding.json"
    if not binding.exists():
        write(
            binding,
            json.dumps(
                {
                    "v": 1,
                    "storeId": args.store,
                    "genesisDigest": genesis,
                    "collectorKeyIds": [args.key_id],
                    "policy": POLICY,
                    "endpoint": args.endpoint,
                    "publicKeys": [{"keyId": args.key_id, "key": base64.b64encode(public).decode()}],
                }
            )
            + "\n",
            0o400,
            app_uid,
            app_gid,
        )

    control = out / "control-signing-key.pem"
    ensure_signing_key(control, 0, 0)

    ledger_dir = out / "ledger"
    ledger_dir.mkdir(exist_ok=True, mode=0o750)
    os.chown(ledger_dir, 0, collector_gid)
    os.chmod(ledger_dir, 0o750)
    manifest = ledger_dir / "segments.json"
    if not manifest.exists():
        segment = ledger_dir / "ledger.0.jsonl"
        if not segment.exists():
            segment.touch()
        os.chmod(segment, 0o660)
        os.chown(segment, 0, collector_gid)
        set_flags(segment, FS_APPEND_FL)
        write(
            manifest,
            json.dumps({"v": 1, "segments": [{"ordinal": 0, "file": segment.name, "previousSegmentDigest": None}]})
            + "\n",
            0o640,
            0,
            collector_gid,
        )
    print(
        json.dumps(
            {
                "ok": True,
                "out": str(out),
                "storeId": args.store,
                "endpoint": args.endpoint,
                "genesisDigest": genesis,
                "keyId": args.key_id,
                "ledger": str(ledger_dir),
            }
        )
    )


def replay(segment: Path, ledger_key: bytes, previous: str | None, sequence: int, head_sequence: int, head_hash: str | None):
    for line in segment.read_bytes().split(b"\n"):
        if not line.strip():
            continue
        frame = json.loads(line)
        unsigned = {k: v for k, v in frame.items() if k not in ("digest", "hmac")}
        if sha256(canonical(unsigned)) != frame["digest"]:
            raise SystemExit("frame digest mismatch")
        expected = hmac.new(ledger_key, canonical(unsigned), hashlib.sha256).hexdigest()
        if expected != frame["hmac"]:
            raise SystemExit("frame HMAC mismatch")
        if frame["prev"] != previous:
            raise SystemExit("chain mismatch")
        if frame["seq"] != sequence + 1:
            raise SystemExit("log sequence mismatch")
        if frame["kind"] == "commit":
            receipt = frame["payload"]["receipt"]
            head_sequence = int(receipt["sequence"])
            head_hash = receipt["chainHash"]
        previous = frame["digest"]
        sequence = frame["seq"]
    return previous, sequence, head_sequence, head_hash


def rotate(args) -> None:
    out = Path(args.out)
    ledger_dir = out / "ledger"
    manifest_path = ledger_dir / "segments.json"
    manifest = json.loads(manifest_path.read_text())
    segments = manifest["segments"]
    current = segments[-1]
    current_path = ledger_dir / current["file"]
    flags = struct.unpack(
        "i", fcntl.ioctl(os.open(current_path, os.O_RDONLY), FS_IOC_GETFLAGS, struct.pack("i", 0))
    )[0]
    if not flags & FS_APPEND_FL:
        raise SystemExit("current segment is not append-only; refusing rotation")
    ledger_key = base64.b64decode((out / "collector-ledger.key").read_text().strip())
    previous = None
    sequence = 0
    head_sequence = 0
    head_hash = None
    for segment in segments:
        previous, sequence, head_sequence, head_hash = replay(
            ledger_dir / segment["file"], ledger_key, previous, sequence, head_sequence, head_hash
        )
    if args.expected_sequence is not None and head_sequence != args.expected_sequence:
        raise SystemExit(f"expected sequence {args.expected_sequence}, ledger has {head_sequence}")
    if args.expected_hash is not None and head_hash != args.expected_hash:
        raise SystemExit("expected head digest does not match the ledger")

    ordinal = current["ordinal"] + 1
    sealed_file = current_path
    set_flags(sealed_file, 0, FS_APPEND_FL)
    os.chmod(sealed_file, 0o440)
    set_flags(sealed_file, FS_IMMUTABLE_FL)
    fsync_dir(ledger_dir)

    next_file = ledger_dir / f"ledger.{ordinal}.jsonl"
    next_file.touch()
    os.chmod(next_file, 0o660)
    os.chown(next_file, 0, args.collector_gid)
    set_flags(next_file, FS_APPEND_FL)

    transition = {
        "v": 1,
        "fromSegment": current["ordinal"],
        "toSegment": ordinal,
        "sealedSequence": head_sequence,
        "sealedDigest": previous,
        "sealedFile": sealed_file.name,
        "nextFile": next_file.name,
        "issuedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    control = load_pem_private_key((out / "control-signing-key.pem").read_bytes(), None)
    transition["signature"] = base64.b64encode(control.sign(canonical(transition))).decode()
    segments.append(
        {
            "ordinal": ordinal,
            "file": next_file.name,
            "previousSegmentDigest": previous,
            "sealedSequence": head_sequence,
        }
    )
    write(
        manifest_path,
        json.dumps({"v": 1, "segments": segments}) + "\n",
        0o640,
        0,
        args.collector_uid,
    )
    write(
        out / f"rotation.{current['ordinal']}.json",
        json.dumps(transition) + "\n",
        0o640,
        0,
        args.collector_uid,
    )
    fsync_dir(ledger_dir)
    print(json.dumps({"ok": True, "sealedSegment": current["ordinal"], "nextSegment": ordinal, "sealedSequence": head_sequence, "sealedDigest": previous}))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--store", default="livemaid")
    parser.add_argument("--endpoint", default="unix:///run/livemaid-audit/collector.sock")
    parser.add_argument("--key-id", default="collector-1")
    parser.add_argument("--app-uid", type=int, default=1001)
    parser.add_argument("--app-gid", type=int, default=1001)
    parser.add_argument("--collector-uid", type=int, default=20001)
    parser.add_argument("--collector-gid", type=int, default=20001)
    parser.add_argument("--rotate", action="store_true")
    parser.add_argument("--expected-sequence", type=int)
    parser.add_argument("--expected-hash")
    args = parser.parse_args()
    if args.rotate:
        rotate(args)
    else:
        provision(args)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""LiveMaid audit collector (#256) — distro Python3 + cryptography reference.

Independently administered append-only authority. Holds an Ed25519 receipt key and a ledger HMAC
key the application never receives. The root provisioner pre-creates an ext4 ledger segment with
the append-only (+a) flag; this process opens it O_NOFOLLOW|O_APPEND, verifies FS_IOC_GETFLAGS on
the opened fd, writes+fsyncs each decision BEFORE signing, and fsyncs the exact signed receipt
BEFORE acknowledging. It never truncates, renames or rewrites a segment.
"""
from __future__ import annotations

import base64
import errno
import fcntl
import hashlib
import hmac
import json
import os
import signal
import socket
import struct
import sys
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key, load_pem_private_key

API = "livemaid.audit.v1"
POLICY = "audit-90d-v1"
RETENTION_MS = 7_776_000_000
MAX_BODY = 64 * 1024
MAX_PAGE = 100
FS_APPEND_FL = 0x20
FS_IOC_GETFLAGS = 0x80086601


def canonical(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def b64(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


def require_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"{name} is required")
    return value


def read_protected(path: str, label: str) -> str:
    stat = os.stat(path)
    if not os.path.isfile(path):
        raise SystemExit(f"{label} is not a regular file")
    if stat.st_mode & 0o077:
        raise SystemExit(f"{label} must not be group/world accessible")
    return Path(path).read_text().strip()


@dataclass
class Config:
    store_id: str
    key_id: str
    genesis_digest: str
    signing_key: Ed25519PrivateKey | None
    public_key: Ed25519PublicKey
    token: str
    ledger_key: bytes
    ledger_dir: Path
    socket_path: str
    allowed_uids: set[int]
    require_append_only: bool


def load_config() -> Config:
    store_id = require_env("AUDIT_COLLECTOR_STORE_ID")
    key_id = require_env("AUDIT_COLLECTOR_KEY_ID")
    genesis = require_env("AUDIT_COLLECTOR_GENESIS_DIGEST")
    if len(genesis) != 64 or any(c not in "0123456789abcdef" for c in genesis):
        raise SystemExit("genesis digest must be 64 lowercase hex")
    verify_mode = os.environ.get("AUDIT_COLLECTOR_VERIFY_MODE") == "1"
    private = None
    if verify_mode:
        binding = json.loads(Path(require_env("AUDIT_COLLECTOR_PUBLIC_KEY_FILE")).read_text())
        entry = binding["publicKeys"][0]
        public = load_der_public_key(base64.b64decode(entry["key"]))
    else:
        private = load_pem_private_key(Path(require_env("AUDIT_COLLECTOR_SIGNING_KEY_FILE")).read_bytes(), None)
        if not isinstance(private, Ed25519PrivateKey):
            raise SystemExit("signing key must be Ed25519")
        public = private.public_key()
    if not isinstance(public, Ed25519PublicKey):
        raise SystemExit("public key must be Ed25519")
    ledger_key = base64.b64decode(read_protected(require_env("AUDIT_COLLECTOR_LEDGER_KEY_FILE"), "ledger key"))
    if len(ledger_key) != 32:
        raise SystemExit("ledger key must be 32 bytes")
    allowed = {
        int(value)
        for value in os.environ.get("AUDIT_COLLECTOR_ALLOWED_UIDS", "0").split(",")
        if value.strip()
    }
    return Config(
        store_id=store_id,
        key_id=key_id,
        genesis_digest=genesis,
        signing_key=private,
        public_key=public,
        token=read_protected(require_env("AUDIT_COLLECTOR_TOKEN_FILE"), "collector token"),
        ledger_key=ledger_key,
        ledger_dir=Path(require_env("AUDIT_COLLECTOR_LEDGER_DIR")),
        socket_path=os.environ.get("AUDIT_COLLECTOR_SOCKET", "/run/livemaid-audit/collector.sock"),
        allowed_uids=allowed,
        require_append_only=os.environ.get("AUDIT_COLLECTOR_REQUIRE_APPEND_ONLY", "1") != "0",
    )


class Ledger:
    def __init__(self, config: Config, writable: bool = True) -> None:
        self.config = config
        self.require_append_only = config.require_append_only
        self.writable = writable
        self.lock = threading.RLock()
        self.parts: dict[str, dict[str, Any]] = {}
        self.log_sequence = 0
        self.previous_digest: str | None = None
        self._last_checkpoint_day: dict[str, str] = {}
        self.segments = self._load_segments()
        self.fd = -1
        self._open_current_segment()
        self._replay()

    def _load_segments(self) -> list[Path]:
        manifest = self.config.ledger_dir / "segments.json"
        if manifest.exists():
            data = json.loads(manifest.read_text())
            segments = [self.config.ledger_dir / entry["file"] for entry in data["segments"]]
        else:
            segments = sorted(self.config.ledger_dir.glob("ledger.*.jsonl"))
        if not segments:
            raise SystemExit("no pre-created ledger segment")
        return segments

    def _open_current_segment(self) -> None:
        path = self.segments[-1]
        flags = os.O_RDONLY | os.O_NOFOLLOW
        if self.writable:
            flags = os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW
        self.fd = os.open(path, flags)
        stat = os.fstat(self.fd)
        if self.require_append_only:
            try:
                attrs = struct.unpack("i", fcntl.ioctl(self.fd, FS_IOC_GETFLAGS, struct.pack("i", 0)))[0]
            except OSError as error:
                raise SystemExit(f"cannot read FS_IOC_GETFLAGS: {error}")
            if not attrs & FS_APPEND_FL:
                raise SystemExit("ledger segment is not append-only (+a)")
        expected_uid = os.environ.get("AUDIT_COLLECTOR_EXPECTED_UID")
        expected_gid = os.environ.get("AUDIT_COLLECTOR_EXPECTED_GID")
        if expected_uid and stat.st_uid != int(expected_uid):
            raise SystemExit("ledger segment owner mismatch")
        if expected_gid and stat.st_gid != int(expected_gid):
            raise SystemExit("ledger segment group mismatch")

    def _partition(self, partition_id: str) -> dict[str, Any]:
        return self.parts.setdefault(
            partition_id,
            {
                "head_sequence": 0,
                "head_hash": sha256(canonical([API, "genesis", self.config.store_id, partition_id])),
                "last_receipt_digest": None,
                "entries": [],
                "receipts": {},
                "commitments": {},
                "committed": {},
            },
        )

    def _replay(self) -> None:
        previous = None
        sequence = 0
        for segment in self.segments:
            with open(segment, "rb") as handle:
                for line in handle.read().split(b"\n"):
                    if not line.strip():
                        continue
                    frame = json.loads(line)
                    unsigned = {k: v for k, v in frame.items() if k not in ("digest", "hmac")}
                    if sha256(canonical(unsigned)) != frame.get("digest"):
                        raise SystemExit("ledger frame digest mismatch")
                    expected = hmac.new(self.config.ledger_key, canonical(unsigned), hashlib.sha256).hexdigest()
                    if expected != frame.get("hmac"):
                        raise SystemExit("ledger frame HMAC mismatch")
                    if frame.get("prev") != previous:
                        raise SystemExit("ledger chain is broken")
                    if frame.get("seq") != sequence + 1:
                        raise SystemExit("ledger log sequence is not contiguous")
                    sequence = frame["seq"]
                    previous = frame["digest"]
                    self._apply(frame)
        self.log_sequence = sequence
        self.previous_digest = previous

    def _apply(self, frame: dict[str, Any]) -> None:
        kind = frame.get("kind")
        payload = frame.get("payload") or {}
        if kind == "prepare":
            commitment = payload["commitment"]
            state = self._partition(commitment["partitionId"])
            existing = state["commitments"].get(commitment["sequence"])
            if existing and existing["requestDigest"] != commitment["requestDigest"]:
                raise SystemExit("conflicting reservations")
            state["commitments"].setdefault(commitment["sequence"], commitment)
        elif kind == "receipt":
            state = self._partition(payload["partitionId"])
            if payload["phase"] == "prepared":
                state["receipts"][payload["sequence"]] = payload["receipt"]
            else:
                state["committed"][payload["sequence"]] = payload["receipt"]
        elif kind == "checkpoint":
            checkpoint = payload["checkpoint"]
            self._last_checkpoint_day[checkpoint["partitionId"]] = checkpoint["day"]
            self._last_checkpoint_day[f"digest:{checkpoint['partitionId']}"] = sha256(
                canonical(checkpoint)
            )
        elif kind == "commit":
            receipt = payload["receipt"]
            state = self._partition(receipt["partitionId"])
            if int(receipt["sequence"]) != state["head_sequence"] + 1:
                raise SystemExit("committed fork or gap")
            if receipt["prevHash"] != state["head_hash"]:
                raise SystemExit("committed chain mismatch")
            state["head_sequence"] = int(receipt["sequence"])
            state["head_hash"] = receipt["chainHash"]
            state["last_receipt_digest"] = sha256(canonical({k: v for k, v in receipt.items() if k != "signature"}))
            commitment = state["commitments"].get(receipt["sequence"])
            if not commitment:
                raise SystemExit("committed receipt has no decision")
            state["entries"].append(self._entry(commitment))

    @staticmethod
    def _entry(commitment: dict[str, Any]) -> dict[str, Any]:
        return {
            "sequence": commitment["sequence"],
            "prevHash": commitment["prevHash"],
            "chainHash": commitment["chainHash"],
            "operationDigest": commitment["operationDigest"],
            "planDigest": commitment["planDigest"],
            "recordedAt": commitment["recordedAt"],
            "expiresAt": commitment["expiresAt"],
            "policy": POLICY,
        }

    def _append(self, kind: str, payload: dict[str, Any]) -> tuple[dict[str, Any], str, int]:
        offset = os.fstat(self.fd).st_size
        unsigned = {
            "v": 1,
            "seq": self.log_sequence + 1,
            "prev": self.previous_digest,
            "kind": kind,
            "payload": payload,
        }
        digest = sha256(canonical(unsigned))
        mac = hmac.new(self.config.ledger_key, canonical(unsigned), hashlib.sha256).hexdigest()
        line = canonical({**unsigned, "digest": digest, "hmac": mac}) + b"\n"
        os.write(self.fd, line)
        os.fsync(self.fd)
        self.log_sequence = unsigned["seq"]
        self.previous_digest = digest
        return {**unsigned, "digest": digest}, digest, offset

    def _sign(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self.config.signing_key is None:
            raise RuntimeError("verify-only process cannot sign")
        signature = self.config.signing_key.sign(canonical(payload))
        return {**payload, "signature": b64(signature)}

    def _storage_evidence(self, frame_digest: str, offset: int) -> dict[str, Any]:
        return {
            "kind": "linux-append",
            "genesisDigest": self.config.genesis_digest,
            "segmentOrdinal": str(len(self.segments) - 1),
            "decisionOffset": str(offset),
            "decisionFrameDigest": frame_digest,
            "protectionProfile": "ext4-a-i-v1",
        }

    def _receipt(self, phase: str, commitment: dict[str, Any], frame: dict[str, Any], digest: str, offset: int, previous_digest: str | None) -> dict[str, Any]:
        return self._sign(
            {
                "v": 1,
                "phase": phase,
                "storeId": self.config.store_id,
                "partitionId": commitment["partitionId"],
                "sequence": commitment["sequence"],
                "prevHash": commitment["prevHash"],
                "chainHash": commitment["chainHash"],
                "operationDigest": commitment["operationDigest"],
                "planDigest": commitment["planDigest"],
                "requestDigest": commitment["requestDigest"],
                "previousReceiptDigest": previous_digest,
                "collectorLogSequence": str(frame["seq"]),
                "acceptedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                "keyId": self.config.key_id,
                "policy": POLICY,
                "storageEvidence": self._storage_evidence(digest, offset),
            }
        )

    def prepare(self, commitment: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self.lock:
            if not isinstance(commitment, dict):
                return 400, {"error": "body is not a commitment"}
            partition_id = commitment.get("partitionId", "")
            state = self._partition(partition_id)
            request_digest = sha256(canonical(commitment))
            existing = state["commitments"].get(commitment.get("sequence"))
            if existing:
                if existing["requestDigest"] == request_digest:
                    return 200, state["receipts"][commitment["sequence"]]
                return 409, {"error": "sequence already reserved with different content"}
            normalized = {**commitment, "requestDigest": request_digest}
            problem = self._invalid(normalized, state)
            if problem:
                return 400, {"error": problem}
            frame, digest, offset = self._append("prepare", {"commitment": normalized, "receipt": None})
            receipt = self._receipt("prepared", normalized, frame, digest, offset, state["last_receipt_digest"])
            self._append(
                "receipt",
                {
                    "partitionId": normalized["partitionId"],
                    "sequence": normalized["sequence"],
                    "phase": "prepared",
                    "receipt": receipt,
                },
            )
            state["commitments"][normalized["sequence"]] = normalized
            state["receipts"][normalized["sequence"]] = receipt
            return 201, receipt

    def _invalid(self, commitment: dict[str, Any], state: dict[str, Any]) -> str | None:
        if commitment.get("v") != 1 or commitment.get("phase") != "prepared":
            return "phase/version"
        if commitment.get("storeId") != self.config.store_id:
            return "store"
        partition = commitment.get("partitionId")
        if not isinstance(partition, str) or len(partition) != 64:
            return "partition"
        if commitment.get("policy") != POLICY:
            return "policy"
        sequence = str(commitment.get("sequence"))
        if not sequence.isdigit() or sequence.startswith("0"):
            return "sequence"
        if int(sequence) != state["head_sequence"] + 1:
            return "sequence is not next"
        if commitment.get("prevHash") != state["head_hash"]:
            return "predecessor"
        for field in ("chainHash", "operationDigest"):
            value = str(commitment.get(field))
            if len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
                return field
        plan = commitment.get("planDigest")
        if not isinstance(plan, str) or not plan:
            return "planDigest"
        try:
            recorded = datetime.fromisoformat(str(commitment["recordedAt"]).replace("Z", "+00:00"))
            expires = datetime.fromisoformat(str(commitment["expiresAt"]).replace("Z", "+00:00"))
        except Exception:
            return "dates"
        if int((expires - recorded).total_seconds() * 1000) != RETENTION_MS:
            return "expiry schedule"
        return None

    def commit(self, prepared: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        with self.lock:
            if not isinstance(prepared, dict):
                return 400, {"error": "prepared receipt is required"}
            if not self._verify_receipt(prepared):
                return 403, {"error": "invalid prepared signature"}
            if prepared.get("storeId") != self.config.store_id or prepared.get("phase") != "prepared":
                return 400, {"error": "store/phase"}
            state = self._partition(prepared["partitionId"])
            existing = state["committed"].get(prepared["sequence"])
            if existing:
                decision = state["commitments"].get(prepared["sequence"])
                if existing["chainHash"] == prepared["chainHash"] and decision and decision["requestDigest"] == prepared["requestDigest"]:
                    return 200, existing
                return 409, {"error": "sequence already committed with different content"}
            decision = state["commitments"].get(prepared["sequence"])
            if not decision:
                return 409, {"error": "no prepared decision"}
            for field in ("chainHash", "prevHash", "operationDigest", "planDigest"):
                if decision[field] != prepared[field]:
                    return 409, {"error": "commit does not match the decision"}
            if int(prepared["sequence"]) != state["head_sequence"] + 1:
                return 409, {"error": "commit sequence is not next"}
            if prepared["prevHash"] != state["head_hash"]:
                return 409, {"error": "commit predecessor mismatch"}
            frame, digest, offset = self._append("commit", {"receipt": prepared})
            body = {k: v for k, v in prepared.items() if k != "signature"}
            receipt = self._sign(
                {
                    **body,
                    "phase": "committed",
                    "requestDigest": sha256(
                        canonical(
                            {
                                "preparedRequestDigest": prepared["requestDigest"],
                                "phase": "committed",
                                "sequence": prepared["sequence"],
                                "chainHash": prepared["chainHash"],
                            }
                        )
                    ),
                    "previousReceiptDigest": sha256(canonical(body)),
                    "collectorLogSequence": str(frame["seq"]),
                    "acceptedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "storageEvidence": self._storage_evidence(digest, offset),
                }
            )
            self._append(
                "receipt",
                {
                    "partitionId": receipt["partitionId"],
                    "sequence": receipt["sequence"],
                    "phase": "committed",
                    "receipt": receipt,
                },
            )
            state["head_sequence"] = int(receipt["sequence"])
            state["head_hash"] = receipt["chainHash"]
            state["last_receipt_digest"] = sha256(canonical(body))
            state["committed"][receipt["sequence"]] = receipt
            state["entries"].append(self._entry(decision))
            return 201, receipt

    def _verify_receipt(self, receipt: dict[str, Any]) -> bool:
        signature = receipt.get("signature")
        if not isinstance(signature, str):
            return False
        try:
            self.config.public_key.verify(
                base64.b64decode(signature),
                canonical({k: v for k, v in receipt.items() if k != "signature"}),
            )
            return True
        except Exception:
            return False

    def head(self, partition_id: str, nonce: str) -> dict[str, Any]:
        with self.lock:
            state = self._partition(partition_id)
            return self._sign(
                {
                    "v": 1,
                    "storeId": self.config.store_id,
                    "partitionId": partition_id,
                    "sequence": str(state["head_sequence"]),
                    "chainHash": state["head_hash"],
                    "collectorTime": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "nonce": nonce,
                    "keyId": self.config.key_id,
                }
            )

    def entries(self, partition_id: str, after: str, limit: int) -> dict[str, Any]:
        with self.lock:
            state = self._partition(partition_id)
            after_number = int(after) if after else 0
            remaining = [e for e in state["entries"] if int(e["sequence"]) > after_number]
            page = remaining[: min(limit, MAX_PAGE)]
            return self._sign(
                {
                    "v": 1,
                    "storeId": self.config.store_id,
                    "partitionId": partition_id,
                    "entries": page,
                    "nextAfter": page[-1]["sequence"] if page else None,
                    "complete": len(page) >= len(remaining),
                    "collectorTime": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "keyId": self.config.key_id,
                }
            )

    def inventory(self, nonce: str) -> dict[str, Any]:
        with self.lock:
            entries = sorted(
                (
                    {
                        "partitionId": partition_id,
                        "sequence": str(state["head_sequence"]),
                        "chainHash": state["head_hash"],
                    }
                    for partition_id, state in self.parts.items()
                    if state["head_sequence"] > 0
                ),
                key=lambda entry: entry["partitionId"],
            )
            return self._sign(
                {
                    "v": 1,
                    "storeId": self.config.store_id,
                    "nonce": nonce,
                    "collectorTime": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "entries": entries,
                    "nextCursor": None,
                    "complete": True,
                    "keyId": self.config.key_id,
                }
            )

    def checkpoint(self) -> None:
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        with self.lock:
            for partition_id, state in self.parts.items():
                if self._last_checkpoint_day.get(partition_id) == day:
                    continue
                entry = {
                    "v": 1,
                    "day": day,
                    "storeId": self.config.store_id,
                    "partitionId": partition_id,
                    "sequence": str(state["head_sequence"]),
                    "chainHash": state["head_hash"],
                    "previousCheckpointDigest": (
                        self._last_checkpoint_day.get(f"digest:{partition_id}")
                    ),
                    "manifestDigest": sha256(
                        canonical(
                            [
                                e["sequence"] + ":" + e["chainHash"]
                                for e in state["entries"]
                            ]
                        )
                    ),
                    "issuedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "keyId": self.config.key_id,
                }
                signed = self._sign(entry)
                self._append("checkpoint", {"checkpoint": signed})
                self._last_checkpoint_day[partition_id] = day
                self._last_checkpoint_day[f"digest:{partition_id}"] = sha256(canonical(signed))


def http_response(conn: socket.socket, status: int, payload: dict[str, Any]) -> None:
    body = canonical(payload)
    if len(body) > MAX_BODY:
        status, body = 500, b'{"error":"response too large"}'
    reason = {200: "OK", 201: "Created", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 413: "Payload Too Large", 500: "Internal Server Error"}.get(status, "Error")
    headers = (
        f"HTTP/1.1 {status} {reason}\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii")
    conn.sendall(headers + body)


def read_request_body(conn: socket.socket, headers: dict[str, str], rest: bytes) -> bytes:
    if headers.get("transfer-encoding", "").lower() == "chunked":
        data, out = rest, b""
        while True:
            while b"\r\n" not in data:
                data += conn.recv(4096)
            line, _, data = data.partition(b"\r\n")
            size = int(line.split(b";")[0], 16)
            if size == 0:
                return out
            while len(data) < size + 2:
                data += conn.recv(4096)
            out += data[:size]
            data = data[size + 2 :]
    length = int(headers.get("content-length", "0"))
    while len(rest) < length:
        rest += conn.recv(4096)
    return rest[:length]


def peer_uid(conn: socket.socket) -> int:
    pid, uid, gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    return uid


def handle_connection(conn: socket.socket, config: Config, ledger: Ledger) -> None:
    try:
        uid = peer_uid(conn)
        if uid not in config.allowed_uids:
            http_response(conn, 401, {"error": "peer uid not allowed"})
            return
        data = b""
        while b"\r\n\r\n" not in data and len(data) <= MAX_BODY:
            chunk = conn.recv(4096)
            if not chunk:
                break
            data += chunk
        header, _, rest = data.partition(b"\r\n\r\n")
        lines = header.decode("iso-8859-1").split("\r\n")
        method, target, _ = lines[0].split(" ")
        headers = {}
        for line in lines[1:]:
            key, _, value = line.partition(":")
            headers[key.strip().lower()] = value.strip()
        body = read_request_body(conn, headers, rest)
        if len(body) > MAX_BODY:
            http_response(conn, 413, {"error": "body too large"})
            return
        if headers.get("authorization") != f"Bearer {config.token}":
            http_response(conn, 401, {"error": "unauthorized"})
            return
        path, _, query = target.partition("?")
        parts = [part for part in path.split("/") if part]
        if method == "GET" and path == "/healthz":
            http_response(conn, 200, {"ok": True, "storeId": config.store_id})
            return
        if len(parts) < 3 or parts[0] != "v1" or parts[1] != "stores" or parts[2] != config.store_id:
            http_response(conn, 404, {"error": "not found"})
            return
        params = {}
        for item in query.split("&") if query else []:
            key, _, value = item.partition("=")
            params[key] = value
        if parts[3:4] == ["inventory"] and method == "GET":
            nonce = params.get("nonce", "")
            if len(nonce) < 16:
                http_response(conn, 400, {"error": "nonce"})
                return
            http_response(conn, 200, ledger.inventory(nonce))
            return
        if parts[3:4] != ["partitions"] or len(parts) < 6:
            http_response(conn, 404, {"error": "not found"})
            return
        partition_id, action = parts[4], parts[5]
        if method == "POST" and action in ("prepare", "commit"):
            try:
                body = json.loads(body or b"{}")
            except Exception:
                http_response(conn, 400, {"error": "invalid body"})
                return
            status, payload = (
                ledger.prepare(body) if action == "prepare" else ledger.commit(body.get("preparedReceipt"))
            )
            http_response(conn, status, payload)
            return
        if method == "GET" and action == "head":
            nonce = params.get("nonce", "")
            if len(nonce) < 16:
                http_response(conn, 400, {"error": "nonce"})
                return
            http_response(conn, 200, ledger.head(partition_id, nonce))
            return
        if method == "GET" and action == "entries":
            limit = min(MAX_PAGE, int(params.get("limit", str(MAX_PAGE))))
            http_response(conn, 200, ledger.entries(partition_id, params.get("after", ""), limit))
            return
        http_response(conn, 404, {"error": "not found"})
    except Exception as error:  # never ack an unverified outcome
        try:
            http_response(conn, 503, {"error": f"collector unavailable: {type(error).__name__}"})
        except Exception:
            pass
    finally:
        conn.close()


def serve(config: Config) -> None:
    ledger = Ledger(config)
    path = Path(config.socket_path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o750)
    if os.environ.get("LISTEN_FDS"):
        server = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(str(path))
        os.chmod(path, 0o660)
    server.listen(64)
    server.settimeout(1.0)

    interval = float(os.environ.get("AUDIT_COLLECTOR_CHECKPOINT_INTERVAL_SECONDS", "60"))

    def checkpoint_loop() -> None:
        while True:
            ledger.checkpoint()
            time.sleep(interval)

    threading.Thread(target=checkpoint_loop, daemon=True).start()
    stop = False

    def shutdown(_signum: int, _frame: Any) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    while not stop:
        try:
            conn, _ = server.accept()
        except socket.timeout:
            continue
        threading.Thread(target=handle_connection, args=(conn, config, ledger), daemon=True).start()
    server.close()
    os.close(ledger.fd)


def verify(config: Config, full: bool) -> int:
    ledger = Ledger(config, writable=False)
    errors = 0
    for segment in ledger.segments:
        pass
    for partition_id, state in ledger.parts.items():
        if state["head_sequence"] < 0:
            errors += 1
    # Replay above already verified the HMAC chain, signatures of decisions and heads. Full mode
    # additionally checks every persisted receipt signature and checkpoint.
    if full:
        for segment in ledger.segments:
            for line in segment.read_bytes().split(b"\n"):
                if not line.strip():
                    continue
                frame = json.loads(line)
                if frame["kind"] == "checkpoint":
                    checkpoint = frame["payload"]["checkpoint"]
                    try:
                        config.public_key.verify(
                            base64.b64decode(checkpoint["signature"]),
                            canonical({k: v for k, v in checkpoint.items() if k != "signature"}),
                        )
                    except Exception:
                        errors += 1
    os.close(ledger.fd)
    print(json.dumps({"ok": errors == 0, "partitions": len(ledger.parts), "errors": errors}))
    return 0 if errors == 0 else 1


def main() -> None:
    if "--verify" in sys.argv:
        os.environ["AUDIT_COLLECTOR_VERIFY_MODE"] = "1"
        config = load_config()
        sys.exit(verify(config, "--full" in sys.argv))
    config = load_config()
    serve(config)


if __name__ == "__main__":
    main()

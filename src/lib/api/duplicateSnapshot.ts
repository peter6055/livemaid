// Duplicate snapshot helpers (client-only). The editor's Duplicate action stashes the live canvas
// code here so a copy made before autosave lands still carries the unsaved edits.
//
// V2 binds every snapshot to the full owner AND the source diagram id. A token alone is never
// authorization: a foreign/legacy/mismatched envelope is ignored and never adopted.
import { ownerKey, parseOwnerKey, type ClientOwner } from "@/lib/clientIdentity";

export interface DuplicatePayload {
  name: string;
  code: string;
  type: string;
  folderId: string | null;
}

export interface DuplicateSnapshot {
  ownerKey: string;
  sourceDiagramId: string;
  payload: DuplicatePayload;
}

const PREFIX = "livemaid:duplicate:v2:";
const KEY = (owner: ClientOwner, token: string) =>
  `${PREFIX}${encodeURIComponent(ownerKey(owner))}:${token}`;
const LEGACY_KEY = (token: string) => `livemaid:duplicate:${token}`;

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isDuplicatePayload(value: unknown): value is DuplicatePayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DuplicatePayload>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.code === "string" &&
    typeof candidate.type === "string" &&
    (typeof candidate.folderId === "string" || candidate.folderId === null)
  );
}

function isOwnedSnapshot(
  value: unknown,
  owner: ClientOwner,
  sourceDiagramId: string,
): value is DuplicateSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<DuplicateSnapshot>;
  return (
    typeof snapshot.ownerKey === "string" &&
    snapshot.ownerKey === ownerKey(owner) &&
    typeof snapshot.sourceDiagramId === "string" &&
    snapshot.sourceDiagramId === sourceDiagramId &&
    isDuplicatePayload(snapshot.payload)
  );
}

export function saveDuplicateSnapshot(
  owner: ClientOwner,
  sourceDiagramId: string,
  token: string,
  payload: DuplicatePayload,
): boolean {
  const store = storage();
  if (!store || !token) return false;
  try {
    store.removeItem(LEGACY_KEY(token));
    const snapshot: DuplicateSnapshot = {
      ownerKey: ownerKey(owner),
      sourceDiagramId,
      payload,
    };
    store.setItem(KEY(owner, token), JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

export function readDuplicateSnapshot(
  owner: ClientOwner,
  sourceDiagramId: string,
  token: string | null | undefined,
): DuplicatePayload | null {
  const store = storage();
  if (!store || !token) return null;
  store.removeItem(LEGACY_KEY(token));
  try {
    const raw = store.getItem(KEY(owner, token));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isOwnedSnapshot(parsed, owner, sourceDiagramId) ? parsed.payload : null;
  } catch {
    return null;
  }
}

function matchesUser(key: string, owner: ClientOwner): boolean {
  const remainder = key.slice(PREFIX.length);
  const separator = remainder.indexOf(":");
  if (separator < 0) return false;
  const parsed = parseOwnerKey(decodeURIComponent(remainder.slice(0, separator)));
  return (
    parsed !== null && parsed.deploymentId === owner.deploymentId && parsed.userId === owner.userId
  );
}

/**
 * Clear one captured owner's snapshots. With a token, only that exact owner+token key; with
 * `null`/`undefined`, the captured user's snapshots across workspace tuples (logout). Other
 * owners are untouched.
 */
export function clearDuplicateSnapshot(owner: ClientOwner, token: string | null | undefined): void {
  const store = storage();
  if (!store) return;
  try {
    if (token) {
      store.removeItem(LEGACY_KEY(token));
      store.removeItem(KEY(owner, token));
      return;
    }
    const doomed: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key && key.startsWith(PREFIX) && matchesUser(key, owner)) doomed.push(key);
    }
    doomed.forEach((key) => store.removeItem(key));
  } catch {
    // ignore
  }
}

/** True when any owner-scoped duplicate snapshot exists (logout warning boundary). */
export function hasAnyDuplicateSnapshots(): boolean {
  const store = storage();
  if (!store) return false;
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key && key.startsWith(PREFIX)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

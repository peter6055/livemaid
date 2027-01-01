// Offline edit cache for diagram code edits made while the browser is offline.
//
// V2 is owner-scoped: an edit is keyed by the full server owner (deployment/user/workspace) and the
// exact diagram id. A changed cookie can never read or relabel another account's draft. Legacy
// unowned keys are deleted on sight, never adopted.
import { ownerKey, parseOwnerKey, type ClientOwner } from "@/lib/clientIdentity";

export interface OfflineEdit {
  ownerKey: string;
  diagramId: string;
  baseCode: string; // code at the last known server state (last successful load/save)
  pendingCode: string; // current edited code, not yet synced
  updatedAt: number;
}

const PREFIX = "livemaid:offline-edit:v2:";
const KEY = (owner: ClientOwner, id: string) =>
  `${PREFIX}${encodeURIComponent(ownerKey(owner))}:${id}`;
const LEGACY_KEY = (id: string) => `livemaid:offline-edit:${id}`;

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Delete the pre-v2 unowned key without ever reading it as this owner's edit. */
function dropLegacy(id: string): void {
  try {
    storage()?.removeItem(LEGACY_KEY(id));
  } catch {
    // ignore
  }
}

function isOwnedEdit(value: unknown, owner: ClientOwner, diagramId: string): value is OfflineEdit {
  if (!value || typeof value !== "object") return false;
  const edit = value as Partial<OfflineEdit>;
  return (
    typeof edit.ownerKey === "string" &&
    edit.ownerKey === ownerKey(owner) &&
    typeof edit.diagramId === "string" &&
    edit.diagramId === diagramId &&
    typeof edit.baseCode === "string" &&
    typeof edit.pendingCode === "string" &&
    typeof edit.updatedAt === "number" &&
    Number.isFinite(edit.updatedAt)
  );
}

// Returns true when the edit was persisted to localStorage. When storage is unavailable,
// disabled, or full, it returns false so the caller can retain an in-memory copy that still
// gets replayed on reconnect (it just won't survive a reload).
export function saveOfflineEdit(owner: ClientOwner, edit: OfflineEdit): boolean {
  const store = storage();
  if (!store) return false;
  try {
    dropLegacy(edit.diagramId);
    const owned: OfflineEdit = {
      ownerKey: ownerKey(owner),
      diagramId: edit.diagramId,
      baseCode: edit.baseCode,
      pendingCode: edit.pendingCode,
      updatedAt: edit.updatedAt,
    };
    store.setItem(KEY(owner, edit.diagramId), JSON.stringify(owned));
    return true;
  } catch {
    return false;
  }
}

export function getOfflineEdit(owner: ClientOwner, diagramId: string): OfflineEdit | null {
  const store = storage();
  if (!store) return null;
  dropLegacy(diagramId);
  try {
    const raw = store.getItem(KEY(owner, diagramId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isOwnedEdit(parsed, owner, diagramId) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearOfflineEdit(owner: ClientOwner, diagramId: string): void {
  try {
    storage()?.removeItem(KEY(owner, diagramId));
  } catch {
    // ignore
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
 * Clear one captured user's drafts across every workspace tuple. Other users (and other
 * deployments) are untouched; this is never `localStorage.clear()`.
 */
export function clearOwnerOfflineEdits(owner: ClientOwner): void {
  const store = storage();
  if (!store) return;
  const doomed: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key && key.startsWith(PREFIX) && matchesUser(key, owner)) doomed.push(key);
    }
    doomed.forEach((key) => store.removeItem(key));
  } catch {
    // ignore
  }
}

/** True when any owner-scoped offline draft exists (logout warning boundary). */
export function hasAnyOfflineEdits(): boolean {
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

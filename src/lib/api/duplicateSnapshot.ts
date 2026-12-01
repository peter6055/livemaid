// Duplicate snapshot helpers (client-only). The editor's Duplicate action stashes the live canvas
// code here so a copy made before autosave lands still carries the unsaved edits.

export interface DuplicatePayload {
  name: string;
  code: string;
  type: string;
  folderId: string | null;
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

export function readDuplicateSnapshot(token: string | null | undefined): DuplicatePayload | null {
  if (!token) return null;
  try {
    const raw = window.localStorage.getItem(`livemaid:duplicate:${token}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isDuplicatePayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearDuplicateSnapshot(token: string | null | undefined): void {
  if (!token) return;
  try {
    window.localStorage.removeItem(`livemaid:duplicate:${token}`);
  } catch {
    // Storage unavailable (private mode, quota); nothing to clear.
  }
}

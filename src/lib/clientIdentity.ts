// Client identity runtime: the single in-memory source of the browser's validated owner and
// generation. Broadcast/storage events are invalidation HINTS only — identity always comes from
// the server (`GET /api/client-owner`) or the RootLayout server value.
import { appUrl } from "@/lib/api/url";

declare global {
  interface Window {
    __livemaidHasUnsavedWork?: boolean;
  }
}

export type ClientOwner = {
  deploymentId: string;
  userId: string;
  workspaceId: string | null;
};

export type ClientIdentityStatus = "checking" | "ready" | "offline" | "anonymous" | "demo";

export type ClientIdentityState = {
  owner: ClientOwner | null;
  generation: number;
  status: ClientIdentityStatus;
};

export type ClientLifetime = {
  owner: ClientOwner;
  ownerKey: string;
  generation: number;
  signal: AbortSignal;
};

export type ClientIdentityMode = "workspace" | "standalone" | "demo";

export type InvalidateReason = "identity" | "logout" | "denied" | "resume";

export type LogoutTransition = {
  owner: ClientOwner;
  userOwnerKey: string;
  generation: number;
  signal: AbortSignal;
};

export type ClientCleanup = (reason: InvalidateReason, previousOwner: ClientOwner | null) => void;

/** Stable equality key for the full owner projection (deployment/user/workspace). */
export function ownerKey(owner: ClientOwner): string {
  return JSON.stringify([owner.deploymentId, owner.userId, owner.workspaceId]);
}

/** Stable equality key for the user projection used by the logout precondition. */
export function userOwnerKey(owner: ClientOwner): string {
  return JSON.stringify([owner.deploymentId, owner.userId]);
}

/** Parse an owner value from JSON/route data; malformed shapes are null, never adopted. */
export function parseClientOwner(value: unknown): ClientOwner | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ClientOwner>;
  if (
    typeof candidate.deploymentId !== "string" ||
    !candidate.deploymentId ||
    typeof candidate.userId !== "string" ||
    !candidate.userId ||
    (candidate.workspaceId !== null && typeof candidate.workspaceId !== "string")
  ) {
    return null;
  }
  return {
    deploymentId: candidate.deploymentId,
    userId: candidate.userId,
    workspaceId: candidate.workspaceId ?? null,
  };
}

/** Parse a serialized owner key (`[deploymentId,userId,workspaceId]`). */
export function parseOwnerKey(value: string | null | undefined): ClientOwner | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [deploymentId, userId, workspaceId] = parsed;
    if (typeof deploymentId !== "string" || !deploymentId) return null;
    if (typeof userId !== "string" || !userId) return null;
    if (workspaceId !== null && typeof workspaceId !== "string") return null;
    return { deploymentId, userId, workspaceId: workspaceId ?? null };
  } catch {
    return null;
  }
}

// ── Runtime (client-only state; the provider keeps React in sync) ──────────────

let state: ClientIdentityState = { owner: null, generation: 0, status: "checking" };
let mode: ClientIdentityMode = "workspace";
let controller = new AbortController();
let transition: LogoutTransition | null = null;
let broadcastHint: ((reason: InvalidateReason) => void) | null = null;
const cleanups = new Set<ClientCleanup>();
const subscribers = new Set<() => void>();

export function getClientIdentitySnapshot(): ClientIdentityState {
  return state;
}

export function subscribeClientIdentity(listener: () => void): () => void {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function emit(): void {
  subscribers.forEach((listener) => listener());
}

function nextController(): AbortSignal {
  controller.abort();
  controller = new AbortController();
  return controller.signal;
}

/** Install the server-provided initial identity (provider mount). Idempotent for StrictMode. */
export function installClientIdentity(
  initialOwner: ClientOwner | null,
  nextMode: ClientIdentityMode,
): void {
  const status: ClientIdentityStatus =
    nextMode === "demo" ? "demo" : initialOwner ? "ready" : "anonymous";
  const same =
    mode === nextMode &&
    status === state.status &&
    (initialOwner === null
      ? state.owner === null
      : state.owner !== null && ownerKey(state.owner) === ownerKey(initialOwner));
  mode = nextMode;
  if (same) {
    if (state.generation === 0) state = { ...state, generation: 1 };
    return;
  }
  nextController();
  state = { owner: initialOwner, generation: Math.max(1, state.generation + 1), status };
  transition = null;
  emit();
}

export function setClientIdentityBroadcaster(
  broadcaster: ((reason: InvalidateReason) => void) | null,
): void {
  broadcastHint = broadcaster;
}

/** Capture the current owner + generation for one operation. Null without a validated owner. */
export function captureClientLifetime(): ClientLifetime | null {
  // A resumed owner is unverified while "checking": never let offline/draft rehydration use it.
  if (!state.owner || state.status === "checking") return null;
  return {
    owner: state.owner,
    ownerKey: ownerKey(state.owner),
    generation: state.generation,
    signal: controller.signal,
  };
}

/** True only while the captured lifetime is still the live owner + generation. */
export function isCurrentClientLifetime(lifetime: ClientLifetime | null | undefined): boolean {
  if (!lifetime) return false;
  if (lifetime.generation !== state.generation) return false;
  if (lifetime.signal.aborted) return false;
  if (!state.owner) return false;
  return ownerKey(state.owner) === lifetime.ownerKey;
}

function runCleanups(reason: InvalidateReason, previousOwner: ClientOwner | null): void {
  const pending = Array.from(cleanups);
  cleanups.clear();
  for (const cleanup of pending) {
    try {
      cleanup(reason, previousOwner);
    } catch {
      // A cleanup is a synchronous cancellation hook; it must never block invalidation.
    }
  }
}

function invalidate(reason: InvalidateReason, broadcast: boolean): void {
  const previousOwner = state.owner;
  const keepOwner = reason === "resume" && previousOwner !== null;
  nextController();
  transition = null;
  state = {
    owner: keepOwner ? previousOwner : null,
    generation: state.generation + 1,
    status: reason === "logout" || reason === "denied" ? "anonymous" : "checking",
  };
  runCleanups(reason, previousOwner);
  emit();
  if (broadcast) broadcastHint?.(reason);
}

/** Synchronously invalidate every captured lifetime: bump generation, abort, run cleanups. */
export function invalidateClientIdentity(reason: InvalidateReason): void {
  invalidate(reason, true);
}

/** Record the owner's unsaved-work flag for the logout warning boundary. */
export function setClientUnsavedWork(active: boolean): void {
  if (typeof window === "undefined") return;
  (window as Window & { __livemaidHasUnsavedWork?: boolean }).__livemaidHasUnsavedWork = active;
}

export function hasClientUnsavedWork(): boolean {
  return typeof window !== "undefined" && Boolean(window.__livemaidHasUnsavedWork);
}

export function registerClientCleanup(cleanup: ClientCleanup): () => void {
  cleanups.add(cleanup);
  return () => cleanups.delete(cleanup);
}

async function applyServerOwner(
  next: ClientOwner,
  options?: { broadcast?: boolean },
): Promise<void> {
  const previousOwner = state.owner;
  if (previousOwner && ownerKey(previousOwner) === ownerKey(next)) {
    if (state.status === "checking") {
      // Resume kept the owner unverified and remounted children without a lifetime; re-issue a
      // verified lifetime so the editor/preferences load once identity is confirmed.
      nextController();
      state = { owner: next, generation: state.generation + 1, status: "ready" };
      emit();
    } else if (state.status !== "ready") {
      state = { ...state, status: "ready" };
      emit();
    }
    return;
  }
  nextController();
  transition = null;
  state = { owner: next, generation: state.generation + 1, status: "ready" };
  runCleanups("identity", previousOwner);
  emit();
  if (options?.broadcast !== false) broadcastHint?.("identity");
}

function setStatus(status: ClientIdentityStatus): void {
  if (state.status === status) return;
  state = { ...state, status };
  emit();
}

/**
 * Re-check the server owner. Same owner keeps its generation (offline work survives); a changed
 * owner invalidates and swaps synchronously; transient failures retain the owner (offline).
 */
export async function revalidateClientIdentity(options?: {
  broadcastOnIdentity?: boolean;
}): Promise<void> {
  const startGeneration = state.generation;
  try {
    const response = await fetch(appUrl("/api/client-owner"), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (startGeneration !== state.generation) return;
    if (response.status === 401) {
      invalidate("logout", false);
      return;
    }
    if (!response.ok) {
      setStatus("offline");
      return;
    }
    const data = (await response.json()) as { owner?: unknown };
    if (startGeneration !== state.generation) return;
    const next = parseClientOwner(data.owner);
    if (!next) {
      if (mode === "demo") {
        if (state.status !== "demo") setStatus("demo");
        return;
      }
      if (state.owner) invalidate("logout", false);
      else setStatus("anonymous");
      return;
    }
    await applyServerOwner(next, { broadcast: options?.broadcastOnIdentity });
  } catch {
    if (startGeneration === state.generation) setStatus("offline");
  }
}

/** BFCache/resume boundary: blank locally, then revalidate before any rehydration. */
export function resumeClientIdentity(): void {
  invalidate("resume", false);
  void revalidateClientIdentity();
}

let hintInFlight = false;

/** External login/logout/identity resume hint: invalidate locally, then revalidate (never trust the payload). */
export function handleClientIdentityHint(): void {
  if (hintInFlight) return;
  hintInFlight = true;
  try {
    invalidate("identity", false);
    void revalidateClientIdentity({ broadcastOnIdentity: false }).finally(() => {
      hintInFlight = false;
    });
  } catch {
    hintInFlight = false;
  }
}

export function beginClientLogout(): LogoutTransition | null {
  const owner = state.owner;
  if (!owner) return null;
  invalidate("logout", true);
  const next: LogoutTransition = {
    owner,
    userOwnerKey: userOwnerKey(owner),
    generation: state.generation,
    signal: controller.signal,
  };
  transition = next;
  return next;
}

export function isCurrentLogoutTransition(candidate: LogoutTransition | null): boolean {
  return Boolean(
    candidate &&
    transition === candidate &&
    candidate.generation === state.generation &&
    !candidate.signal.aborted &&
    !controller.signal.aborted,
  );
}

/** Settle the narrow logout transition. Never clears another owner's state. */
export function finishClientLogout(
  candidate: LogoutTransition,
  outcome: "complete" | "failed" | "owner_changed",
): void {
  if (transition !== candidate) return;
  transition = null;
  if (outcome === "complete") {
    state = { owner: null, generation: state.generation, status: "anonymous" };
    runCleanups("logout", null);
    emit();
    return;
  }
  if (outcome === "failed") {
    // The user is still signed in: restore the captured owner so the UI recovers.
    state = {
      owner: candidate.owner,
      generation: state.generation,
      status: "ready",
    };
    emit();
    return;
  }
  state = { owner: null, generation: state.generation, status: "checking" };
  emit();
}

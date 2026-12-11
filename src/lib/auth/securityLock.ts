// Durable single-owner exclusion for auth/workspace writes. No TTL or lease theft: an
// uncertain owner keeps the lock until a same-owner reconciliation path clears it.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { getSecurityLocksCollection } from "@/lib/db/collections";
import { getMutationOperationId } from "./mutationJournal";
import type { SecurityLockContext } from "./mutationTypes";

export type { SecurityLockContext } from "./mutationTypes";

const WRITE_OPTIONS = { writeConcern: { w: 1, j: true } } as const;
const ACQUIRE_WINDOW_MS = 2000;

/** Retryable 503 when another owner holds the lock past the bounded acquisition window. */
export class SecurityLockUnavailableError extends Error {
  readonly status = 503;
  readonly code = "security_lock_unavailable";
  constructor(message = "Security lock is held by another operation") {
    super(message);
    this.name = "SecurityLockUnavailableError";
  }
}

/** 503 when this owner can no longer prove it holds the lock. */
export class SecurityLockLostError extends Error {
  readonly status = 503;
  readonly code = "security_lock_lost";
  constructor(message = "Security lock ownership was lost") {
    super(message);
    this.name = "SecurityLockLostError";
  }
}

type HeldLock = {
  key: string;
  ownerToken: string;
  operationId: string;
  phase: "admitting" | "writing";
};

type LockStore = { held: Map<string, HeldLock>; order: HeldLock[] };

const lockStorage = new AsyncLocalStorage<LockStore>();

function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Documented acquisition order: bootstrap, workspace (lexicographic), preferences, store. */
function lockRank(key: string): number | null {
  if (key === "auth:bootstrap") return 0;
  if (key.startsWith("workspace:")) return 1;
  if (key.startsWith("preferences:")) return 2;
  if (key.startsWith("store:")) return 3;
  if (key.startsWith("audit:")) return 4;
  return null;
}

function enforceOrder(store: LockStore, key: string): void {
  const last = store.order[store.order.length - 1];
  if (!last) return;
  const previousRank = lockRank(last.key);
  const nextRank = lockRank(key);
  // Unknown keys are allowed; the comparator only rejects known reverse/nested order.
  if (previousRank === null || nextRank === null) return;
  if (nextRank < previousRank || (nextRank === previousRank && key <= last.key)) {
    throw new SecurityLockUnavailableError(
      `Security lock order violation: cannot acquire ${key} while holding ${last.key}`,
    );
  }
}

async function acquireLock(key: string, ownerToken: string, operationId: string): Promise<void> {
  const locks = await getSecurityLocksCollection();
  const deadline = Date.now() + ACQUIRE_WINDOW_MS;
  let delay = 20;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SecurityLockUnavailableError();
    try {
      // The installed driver bounds the insert itself, so a stalled acquisition cannot outlive
      // the caller's window and no abandoned insert is left racing a replacement owner.
      await locks.insertOne(
        { _id: key, ownerToken, operationId, phase: "admitting", acquiredAt: new Date() },
        { ...WRITE_OPTIONS, timeoutMS: remaining },
      );
      return;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const left = deadline - Date.now();
      if (left <= 0) throw new SecurityLockUnavailableError();
      await sleep(Math.min(delay, left));
      delay = Math.min(delay * 2, 200);
    }
  }
}

async function releaseLock(key: string, ownerToken: string, operationId: string): Promise<boolean> {
  const locks = await getSecurityLocksCollection();
  const result = await locks.deleteOne({ _id: key, ownerToken, operationId }, WRITE_OPTIONS);
  return result.deletedCount === 1;
}

function forget(store: LockStore, key: string): void {
  store.held.delete(key);
  store.order = store.order.filter((entry) => entry.key !== key);
}

export async function withSecurityLock<T>(
  key: string,
  operation: (lock: SecurityLockContext) => Promise<T>,
): Promise<T> {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("Security lock key must be a non-empty string");
  }
  const parent = lockStorage.getStore();
  const store: LockStore = parent ?? { held: new Map(), order: [] };
  if (store.held.has(key)) {
    throw new SecurityLockUnavailableError(
      `Security lock ${key} is already held in this async context; reacquisition is forbidden`,
    );
  }
  if (parent) enforceOrder(store, key);

  const operationId = store.order[0]?.operationId ?? getMutationOperationId() ?? randomUUID();
  const ownerToken = randomUUID();
  await acquireLock(key, ownerToken, operationId);

  const held: HeldLock = { key, ownerToken, operationId, phase: "admitting" };
  store.held.set(key, held);
  store.order.push(held);

  // "admitting" = no business write was attempted; "uncertain" = a marker transition was
  // attempted but not confirmed; "writing" = the owner-CAS confirmed the writing phase.
  let state: "admitting" | "uncertain" | "writing" = "admitting";
  const forgetSafely = () => {
    try {
      forget(store, key);
    } catch {
      /* the durable row, not this cache, owns exclusion */
    }
  };
  const context: SecurityLockContext = {
    ownerToken,
    operationId,
    async markWriteStarted(): Promise<void> {
      if (state === "writing") return;
      if (state === "uncertain") {
        // An earlier marker acknowledgement already failed: never trust the local admitting
        // cache, never write, and keep the exclusion for same-owner reconciliation.
        throw new SecurityLockLostError("Security lock writing phase is uncertain");
      }
      // From here on an exception may have changed (or may still change) the durable row, so
      // the caller must not fall back to a read-only release.
      state = "uncertain";
      try {
        const locks = await getSecurityLocksCollection();
        const result = await locks.updateOne(
          { _id: key, ownerToken, operationId, phase: "admitting" },
          { $set: { phase: "writing" } },
          WRITE_OPTIONS,
        );
        if (result.modifiedCount === 1) {
          held.phase = "writing";
          state = "writing";
          return;
        }
        const current = await locks.findOne({ _id: key });
        if (
          current &&
          current.ownerToken === ownerToken &&
          current.operationId === operationId &&
          current.phase === "writing"
        ) {
          held.phase = "writing";
          state = "writing";
          return;
        }
        throw new SecurityLockLostError();
      } catch (error) {
        // An unacknowledged marker (raw driver error/timeout) is never trusted as admitting.
        if (error instanceof SecurityLockLostError) throw error;
        throw new SecurityLockLostError();
      }
    },
  };

  try {
    const result = parent
      ? await operation(context)
      : await lockStorage.run(store, () => operation(context));
    let released = false;
    try {
      released = await releaseLock(key, ownerToken, operationId);
    } catch {
      released = false;
    }
    forgetSafely();
    if (!released) throw new SecurityLockLostError("Security lock release was not confirmed");
    return result;
  } catch (error) {
    // Only a provably read-only failure may release. A failed marker transition or any
    // post-marker exception/timeout retains the exclusion for reconciliation.
    // A durable journal outcome is already recorded, so releasing lets the next owner (or the
    // row's own _grant completion) reconcile it instead of wedging the workspace forever.
    const durableOutcome =
      typeof error === "object" &&
      error !== null &&
      typeof (error as { code?: unknown }).code === "string" &&
      ((error as { code: string }).code === "mutation_pending" ||
        (error as { code: string }).code === "mutation_unavailable");
    if (state === "admitting" || durableOutcome) {
      let released = false;
      try {
        released = await releaseLock(key, ownerToken, operationId);
      } catch {
        released = false;
      }
      if (!released) {
        // The admission error is a policy denial only if the lock was provably released.
        // An unknown release leaves exclusion in force, so surface 503, never the denial.
        forgetSafely();
        throw new SecurityLockLostError("Security lock release was not confirmed");
      }
    }
    forgetSafely();
    throw error;
  }
}

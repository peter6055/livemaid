import type { Db } from "mongodb";

/** Thrown when a required integrity constraint (unique email / active membership) is missing. */
export class IndexInitializationError extends Error {
  constructor(failedRequired: string[]) {
    super(`Required database indexes failed to create: ${failedRequired.join(", ")}`);
    this.name = "IndexInitializationError";
  }
}

type IndexSpec = [
  collection: string,
  keys: Record<string, 1>,
  options?: {
    unique?: true;
    partialFilterExpression?: Record<string, unknown>;
    name?: string;
    expireAfterSeconds?: number;
  },
  // Required indexes are integrity constraints: without them sign-ins and memberships would
  // silently accept duplicates, so a failure must fail the request instead of logging.
  required?: true,
];

// Queries run without these indexes are full collection scans (users.findOne by
// email, memberships by workspaceId), so they are created once on first use.
const INDEXES: IndexSpec[] = [
  ["users", { email: 1 }, { unique: true }, true],
  ["memberships", { userId: 1, workspaceId: 1, status: 1 }],
  // One active membership per (user, workspace). Pending invites have userId: null and are
  // deliberately outside the partial filter, so several invites can coexist in a workspace.
  // This is the constraint multi-workspace switching/provisioning relies on.
  [
    "memberships",
    { userId: 1, workspaceId: 1 },
    { unique: true, partialFilterExpression: { status: "active" } },
    true,
  ],
  ["memberships", { invitedEmail: 1, status: 1 }],
  ["memberships", { workspaceId: 1, status: 1 }],
  // One identity per provider subject. MongoDB refuses this same-key unique index while the
  // legacy non-unique one exists, so the deliberate scripts/replace-account-subject-index.mjs
  // replacement drops it first; a dirty duplicate blocks new grants instead of adopting an
  // account by email.
  [
    "accounts",
    { provider: 1, providerAccountId: 1 },
    { unique: true, name: "account_subject_unique" },
    true,
  ],
  ["accounts", { userId: 1 }],
  ["mutationJournal", { "recovery.rootOperationId": 1 }],
  ["mutationJournal", { state: 1 }],
  ["securityLocks", { phase: 1 }],
  // Exactly one success audit per admitted operation. Historical unkeyed events stay untouched
  // by the partial filter; a dirty keyed duplicate blocks the unique index instead of guessing.
  [
    "auditLogs",
    { operationId: 1 },
    {
      unique: true,
      name: "audit_operation_unique",
      partialFilterExpression: { operationId: { $type: "string" } },
    },
    true,
  ],
  // #256 raw ordinary audit payload retires after 90 days. MongoDB runs the TTL as the server;
  // proofs, pending reservations and incident evidence never carry this expiry.
  ["auditLogs", { expiresAt: 1 }, { expireAfterSeconds: 0, name: "audit_expiry_ttl" }, true],
  // Literal per-partition sequence order is the chain position; anchored duplicates must never
  // insert. The partial filter keeps honest pre-#256 rows (which have no sequence) writable
  // instead of turning every later workspace write into a false 503.
  [
    "auditLogs",
    { workspaceId: 1, sequence: 1 },
    {
      unique: true,
      name: "audit_workspace_sequence_unique",
      partialFilterExpression: { sequence: { $exists: true } },
    },
    true,
  ],
  // Back-channel logout replay ledger: implicit _id is the unique key; TTL bounds retention.
  ["oidcLogoutEvents", { expiresAt: 1 }, { expireAfterSeconds: 0 }],
  // #251 per-deployment rate limit buckets. Admission itself resets expired windows; the TTL
  // only bounds retention (window + 180s), so a late deletion can never grant fresh permits.
  ["rateLimitBuckets", { expiresAt: 1 }, { expireAfterSeconds: 0 }, true],
];

function labelFor([collection, keys]: IndexSpec): string {
  return `${collection} ${JSON.stringify(keys)}`;
}

/**
 * Creates the indexes the app's queries rely on. Idempotent. Required indexes fail
 * closed: if a unique email or unique active-membership index cannot be created,
 * every other index is still attempted and then `IndexInitializationError` is thrown.
 * Optional failures are logged and reported as `false` so the caller retries later;
 * `true` means every index exists.
 */
export async function ensureIndexes(db: Db): Promise<boolean> {
  const results = await Promise.allSettled(
    INDEXES.map(([collection, keys, options]) =>
      db.collection(collection).createIndex(keys, options),
    ),
  );

  const failedRequired: string[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    const spec = INDEXES[index];
    const label = labelFor(spec);
    console.error(`Failed to create index ${label}:`, result.reason);
    if (spec[3]) failedRequired.push(label);
  });

  if (failedRequired.length > 0) {
    throw new IndexInitializationError(failedRequired);
  }

  return results.every((result) => result.status === "fulfilled");
}

type ReadinessCheckOptions = { signal: AbortSignal; deadline: number };

type ListedIndex = {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
};

function remaining(options: ReadinessCheckOptions): number {
  return Math.max(1, Math.min(1500, options.deadline - Date.now()));
}

/** Order-sensitive key comparison: `{a:1,b:1}` is not the same constraint as `{b:1,a:1}`. */
function sameKeys(
  actual: Record<string, unknown> | undefined,
  expected: Record<string, 1>,
): boolean {
  if (!actual) return false;
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  return (
    actualKeys.length === expectedKeys.length &&
    expectedKeys.every((key, index) => actualKeys[index] === key && actual[key] === expected[key])
  );
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function matches(actual: ListedIndex, spec: IndexSpec): boolean {
  if (!sameKeys(actual.key, spec[1])) return false;
  const options = spec[2] ?? {};
  if (Boolean(actual.unique) !== Boolean(options.unique)) return false;
  if (options.name !== undefined && actual.name !== options.name) return false;
  if (
    (options.partialFilterExpression === undefined) !==
    (actual.partialFilterExpression === undefined)
  ) {
    return false;
  }
  if (
    options.partialFilterExpression !== undefined &&
    canonical(actual.partialFilterExpression) !== canonical(options.partialFilterExpression)
  ) {
    return false;
  }
  if (options.expireAfterSeconds !== undefined) {
    if (actual.expireAfterSeconds !== options.expireAfterSeconds) return false;
  } else if (actual.expireAfterSeconds !== undefined) {
    return false;
  }
  return true;
}

/**
 * Read-only readiness assertion (#252): every required registry index must be present with the
 * exact ordered keys, uniqueness, name, partial filter and TTL. No DDL, no duplicate scan and no
 * shortcut from a previous successful initialization — listIndexes is the proof.
 */
export async function assertRequiredIndexes(db: Db, options: ReadinessCheckOptions): Promise<void> {
  const required = INDEXES.filter((spec) => spec[3]);
  const collections = [...new Set(required.map(([collection]) => collection))];
  for (const collection of collections) {
    if (options.signal.aborted) throw new Error("Index readiness aborted");
    let indexes: ListedIndex[];
    try {
      // The installed driver does not accept AbortSignal on listIndexes; CSOT bounds the
      // command and the cursor is always closed.
      const cursor = db.collection(collection).listIndexes({ timeoutMS: remaining(options) });
      try {
        indexes = (await cursor.toArray()) as ListedIndex[];
      } finally {
        await cursor.close().catch(() => undefined);
      }
    } catch (error) {
      throw new Error(
        `Required index metadata is unavailable for ${collection}: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
    }
    for (const spec of required.filter(([name]) => name === collection)) {
      if (!indexes.some((index) => matches(index, spec))) {
        throw new Error(`Required index is missing or wrong: ${labelFor(spec)}`);
      }
    }
  }
}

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
  options?: { unique?: true; partialFilterExpression?: Record<string, unknown> },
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
  ["accounts", { provider: 1, providerAccountId: 1 }],
  ["accounts", { userId: 1 }],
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

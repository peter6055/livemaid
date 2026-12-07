// Foundation types for the durable mutation journal and security locks. Consumers (#228,
// #229, #233, #235) import these; they must not redeclare them.
import type { AuditAction } from "./audit";

export type AuditActionOrFoundationAction = AuditAction | "user.session_revoke";

export type MutationIntent = {
  operationId: string;
  actorId: string;
  workspaceId?: string;
  action: AuditActionOrFoundationAction;
  targetId: string;
  expectedRevision: number | null;
  createdAt: Date;
};

export type LockRef = {
  kind: "mongo" | "fs";
  key: string;
  ownerToken: string;
  operationId: string;
  inode?: string;
};

export type Target =
  | {
      kind: "mongo";
      collection:
        | "users"
        | "workspaces"
        | "memberships"
        | "accounts"
        | "authConfiguration"
        | "userPreferences"
        | "oidcLogoutEvents";
      id: { type: "oid" | "string"; value: string };
    }
  | { kind: "fs"; record: "diagram" | "folder"; id: string };

export type Step = {
  index: number;
  target: Target;
  expectedRevision: number | null;
  nextRevision: number;
  beforeDigest: string | null;
  afterDigest: string;
  before: unknown | null;
  after: unknown;
  kind: "insert" | "replace" | "epochIncrement";
  effect: "grant" | "revoke" | "neutral";
};

export type PlanHeader = {
  v: 1;
  rootOperationId: string;
  parentOperationId?: string;
  lockRefs: LockRef[];
  sink: "mongo" | "local";
  deploymentId: string;
  storeId: string;
  prerequisite?: { intent: MutationIntent; plan: MongoPlan };
  kind: "fs" | "membership" | "identity" | "session" | "preferences";
  audit: {
    id: string;
    ipHash: string | null;
    metadata: Record<string, unknown>;
    planDigest: string;
  };
  finalizer?: {
    kind: "logoutLedgerApplied";
    target: Target;
    expectedRevision: number;
    expectedDigest: string;
    after: unknown;
    afterDigest: string;
  };
};

export type MongoPlan = PlanHeader & { backend: "mongo"; steps: Step[] };

export type FsPlan = PlanHeader & { backend: "fs"; steps: Step[] };

export type RecoveryPlan = MongoPlan | FsPlan;

export type PreparedSessionRevocation = { intent: MutationIntent; plan: MongoPlan };

export type IdentityWriteBoundary = {
  preparePreLoginRevocation(parentOperationId: string): Promise<PreparedSessionRevocation | null>;
  beforeIdentityWrite(): Promise<void>;
};

export type SecurityLockContext = {
  ownerToken: string;
  operationId: string;
  markWriteStarted(): Promise<void>;
};

export type AppliedMutationReceipt = {
  operationId: string;
  planDigest: string;
  appliedAt: Date;
  targets: Array<{ target: Target; revision: number; digest: string }>;
};

/** Durable proof that the single success audit for an operation was inserted. */
export type AuditCommitReceipt = {
  operationId: string;
  auditId: string;
  planDigest: string;
  actorId: string;
  workspaceId?: string;
  action: AuditActionOrFoundationAction;
  targetId: string;
  createdAt: Date;
  ipHash: string | null;
  metadata?: Record<string, unknown>;
  /** External append-only authority binding (#256); absent on unanchored legacy rows. */
  storeId?: string;
  partitionId?: string;
  sequence?: string;
  chainHash?: string;
  expiresAt?: string;
  anchorReceiptId?: string;
  anchorDigest?: string;
  anchorSignature?: string;
  anchorKeyId?: string;
};

export type MutationJournalState =
  | "prepared"
  | "applying"
  | "applied"
  | "audited"
  | "complete"
  | "aborted";

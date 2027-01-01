import type { Collection, ObjectId } from "mongodb";
import type {
  AppliedMutationReceipt,
  AuditCommitReceipt,
  MutationIntent,
  MutationJournalState,
  RecoveryPlan,
} from "@/lib/auth/mutationTypes";
import { getMongoClient } from "./client";

export type MembershipRole = "owner" | "admin" | "member";

export interface DbMutationMarker {
  revision: number;
  operationId: string;
}

export interface DbUser {
  _id: ObjectId;
  email: string;
  name?: string;
  image?: string;
  /** When false, sign-in is rejected. Omitted/true means active. */
  active?: boolean;
  sessionEpoch?: number;
  _mutation?: DbMutationMarker;
  _grant?: {
    operationId: string;
    previousRole: MembershipRole | null;
    previousStatus: "active" | "pending" | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface DbWorkspace {
  _id: ObjectId;
  name: string;
  createdBy: ObjectId;
  _mutation?: DbMutationMarker;
  _grant?: {
    operationId: string;
    previousRole: MembershipRole | null;
    previousStatus: "active" | "pending" | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface DbMembership {
  _id: ObjectId;
  userId: ObjectId | null;
  workspaceId: ObjectId;
  role: MembershipRole;
  invitedEmail: string | null;
  status: "active" | "pending" | "removed";
  /** Permanent removal tombstone: the row is never revived and is excluded from all queries. */
  removedAt?: Date;
  _mutation?: DbMutationMarker;
  _grant?: {
    operationId: string;
    previousRole: MembershipRole | null;
    previousStatus: "active" | "pending" | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

/**
 * OIDC subject linkage. `{provider, providerAccountId}` is the identity key; the account
 * payload never contains an OAuth token because the admission resolver writes this row
 * itself instead of the Auth.js adapter.
 */
export interface DbAccount {
  _id: ObjectId;
  provider: string;
  providerAccountId: string;
  type: string;
  userId: ObjectId;
  _mutation?: DbMutationMarker;
}

export interface DbMutationJournal {
  _id: string;
  intent: MutationIntent;
  recovery: RecoveryPlan;
  state: MutationJournalState;
  planDigest: string;
  appliedReceipt?: AppliedMutationReceipt;
  auditReceipt?: AuditCommitReceipt;
  createdAt: Date;
  updatedAt?: Date;
  completedAt?: Date;
  finalizerDone?: boolean;
}

export interface DbSecurityLock {
  _id: string;
  ownerToken: string;
  operationId: string;
  phase: "admitting" | "writing";
  acquiredAt: Date;
}

export interface DbAuthConfiguration {
  _id: string;
  issuer: string;
}

/** OIDC Back-Channel Logout replay ledger (contract item 12). */
export interface DbOidcLogoutEvent {
  _id: string;
  issuer: string;
  jti: string;
  userId: string;
  operationId: string;
  expiresAt: Date;
  outcome: "pending" | "applied";
}

async function getDb() {
  const client = await getMongoClient();
  return client.db();
}

export async function getUsersCollection(): Promise<Collection<DbUser>> {
  return (await getDb()).collection<DbUser>("users");
}

export async function getWorkspacesCollection(): Promise<Collection<DbWorkspace>> {
  return (await getDb()).collection<DbWorkspace>("workspaces");
}

export async function getMembershipsCollection(): Promise<Collection<DbMembership>> {
  return (await getDb()).collection<DbMembership>("memberships");
}

export async function getAccountsCollection(): Promise<Collection<DbAccount>> {
  return (await getDb()).collection<DbAccount>("accounts");
}

export async function getMutationJournalCollection(): Promise<Collection<DbMutationJournal>> {
  return (await getDb()).collection<DbMutationJournal>("mutationJournal");
}

export async function getSecurityLocksCollection(): Promise<Collection<DbSecurityLock>> {
  return (await getDb()).collection<DbSecurityLock>("securityLocks");
}

export async function getAuthConfigurationCollection(): Promise<Collection<DbAuthConfiguration>> {
  return (await getDb()).collection<DbAuthConfiguration>("authConfiguration");
}

export async function getOidcLogoutEventsCollection(): Promise<Collection<DbOidcLogoutEvent>> {
  return (await getDb()).collection<DbOidcLogoutEvent>("oidcLogoutEvents");
}

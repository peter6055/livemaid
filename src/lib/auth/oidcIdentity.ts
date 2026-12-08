// Subject-first OIDC admission (#228). Provider + subject is the identity; email is a
// profile attribute only after an exact verified subject resolution. All reads happen before
// any write, and the single identity write is sealed in the mutation journal. Denied
// admissions invoke neither boundary method and change no business state.
import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import type { DbAccount, DbMembership, DbUser, DbWorkspace } from "@/lib/db/collections";
import {
  getAccountsCollection,
  getAuthConfigurationCollection,
  getMembershipsCollection,
  getUsersCollection,
  getWorkspacesCollection,
} from "@/lib/db/collections";
import { getDeploymentId } from "./deploymentIdentity";
import { oidcTrustsUnverifiedEmail } from "./appConfig";
import {
  applyPreparedMutation,
  completeAuditedMutation,
  computePlanDigest,
  digestValue,
  prepareAuditedMutation,
  withMutationOperationId,
} from "./mutationJournal";
import type {
  IdentityWriteBoundary,
  LockRef,
  MongoPlan,
  MutationIntent,
  PreparedSessionRevocation,
  SecurityLockContext,
  Step,
  Target,
} from "./mutationTypes";
import { withSecurityLock } from "./securityLock";
import { normalizeEmail } from "./workspace";

export interface OidcProfile {
  sub: string;
  email?: string;
  name?: string;
  image?: string;
  email_verified?: unknown;
  iss?: string;
}

export type OidcAccount = {
  provider: string;
  type: string;
  providerAccountId: string;
};

const ISSUER_ID = "oidc-issuer";
const BOOTSTRAP_LOCK = "auth:bootstrap";
const DEFAULT_WORKSPACE_NAME = "My Workspace";

/** A protocol-valid identity that admission refused. Never a dependency failure. */
export class OidcIdentityDeniedError extends Error {
  readonly status = 403;
  readonly code = "oidc_identity_denied";
  constructor(message = "OIDC identity was not admitted") {
    super(message);
    this.name = "OidcIdentityDeniedError";
  }
}

function deny(reason: string): never {
  throw new OidcIdentityDeniedError(reason);
}

type Intrinsic = {
  sub: string;
  email: string;
  name?: string;
  image?: string;
};

/**
 * Validate the raw protocol fields. `email_verified` must be literal `true`, except that an
 * issuer which authenticates users itself and omits the claim may be opted into trusting its
 * email (AUTH_OIDC_TRUST_UNVERIFIED_EMAIL).
 */
function readIntrinsic(profile: unknown, account: unknown): Intrinsic {
  if (typeof profile !== "object" || profile === null) deny("profile");
  if (typeof account !== "object" || account === null) deny("account");
  const p = profile as Record<string, unknown>;
  const a = account as Record<string, unknown>;

  const configuredIssuer = process.env.AUTH_OIDC_ISSUER?.trim();
  if (!configuredIssuer) deny("issuer is not configured");
  if (a.provider !== "oidc" || a.type !== "oidc") deny("provider mismatch");
  if (typeof a.providerAccountId !== "string" || a.providerAccountId.length === 0) {
    deny("subject is missing");
  }
  if (typeof p.sub !== "string" || p.sub.length === 0 || p.sub !== a.providerAccountId) {
    deny("subject mismatch");
  }
  if (typeof p.email !== "string" || p.email.trim() === "") deny("email is missing");
  // false / "true" / 1 / null / [] / {} are all denials: only boolean true passes. A trusted
  // issuer may omit the claim, but never assert it as false.
  if (
    p.email_verified !== true &&
    !(p.email_verified === undefined && oidcTrustsUnverifiedEmail())
  ) {
    deny("email is not verified");
  }
  if (p.iss !== configuredIssuer) deny("issuer mismatch");

  return {
    sub: p.sub,
    email: normalizeEmail(p.email),
    name: typeof p.name === "string" ? p.name : undefined,
    image: typeof p.image === "string" ? p.image : undefined,
  };
}

type Admission =
  | { kind: "linked"; user: DbUser; workspaceId: ObjectId; issuerToCreate?: string }
  | { kind: "linked-bootstrap"; user: DbUser; issuerToCreate?: string }
  | { kind: "linked-invite"; user: DbUser; invite: DbMembership; issuerToCreate?: string }
  | { kind: "invite"; invite: DbMembership; issuerToCreate?: string }
  | { kind: "bootstrap"; issuerToCreate?: string };

/**
 * The issuer singleton is written only on a clean first admission. An extant account without a
 * binding fails closed: an operator must verify the original issuer and write it explicitly.
 */
async function readIssuerBinding(issuer: string): Promise<string | undefined> {
  const configs = await getAuthConfigurationCollection();
  const stored = await configs.findOne({ _id: ISSUER_ID });
  if (stored) {
    if (stored.issuer !== issuer) deny("issuer changed");
    return undefined;
  }
  const accounts = await getAccountsCollection();
  if (await accounts.findOne({})) deny("issuer binding is missing");
  return issuer;
}

async function readLinkedAccount(
  sub: string,
): Promise<{ account: DbAccount; user: DbUser } | null> {
  const accounts = await getAccountsCollection();
  const rows = await accounts.find({ provider: "oidc", providerAccountId: sub }).toArray();
  if (rows.length === 0) return null;
  if (rows.length !== 1) deny("conflicting subject links");
  const account = rows[0];
  if (account.type !== "oidc") deny("link type mismatch");
  if (!(account.userId instanceof ObjectId)) deny("link has no user");
  const users = await getUsersCollection();
  const user = await users.findOne({ _id: account.userId });
  if (!user) deny("linked user is missing");
  if (user.active === false) deny("linked user is disabled");
  return { account, user };
}

async function readOnlyAdmission(intrinsic: Intrinsic): Promise<Admission> {
  const issuerToCreate = await readIssuerBinding(process.env.AUTH_OIDC_ISSUER!.trim());
  const linked = await readLinkedAccount(intrinsic.sub);
  const users = await getUsersCollection();

  if (linked) {
    const { user } = linked;
    // A subject may refresh its profile to an unowned email, but never adopt another user's.
    if (user.email !== intrinsic.email) {
      const owner = await users.findOne({ email: intrinsic.email });
      if (owner && !owner._id.equals(user._id)) deny("email belongs to another user");
    }

    const memberships = await getMembershipsCollection();
    const active = await memberships
      .find({ userId: user._id, status: "active" })
      .sort({ _id: 1 })
      .toArray();
    if (active.length > 0) {
      const workspaces = await getWorkspacesCollection();
      let workspaceId: ObjectId | null = null;
      for (const membership of active) {
        if (!(membership.workspaceId instanceof ObjectId)) deny("membership has no workspace");
        const workspace = await workspaces.findOne({ _id: membership.workspaceId });
        if (!workspace) deny("membership workspace is missing");
        workspaceId ??= membership.workspaceId;
      }
      if (!workspaceId) deny("no workspace");
      return { kind: "linked", user, workspaceId, issuerToCreate };
    }

    const anyWorkspace = await getWorkspacesCollection().then((collection) =>
      collection.findOne({}),
    );
    if (anyWorkspace) {
      // A removed user re-invited by email may claim that exact pending invite; without one it
      // still cannot bootstrap a second workspace.
      const pending = await memberships
        .find({ invitedEmail: intrinsic.email, status: "pending" })
        .sort({ _id: 1 })
        .toArray();
      if (pending.length > 0) {
        return { kind: "linked-invite", user, invite: pending[0], issuerToCreate };
      }
      deny("workspace already exists; an invite is required");
    }
    return { kind: "linked-bootstrap", user, issuerToCreate };
  }

  // A brand-new subject must never adopt an existing user by email, even when verified.
  if (await users.findOne({ email: intrinsic.email })) deny("email belongs to another user");

  const memberships = await getMembershipsCollection();
  // Multiple pending invites are only legal across different workspaces (one per workspace is
  // enforced by the partial unique index). Pick the canonical lowest id; the workspace lock
  // re-reads the exact row before the claim.
  const pending = await memberships
    .find({ invitedEmail: intrinsic.email, status: "pending" })
    .sort({ _id: 1 })
    .toArray();
  if (pending.length > 0) return { kind: "invite", invite: pending[0], issuerToCreate };

  const anyWorkspace = await getWorkspacesCollection().then((collection) => collection.findOne({}));
  if (anyWorkspace) deny("workspace already exists; an invite is required");
  return { kind: "bootstrap", issuerToCreate };
}

type InviteSelection = { membership: DbMembership; workspace: DbWorkspace };

async function reReadInvite(invite: DbMembership, email: string): Promise<InviteSelection> {
  if (!(invite._id instanceof ObjectId) || !(invite.workspaceId instanceof ObjectId)) {
    deny("invite is malformed");
  }
  const memberships = await getMembershipsCollection();
  const current = await memberships.findOne({ _id: invite._id });
  if (!current) deny("invite was canceled");
  if (current.status !== "pending") deny("invite is no longer pending");
  if (current.userId) deny("invite was already claimed");
  if (current.invitedEmail !== email) deny("invite email changed");
  if (!current.workspaceId.equals(invite.workspaceId)) deny("invite workspace changed");
  if (current.role !== "admin" && current.role !== "member") deny("invite role is invalid");
  const workspaces = await getWorkspacesCollection();
  const workspace = await workspaces.findOne({ _id: current.workspaceId });
  if (!workspace) deny("invite workspace is missing");
  return { membership: current, workspace };
}

function deterministicAuditId(operationId: string): string {
  const hex = crypto.createHash("sha256").update(operationId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function oidTarget(
  collection: "users" | "workspaces" | "memberships" | "accounts",
  id: ObjectId,
): Target {
  return { kind: "mongo", collection, id: { type: "oid", value: id.toHexString() } };
}

/** Deep-copy a plain plan image so the parent plan never shares a reference with its child. */
function cloneImage(value: unknown): unknown {
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof ObjectId) return new ObjectId(value);
  if (Array.isArray(value)) return value.map(cloneImage);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneImage(item);
    return out;
  }
  return value;
}

function makeStep(
  index: number,
  target: Target,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  expectedRevision: number | null,
  kind: "insert" | "replace",
  effect: "grant" | "revoke" | "neutral",
): Step {
  return {
    index,
    target,
    expectedRevision,
    nextRevision: (expectedRevision ?? 0) + 1,
    beforeDigest: before === null ? null : digestValue(before),
    afterDigest: digestValue(after),
    before,
    after,
    kind,
    effect,
  };
}

type PlanInputs = {
  operationId: string;
  intrinsic: Intrinsic;
  admission: Admission;
  selection?: InviteSelection;
  child: PreparedSessionRevocation | null;
  lockRefs: LockRef[];
  now: Date;
};

function buildIdentityPlan(inputs: PlanInputs): {
  intent: MutationIntent;
  plan: MongoPlan;
  user: DbUser;
} {
  const { operationId, intrinsic, admission, selection, child, lockRefs, now } = inputs;
  const steps: Step[] = [];
  let resolvedUser: DbUser;
  let intentWorkspaceId: string | undefined;

  const push = (
    target: Target,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
    expectedRevision: number | null,
    kind: "insert" | "replace",
    effect: "grant" | "revoke" | "neutral",
  ) => {
    steps.push(makeStep(steps.length, target, before, after, expectedRevision, kind, effect));
  };

  const addBootstrap = (userId: ObjectId) => {
    const workspaceId = new ObjectId();
    const workspace: Record<string, unknown> = {
      _id: workspaceId,
      name: DEFAULT_WORKSPACE_NAME,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
      _mutation: { revision: 1, operationId },
    };
    push(oidTarget("workspaces", workspaceId), null, workspace, null, "insert", "grant");
    const membershipId = new ObjectId();
    const membership: Record<string, unknown> = {
      _id: membershipId,
      userId,
      workspaceId,
      role: "admin",
      invitedEmail: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
      _mutation: { revision: 1, operationId },
    };
    push(oidTarget("memberships", membershipId), null, membership, null, "insert", "grant");
    intentWorkspaceId = workspaceId.toHexString();
  };

  const addClaim = (userId: ObjectId, invite: InviteSelection) => {
    const before = { ...invite.membership } as Record<string, unknown>;
    const expectedRevision = invite.membership._mutation?.revision ?? null;
    const after: Record<string, unknown> = {
      ...before,
      userId,
      status: "active",
      updatedAt: now,
      _mutation: { revision: (expectedRevision ?? 0) + 1, operationId },
    };
    push(
      oidTarget("memberships", invite.membership._id),
      before,
      after,
      expectedRevision,
      "replace",
      "grant",
    );
    intentWorkspaceId = invite.workspace._id.toHexString();
  };

  if (
    admission.kind === "linked" ||
    admission.kind === "linked-bootstrap" ||
    admission.kind === "linked-invite"
  ) {
    const user = admission.user;
    const childMatches = child !== null && child.intent.targetId === user._id.toHexString();
    const childStep = childMatches ? child.plan.steps[0] : null;
    // A=B: the child revocation runs first, so the parent must expect (and preserve) its
    // epoch increment instead of obstructing on the pre-hook image.
    const before = childStep
      ? (cloneImage(childStep.after) as Record<string, unknown>)
      : ({ ...user } as Record<string, unknown>);
    const expectedRevision = childStep
      ? childStep.nextRevision
      : (user._mutation?.revision ?? null);
    const after: Record<string, unknown> = {
      ...before,
      email: intrinsic.email,
      sessionEpoch: typeof before.sessionEpoch === "number" ? before.sessionEpoch : 0,
      updatedAt: now,
      _mutation: { revision: (expectedRevision ?? 0) + 1, operationId },
    };
    if (intrinsic.name !== undefined) after.name = intrinsic.name;
    if (intrinsic.image !== undefined) after.image = intrinsic.image;
    push(
      oidTarget("users", user._id),
      childStep ? before : ({ ...user } as Record<string, unknown>),
      after,
      expectedRevision,
      "replace",
      "neutral",
    );
    resolvedUser = after as unknown as DbUser;
    if (admission.kind === "linked") {
      intentWorkspaceId = admission.workspaceId.toHexString();
    } else if (admission.kind === "linked-invite") {
      if (!selection) deny("invite selection is missing");
      addClaim(user._id, selection);
    } else {
      addBootstrap(user._id);
    }
  } else {
    const userId = new ObjectId();
    const user: Record<string, unknown> = {
      _id: userId,
      email: intrinsic.email,
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
      _mutation: { revision: 1, operationId },
    };
    if (intrinsic.name !== undefined) user.name = intrinsic.name;
    if (intrinsic.image !== undefined) user.image = intrinsic.image;
    push(oidTarget("users", userId), null, user, null, "insert", "grant");
    resolvedUser = user as unknown as DbUser;

    const accountId = new ObjectId();
    const account: Record<string, unknown> = {
      _id: accountId,
      provider: "oidc",
      type: "oidc",
      providerAccountId: intrinsic.sub,
      userId,
      _mutation: { revision: 1, operationId },
    };
    push(oidTarget("accounts", accountId), null, account, null, "insert", "neutral");

    if (admission.kind === "invite" && selection) {
      addClaim(userId, selection);
    } else {
      addBootstrap(userId);
    }
  }

  if (admission.issuerToCreate) {
    const issuer: Record<string, unknown> = {
      _id: ISSUER_ID,
      issuer: admission.issuerToCreate,
      _mutation: { revision: 1, operationId },
    };
    push(
      { kind: "mongo", collection: "authConfiguration", id: { type: "string", value: ISSUER_ID } },
      null,
      issuer,
      null,
      "insert",
      "neutral",
    );
  }

  const userId = (resolvedUser._id as ObjectId).toHexString();
  const intent: MutationIntent = {
    operationId,
    actorId: userId,
    workspaceId: intentWorkspaceId,
    action: "user.login",
    targetId: userId,
    expectedRevision: null,
    createdAt: now,
  };
  const plan: MongoPlan = {
    v: 1,
    rootOperationId: operationId,
    lockRefs,
    sink: "mongo",
    deploymentId: getDeploymentId(),
    storeId: "",
    kind: "identity",
    audit: {
      id: deterministicAuditId(operationId),
      ipHash: null,
      metadata: { provider: "oidc", subject: intrinsic.sub, admission: admission.kind },
      planDigest: "",
    },
    ...(child ? { prerequisite: { intent: child.intent, plan: child.plan } } : {}),
    backend: "mongo",
    steps,
  };
  plan.audit.planDigest = computePlanDigest(plan);
  return { intent, plan, user: resolvedUser };
}

async function finishAdmission(
  intrinsic: Intrinsic,
  admission: Admission,
  selection: InviteSelection | undefined,
  bootstrapLock: SecurityLockContext,
  workspaceLock: SecurityLockContext | undefined,
  boundary: IdentityWriteBoundary,
): Promise<DbUser> {
  const operationId = bootstrapLock.operationId;
  const lockRefs: LockRef[] = [
    {
      kind: "mongo",
      key: BOOTSTRAP_LOCK,
      ownerToken: bootstrapLock.ownerToken,
      operationId: bootstrapLock.operationId,
    },
  ];
  if (workspaceLock) {
    if (!selection) deny("invite selection is missing");
    lockRefs.push({
      kind: "mongo",
      key: `workspace:${selection.workspace._id.toHexString()}`,
      ownerToken: workspaceLock.ownerToken,
      operationId: workspaceLock.operationId,
    });
  }

  // Read-only child preparation happens only after every admission check passed.
  const child = await boundary.preparePreLoginRevocation(operationId);
  if (child) {
    // Copy so the parent and prerequisite plans never share a reference (the journal walks
    // the whole plan and treats a repeated object as circular).
    child.plan.lockRefs = lockRefs.map((reference) => ({ ...reference }));
    child.plan.audit.planDigest = computePlanDigest(child.plan);
  }

  const { intent, plan, user } = buildIdentityPlan({
    operationId,
    intrinsic,
    admission,
    selection,
    child,
    lockRefs,
    now: new Date(),
  });

  // The revocation hook and the parent journal are business writes.
  await bootstrapLock.markWriteStarted();
  if (workspaceLock) await workspaceLock.markWriteStarted();
  await boundary.beforeIdentityWrite();

  await withMutationOperationId(operationId, async () => {
    await prepareAuditedMutation(intent, plan);
    await applyPreparedMutation(operationId);
    await completeAuditedMutation(operationId);
  });
  return user;
}

/**
 * Resolve and admit one verified OIDC identity. Provider + subject is the identity: email,
 * cookie identity and caller-supplied ids never select or link a user.
 */
export async function resolveVerifiedOidcIdentity(
  profile: OidcProfile,
  account: OidcAccount,
  boundary: IdentityWriteBoundary,
): Promise<DbUser> {
  const intrinsic = readIntrinsic(profile, account);
  if (!boundary) deny("identity write boundary is missing");

  return withSecurityLock(BOOTSTRAP_LOCK, async (bootstrapLock) => {
    const admission = await readOnlyAdmission(intrinsic);
    if (admission.kind !== "invite" && admission.kind !== "linked-invite") {
      return finishAdmission(intrinsic, admission, undefined, bootstrapLock, undefined, boundary);
    }
    const workspaceId = admission.invite.workspaceId;
    if (!(workspaceId instanceof ObjectId)) deny("invite workspace is malformed");
    return withSecurityLock(`workspace:${workspaceId.toHexString()}`, async (workspaceLock) => {
      const selection = await reReadInvite(admission.invite, intrinsic.email);
      return finishAdmission(
        intrinsic,
        admission,
        selection,
        bootstrapLock,
        workspaceLock,
        boundary,
      );
    });
  });
}

import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId, type Document } from "mongodb";
import type { Account, Profile } from "next-auth";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/auth", () => ({ isAuthEnabled: () => true, auth: async () => null }));
vi.mock("next/server", async () => ({
  ...(await vi.importActual<typeof import("next/server")>("next/server")),
  connection: async () => {},
}));

const records = vi.hoisted(() => new Map<string, Document[]>());

type Update = { $set?: Document; $inc?: Document };

function getPath(row: Document, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (value === null || typeof value !== "object") return undefined;
    return (value as Record<string, unknown>)[key];
  }, row);
}

function setPath(row: Document, path: string, value: unknown): void {
  const keys = path.split(".");
  let cursor = row;
  for (const key of keys.slice(0, -1)) {
    if (cursor[key] === null || typeof cursor[key] !== "object") cursor[key] = {};
    cursor = cursor[key] as Document;
  }
  cursor[keys[keys.length - 1]] = value;
}

function matches(row: Document, filter: Document): boolean {
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$or") {
      if (!(value as Document[]).some((branch) => matches(row, branch))) return false;
      continue;
    }
    const actual = getPath(row, key);
    if (value instanceof ObjectId) {
      if (!(actual instanceof ObjectId) || !value.equals(actual)) return false;
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const operator = value as Record<string, unknown>;
      if ("$exists" in operator) {
        if ((actual !== undefined) !== operator.$exists) return false;
        continue;
      }
    }
    if (actual !== value) return false;
  }
  return true;
}

vi.mock("@/lib/db/client", async () => {
  const { ObjectId } = await vi.importActual<typeof import("mongodb")>("mongodb");
  function collection(name: string) {
    if (!records.has(name)) records.set(name, []);
    const rows = records.get(name)!;
    return {
      async findOne(filter: Document = {}) {
        return rows.find((row) => matches(row, filter)) ?? null;
      },
      find(filter: Document = {}) {
        let result = rows.filter((row) => matches(row, filter));
        return {
          sort(spec: Record<string, number> = {}) {
            const keys = Object.keys(spec);
            result = [...result].sort((a, b) => {
              for (const key of keys) {
                const left = getPath(a, key) as never;
                const right = getPath(b, key) as never;
                if (left < right) return -1 * spec[key];
                if (left > right) return 1 * spec[key];
              }
              return 0;
            });
            return this;
          },
          async toArray() {
            return result;
          },
        };
      },
      async insertOne(row: Document) {
        if (rows.some((candidate) => String(candidate._id) === String(row._id))) {
          throw Object.assign(new Error("duplicate key"), { code: 11000 });
        }
        rows.push(row);
        return { insertedId: row._id };
      },
      async updateOne(filter: Document, update: Update) {
        const row = rows.find((candidate) => matches(candidate, filter));
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        for (const [key, value] of Object.entries(update.$set ?? {})) setPath(row, key, value);
        for (const [key, value] of Object.entries(update.$inc ?? {})) {
          setPath(row, key, ((getPath(row, key) as number) ?? 0) + (value as number));
        }
        return { matchedCount: 1, modifiedCount: 1 };
      },
      async deleteOne(filter: Document) {
        const index = rows.findIndex((row) => matches(row, filter));
        if (index < 0) return { deletedCount: 0 };
        rows.splice(index, 1);
        return { deletedCount: 1 };
      },
      async countDocuments(filter: Document = {}) {
        return rows.filter((row) => matches(row, filter)).length;
      },
      aggregate(pipeline: Document[]) {
        const filter = pipeline[0].$match ?? {};
        return {
          toArray: async () =>
            rows
              .filter((row) => matches(row, filter))
              .slice(0, 1)
              .map((row) => ({
                ...row,
                workspace: (records.get("workspaces") ?? []).filter((workspace) =>
                  (row.workspaceId as ObjectId).equals(workspace._id as ObjectId),
                ),
              })),
        };
      },
    };
  }
  return { getMongoClient: async () => ({ db: () => ({ collection }) }) };
});

import { createAuthConfig } from "@/lib/auth/config";
import type { IdentityWriteBoundary } from "@/lib/auth/mutationTypes";
import LoginPage from "@/app/login/page";

const ISSUER = "https://idp.example.test";
const KEY_ID = "oidc-identity-key";
let signingKey: CryptoKey;
let jwksBody: { keys: unknown[] };

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  signingKey = privateKey;
  jwksBody = {
    keys: [{ ...(await exportJWK(publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" }],
  };
});

function discoveryBody() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    userinfo_endpoint: `${ISSUER}/userinfo`,
    jwks_uri: `${ISSUER}/jwks`,
  };
}
const userId = new ObjectId();
const workspaceId = new ObjectId();
const subject = "stable-oidc-subject";
const oldEmail = "old@example.test";

/** The explicit request-local boundary an auth-mode sign-in now requires. */
/** Business collections only: acquiring/releasing a lock may create an empty infra collection. */
function businessState(): string {
  return JSON.stringify(
    [...records].filter(
      ([collection]) => collection !== "securityLocks" && collection !== "mutationJournal",
    ),
  );
}

function testBoundary(): IdentityWriteBoundary {
  return {
    preparePreLoginRevocation: vi.fn(async () => null),
    beforeIdentityWrite: vi.fn(async () => {}),
  };
}

function oidcProfile(
  sub: string,
  email: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { sub, email, email_verified: true, iss: ISSUER, ...extra };
}

async function signIn(
  profile: Profile | Record<string, unknown>,
  account: Account = {
    provider: "oidc",
    type: "oidc",
    providerAccountId: (profile as Record<string, unknown>).sub as string,
  },
  boundary: IdentityWriteBoundary = testBoundary(),
) {
  const source = profile as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const idToken = await new SignJWT({
    iss: ISSUER,
    aud: "test-client",
    sub: source.sub as string | undefined,
    email: source.email as string | undefined,
    email_verified: source.email_verified as boolean | undefined,
    name: source.name as string | undefined,
    iat: now,
    exp: now + 300,
  })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID, typ: "JWT" })
    .sign(signingKey);
  const signedAccount = { ...account, id_token: idToken };
  const config = await createAuthConfig(boundary);
  const adapter = config.adapter!;
  // Match Auth.js's callback ordering: linked adapter user, otherwise a provisional UUID.
  const linked = await adapter.getUserByAccount!({
    provider: account.provider,
    providerAccountId: account.providerAccountId,
  });
  const accepted = await config.callbacks!.signIn!({
    user: linked ?? { id: randomUUID() },
    account: signedAccount,
    profile: profile as Profile,
  });
  if (!accepted) return { accepted, boundary };
  // Auth.js reads the linked user again after signIn, before generating the JWT.
  const persisted = await adapter.getUserByAccount!({
    provider: account.provider,
    providerAccountId: account.providerAccountId,
  });
  if (!persisted) throw new Error("Accepted sign-in did not persist a user");
  const token = await config.callbacks!.jwt!({
    user: persisted,
    token: { sub: persisted.id, email: persisted.email },
    account,
    profile: profile as Profile,
    trigger: "signIn",
  });
  return { accepted, token, persisted, boundary };
}

describe("OIDC identity admission", () => {
  beforeEach(() => {
    records.clear();
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("AUTH_OIDC_ISSUER", ISSUER);
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "test-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    // Session minting needs the canonical deployment URL.
    vi.stubEnv("BASE_URL", "http://localhost:3434");
    const now = new Date();
    records.set("authConfiguration", [{ _id: "oidc-issuer", issuer: ISSUER }]);
    records.set("users", [
      {
        _id: userId,
        email: oldEmail,
        active: true,
        sessionEpoch: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    records.set("accounts", [
      {
        _id: new ObjectId(),
        provider: "oidc",
        providerAccountId: subject,
        type: "oidc",
        userId,
      },
    ]);
    records.set("workspaces", [{ _id: workspaceId, name: "Original", createdBy: userId }]);
    records.set("memberships", [
      { _id: new ObjectId(), workspaceId, userId, role: "member", status: "active" },
    ]);
    records.set("sessions", []);
    records.set("verification_tokens", []);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify(discoveryBody()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === `${ISSUER}/jwks`) {
        return new Response(JSON.stringify(jwksBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("renders a generic account-and-invitation rejection on the login page", async () => {
    const html = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({ error: "AccessDenied" }) }),
    );
    expect(html).toContain(
      "Sign-in was denied. Ask a workspace admin to check your account and invitation.",
    );
    expect(html).not.toContain("You are not a member of this workspace");
  });

  it("accepts a changed email for the same subject without changing identity or membership", async () => {
    const memberships = JSON.stringify(records.get("memberships"));
    const accounts = JSON.stringify(records.get("accounts"));
    const result = await signIn(oidcProfile(subject, "new@example.test", { name: "New Name" }));
    expect(result.accepted).toBe(true);
    expect(result.persisted).toMatchObject({
      id: userId.toHexString(),
      email: "new@example.test",
      name: "New Name",
    });
    expect(result.token).toMatchObject({
      sub: userId.toHexString(),
      workspaceId: workspaceId.toHexString(),
      role: "member",
    });
    expect(records.get("users")).toHaveLength(1);
    expect(JSON.stringify(records.get("memberships"))).toBe(memberships);
    expect(JSON.stringify(records.get("accounts"))).toBe(accounts);
    expect(records.get("workspaces")).toHaveLength(1);
  });

  it.each([
    { name: "false", value: false },
    { name: "absent", value: undefined },
    { name: "string", value: "true" },
    { name: "number", value: 1 },
    { name: "null", value: null },
    { name: "array", value: [true] },
    { name: "object", value: { verified: true } },
  ])("denies a $name email_verified claim before any write", async ({ value }) => {
    const profile = oidcProfile(subject, "fresh@example.test", { email_verified: value });
    if (value === undefined) delete profile.email_verified;
    const before = businessState();
    const result = await signIn(profile);
    expect(result.accepted).toBe(false);
    expect(result.boundary.preparePreLoginRevocation).not.toHaveBeenCalled();
    expect(result.boundary.beforeIdentityWrite).not.toHaveBeenCalled();
    expect(businessState()).toBe(before);
  });

  it.each([
    { name: "wrong issuer", iss: "https://wrong-issuer.example.test" },
    { name: "missing issuer", iss: undefined },
  ])("denies a $name claim before any write", async ({ iss }) => {
    const profile = oidcProfile(subject, "fresh@example.test", { iss });
    if (iss === undefined) delete profile.iss;
    const before = businessState();
    expect((await signIn(profile)).accepted).toBe(false);
    expect(businessState()).toBe(before);
  });

  it("trusts an absent email_verified claim only when the issuer is opted in", async () => {
    const profile = oidcProfile(subject, "fresh@example.test");
    delete profile.email_verified;
    process.env.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL = "true";
    try {
      expect((await signIn(profile)).accepted).toBe(true);
    } finally {
      delete process.env.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL;
    }
  });

  it("still denies an explicit email_verified:false when the issuer is opted in", async () => {
    process.env.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL = "true";
    try {
      const profile = oidcProfile(subject, "fresh@example.test", { email_verified: false });
      const before = businessState();
      expect((await signIn(profile)).accepted).toBe(false);
      expect(businessState()).toBe(before);
    } finally {
      delete process.env.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL;
    }
  });

  it("rejects another user's normalized email without mutating either account", async () => {
    const otherUserId = new ObjectId();
    records.get("users")!.push({ _id: otherUserId, email: "taken@example.test", active: true });
    records.get("memberships")!.push({
      _id: new ObjectId(),
      userId: otherUserId,
      workspaceId,
      status: "active",
      role: "member",
    });
    const before = businessState();
    expect((await signIn(oidcProfile(subject, " TAKEN@EXAMPLE.TEST "))).accepted).toBe(false);
    expect(businessState()).toBe(before);
  });

  it("denies a new verified subject that targets an existing user's email", async () => {
    const before = businessState();
    expect((await signIn(oidcProfile("attacker-subject", oldEmail))).accepted).toBe(false);
    expect(businessState()).toBe(before);
  });

  it("does not let a disabled linked identity escape through a new email", async () => {
    records.get("users")![0].active = false;
    records.get("memberships")!.push({
      _id: new ObjectId(),
      userId: null,
      workspaceId,
      invitedEmail: "new@example.test",
      status: "pending",
      role: "member",
    });
    const before = businessState();
    expect((await signIn(oidcProfile(subject, "new@example.test"))).accepted).toBe(false);
    expect(businessState()).toBe(before);
  });

  it("still rejects an uninvited new subject", async () => {
    const memberships = JSON.stringify(records.get("memberships"));
    expect((await signIn(oidcProfile("new-subject", "stranger@example.test"))).accepted).toBe(
      false,
    );
    expect(JSON.stringify(records.get("memberships"))).toBe(memberships);
    expect(records.get("workspaces")).toHaveLength(1);
  });

  it("claims a pending invite for a new verified subject", async () => {
    records.get("memberships")!.push({
      _id: new ObjectId(),
      userId: null,
      workspaceId,
      invitedEmail: "invited@example.test",
      status: "pending",
      role: "member",
    });
    const result = await signIn(oidcProfile("invited-subject", "invited@example.test"));
    expect(result.accepted).toBe(true);
    expect(result.token).toMatchObject({
      workspaceId: workspaceId.toHexString(),
      role: "member",
    });
    const active = records
      .get("memberships")!
      .filter((row) => row.invitedEmail === "invited@example.test" && row.status === "active");
    expect(active).toHaveLength(1);
  });

  it("still bootstraps the first new account", async () => {
    for (const rows of records.values()) rows.length = 0;
    const result = await signIn(oidcProfile("first-subject", "first@example.test"));
    expect(result.accepted).toBe(true);
    expect(records.get("users")).toHaveLength(1);
    expect(records.get("workspaces")).toHaveLength(1);
    expect(result.token).toMatchObject({ sub: result.persisted?.id, role: "admin" });
  });

  it("fails closed when the subject was linked before issuer binding existed", async () => {
    const configs = records.get("authConfiguration")!;
    configs.length = 0;
    const before = businessState();
    expect((await signIn(oidcProfile(subject, oldEmail))).accepted).toBe(false);
    expect(businessState()).toBe(before);
  });

  it("does not use a new provider subject as a persisted user ID", async () => {
    const originalUser = { ...records.get("users")![0] };
    expect(
      (await signIn(oidcProfile(userId.toHexString(), "stranger@example.test"))).accepted,
    ).toBe(false);
    expect(records.get("users")![0]).toEqual(originalUser);
  });

  it.each([
    { provider: "other", type: "oidc", providerAccountId: subject },
    { provider: "oidc", type: "oidc", providerAccountId: "different-subject" },
  ] as Account[])(
    "rejects a provider/account mismatch before updating identity: %j",
    async (account) => {
      const before = businessState();
      expect(
        (await signIn({ ...oidcProfile(subject, oldEmail), sub: subject }, account)).accepted,
      ).toBe(false);
      expect(businessState()).toBe(before);
    },
  );
});

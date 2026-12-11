import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import { ObjectId, type Document } from "mongodb";
import type { Account, Profile } from "@auth/core/types";

const records = vi.hoisted(() => new Map<string, Document[]>());
const collectionMemo = vi.hoisted(() => new Map<string, Record<string, unknown>>());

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
    const cached = collectionMemo.get(name);
    if (cached) return cached;
    if (!records.has(name)) records.set(name, []);
    const rows = records.get(name)!;
    const instance = {
      findOne: vi.fn(async (filter: Document = {}) => {
        return rows.find((row) => matches(row, filter)) ?? null;
      }),
      find: vi.fn((filter: Document = {}) => {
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
          toArray: vi.fn(async () => result),
        };
      }),
      insertOne: vi.fn(async (row: Document) => {
        if (rows.some((candidate) => String(candidate._id) === String(row._id))) {
          throw Object.assign(new Error("duplicate key"), { code: 11000 });
        }
        rows.push(row);
        return { insertedId: row._id };
      }),
      updateOne: vi.fn(async (filter: Document, update: Update) => {
        const row = rows.find((candidate) => matches(candidate, filter));
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        for (const [key, value] of Object.entries(update.$set ?? {})) setPath(row, key, value);
        for (const [key, value] of Object.entries(update.$inc ?? {})) {
          setPath(row, key, ((getPath(row, key) as number) ?? 0) + (value as number));
        }
        return { matchedCount: 1, modifiedCount: 1 };
      }),
      deleteOne: vi.fn(async (filter: Document) => {
        const index = rows.findIndex((row) => matches(row, filter));
        if (index < 0) return { deletedCount: 0 };
        rows.splice(index, 1);
        return { deletedCount: 1 };
      }),
      deleteMany: vi.fn(async (filter: Document = {}) => {
        let deletedCount = 0;
        for (let index = rows.length - 1; index >= 0; index--) {
          if (matches(rows[index], filter)) {
            rows.splice(index, 1);
            deletedCount += 1;
          }
        }
        return { deletedCount };
      }),
      countDocuments: vi.fn(async (filter: Document = {}) => {
        return rows.filter((row) => matches(row, filter)).length;
      }),
      aggregate: vi.fn((pipeline: Document[]) => {
        const filter = pipeline[0].$match ?? {};
        return {
          toArray: vi.fn(async () =>
            rows
              .filter((row) => matches(row, filter))
              .slice(0, 1)
              .map((row) => ({
                ...row,
                workspace: (records.get("workspaces") ?? []).filter((workspace) =>
                  (row.workspaceId as ObjectId).equals(workspace._id as ObjectId),
                ),
              })),
          ),
        };
      }),
    };
    collectionMemo.set(name, instance);
    return instance;
  }
  return { getMongoClient: async () => ({ db: () => ({ collection }) }) };
});

import { createAuthConfig } from "@/lib/auth/config";
import type { IdentityWriteBoundary } from "@/lib/auth/mutationTypes";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { canonicalDiscoveryUrl, createDiscoveryFetch } from "@/lib/auth/oidcDiscovery";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import {
  getUsersCollection,
  getWorkspacesCollection,
  getMembershipsCollection,
} from "@/lib/db/collections";

type Mock = ReturnType<typeof vi.fn>;
const ISSUER = "https://idp.example.com";

/** The explicit request-local boundary an auth-mode sign-in requires. */
function testBoundary(): IdentityWriteBoundary {
  return {
    preparePreLoginRevocation: vi.fn(async () => null),
    beforeIdentityWrite: vi.fn(async () => {}),
  };
}

function spy(collection: unknown, method: string): Mock {
  return (collection as unknown as Record<string, Mock>)[method];
}

function resetSpies(collections: unknown[]): void {
  for (const collection of collections) {
    for (const method of ["findOne", "find", "insertOne", "updateOne", "deleteOne"]) {
      spy(collection, method).mockClear();
    }
  }
}

function profile(sub: string, email: string, name?: string): Profile {
  return { sub, email, name, email_verified: true, iss: ISSUER } as Profile;
}

const KEY_ID = "login-queries-key";
let signingKey: CryptoKey;
let jwksBody: { keys: unknown[] };

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  signingKey = privateKey;
  jwksBody = {
    keys: [{ ...(await exportJWK(publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" }],
  };
});

async function signedIdToken(p: Profile): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: "client-id",
    sub: p.sub ?? undefined,
    email: p.email ?? undefined,
    name: p.name ?? undefined,
    email_verified: p.email_verified,
    iat: now,
    exp: now + 300,
  })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID, typ: "JWT" })
    .sign(signingKey);
}

async function accountFor(p: Profile): Promise<Account> {
  return {
    provider: "oidc",
    type: "oidc",
    providerAccountId: p.sub!,
    id_token: await signedIdToken(p),
  };
}

function discoveryResponse(): Response {
  return new Response(
    JSON.stringify({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: `${ISSUER}/jwks`,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function seedAuthConfig(): Promise<void> {
  records.set("authConfiguration", [{ _id: "oidc-issuer", issuer: ISSUER }]);
}

describe("login query cost", () => {
  let users: Awaited<ReturnType<typeof getUsersCollection>>;
  let workspaces: Awaited<ReturnType<typeof getWorkspacesCollection>>;
  let memberships: Awaited<ReturnType<typeof getMembershipsCollection>>;

  beforeEach(async () => {
    process.env.AUTH_OIDC_ISSUER = ISSUER;
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";
    // Session minting/validation needs the canonical deployment URL.
    process.env.BASE_URL = "http://localhost:3434";
    delete process.env.DEMO_MODE;
    records.clear();
    collectionMemo.clear();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === canonicalDiscoveryUrl(ISSUER)) return discoveryResponse();
      if (url === `${ISSUER}/jwks`) {
        return new Response(JSON.stringify(jwksBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    users = await getUsersCollection();
    workspaces = await getWorkspacesCollection();
    memberships = await getMembershipsCollection();
    for (const collection of [users, workspaces, memberships]) {
      await collection.deleteMany({});
    }
    resetSpies([users, workspaces, memberships]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("repeat subject login performs no email lookup and keeps the workspace", async () => {
    await seedAuthConfig();
    const now = new Date();
    const user = {
      _id: new ObjectId(),
      email: "repeat@example.com",
      name: "Repeat User",
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    };
    const workspace = {
      _id: new ObjectId(),
      name: "Existing Workspace",
      createdBy: user._id,
      createdAt: now,
      updatedAt: now,
    };
    const membership = {
      _id: new ObjectId(),
      userId: user._id,
      workspaceId: workspace._id,
      role: "admin" as const,
      invitedEmail: null,
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    };
    await users.insertOne(user);
    await workspaces.insertOne(workspace);
    await memberships.insertOne(membership);
    records.set("accounts", [
      {
        _id: new ObjectId(),
        provider: "oidc",
        type: "oidc",
        providerAccountId: "oidc-repeat",
        userId: user._id,
      },
    ]);
    resetSpies([users, workspaces, memberships]);

    const p = profile("oidc-repeat", user.email, user.name);
    const account: Account = await accountFor(p);
    const config = await createAuthConfig(testBoundary());
    expect(
      await config.callbacks!.signIn!({ user: { id: user._id.toString() }, account, profile: p }),
    ).toBe(true);

    // Mint step: the jwt callback re-reads the user, the active membership and its workspace.
    const countCalls = (collection: unknown, method: string): number =>
      spy(collection, method).mock.calls.length;
    const membershipQueriesBefore = countCalls(memberships, "findOne");
    const aggregateQueriesBefore = countCalls(memberships, "aggregate");
    const workspaceQueriesBefore = countCalls(workspaces, "findOne");
    const userLookupsBefore = countCalls(users, "findOne");

    const token = await config.callbacks!.jwt!({
      token: { sub: user._id.toString() },
      user: { id: user._id.toString(), email: user.email, name: user.name },
      account,
      profile: p,
      trigger: "signIn",
    });

    // Workspace resolution at mint: one active-membership read plus its workspace read.
    const workspaceResolutionQueries =
      countCalls(memberships, "findOne") -
      membershipQueriesBefore +
      (countCalls(memberships, "aggregate") - aggregateQueriesBefore) +
      (countCalls(workspaces, "findOne") - workspaceQueriesBefore);
    expect(workspaceResolutionQueries).toBeLessThanOrEqual(3);

    // The mint step reads the user by internal id exactly once.
    expect(countCalls(users, "findOne") - userLookupsBefore).toBe(1);

    // The subject is already linked: the resolver never falls back to an email lookup.
    expect(
      spy(users, "findOne").mock.calls.filter(([filter]) => "email" in (filter as Document)),
    ).toHaveLength(0);
    expect(token?.workspaceId).toBe(workspace._id.toString());
    expect(token?.role).toBe("admin");
    expect(token?.deploymentId).toBe(getDeploymentId());
    expect(await users.countDocuments()).toBe(1);
    expect(await workspaces.countDocuments()).toBe(1);
  });

  it("rejects a disabled linked user without creating a workspace", async () => {
    await seedAuthConfig();
    const user = {
      _id: new ObjectId(),
      email: "blocked@example.com",
      name: "Blocked User",
      active: false,
      sessionEpoch: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await users.insertOne(user);
    records.set("accounts", [
      {
        _id: new ObjectId(),
        provider: "oidc",
        type: "oidc",
        providerAccountId: "oidc-blocked",
        userId: user._id,
      },
    ]);
    resetSpies([users, workspaces, memberships]);

    const p = profile("oidc-blocked", user.email, user.name);
    const config = await createAuthConfig(testBoundary());
    const accepted = await config.callbacks!.signIn!({
      user: { id: user._id.toString(), email: user.email, name: user.name },
      account: await accountFor(p),
      profile: p,
    });

    expect(accepted).toBe(false);
    expect(spy(users, "findOne")).toHaveBeenCalledWith({ _id: user._id });
    expect(spy(memberships, "insertOne")).not.toHaveBeenCalled();
    expect(await workspaces.countDocuments()).toBe(0);
  });

  it("rejects an uninvited new subject instead of provisioning a second workspace", async () => {
    await seedAuthConfig();
    const owner = {
      _id: new ObjectId(),
      email: "owner@example.com",
      name: "Owner",
      sessionEpoch: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const workspace = {
      _id: new ObjectId(),
      name: "My Workspace",
      createdBy: owner._id,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await users.insertOne(owner);
    await workspaces.insertOne(workspace);
    await memberships.insertOne({
      _id: new ObjectId(),
      userId: owner._id,
      workspaceId: workspace._id,
      role: "admin",
      invitedEmail: null,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    resetSpies([users, workspaces, memberships]);

    const p = profile("oidc-stranger", "stranger@example.com", "Stranger");
    const config = await createAuthConfig(testBoundary());
    const accepted = await config.callbacks!.signIn!({
      user: { id: new ObjectId().toString(), email: "stranger@example.com" },
      account: await accountFor(p),
      profile: p,
    });

    expect(accepted).toBe(false);
    expect(spy(users, "findOne")).toHaveBeenCalledWith({ email: "stranger@example.com" });
    expect(spy(users, "insertOne")).not.toHaveBeenCalled();
    expect(spy(workspaces, "insertOne")).not.toHaveBeenCalled();
    expect(spy(memberships, "insertOne")).not.toHaveBeenCalled();
    expect(await workspaces.countDocuments()).toBe(1);
  });

  it("claims the invited workspace instead of creating a default one", async () => {
    await seedAuthConfig();
    const invitedWorkspace = {
      _id: new ObjectId(),
      name: "Inviting Workspace",
      createdBy: new ObjectId(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await workspaces.insertOne(invitedWorkspace);
    await memberships.insertOne({
      _id: new ObjectId(),
      userId: null,
      workspaceId: invitedWorkspace._id,
      role: "member",
      invitedEmail: "invited@example.com",
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    resetSpies([users, workspaces, memberships]);

    const p = profile("oidc-invited", "invited@example.com", "Invited User");
    const account: Account = await accountFor(p);
    const config = await createAuthConfig(testBoundary());
    expect(
      await config.callbacks!.signIn!({
        user: { id: new ObjectId().toString(), email: p.email },
        account,
        profile: p,
      }),
    ).toBe(true);
    const persisted = await users.findOne({ email: "invited@example.com" });
    const token = await config.callbacks!.jwt!({
      token: { sub: persisted!._id.toString() },
      user: { id: persisted!._id.toString(), email: persisted!.email },
      account,
      profile: p,
      trigger: "signIn",
    });

    expect(spy(workspaces, "insertOne")).not.toHaveBeenCalled();
    expect(token?.workspaceId).toBe(invitedWorkspace._id.toString());
    expect(token?.role).toBe("member");
    expect(await workspaces.countDocuments()).toBe(1);
    expect(await memberships.countDocuments({ status: "active", userId: persisted!._id })).toBe(1);
  });

  it("a re-invited linked user claims the pending invite instead of bootstrapping", async () => {
    await seedAuthConfig();
    const now = new Date();
    const user = {
      _id: new ObjectId(),
      email: "reinvited@example.com",
      name: "Reinvited User",
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    };
    const workspace = {
      _id: new ObjectId(),
      name: "Inviting Workspace",
      createdBy: new ObjectId(),
      createdAt: now,
      updatedAt: now,
    };
    const inviteId = new ObjectId();
    await users.insertOne(user);
    await workspaces.insertOne(workspace);
    records.set("accounts", [
      {
        _id: new ObjectId(),
        provider: "oidc",
        type: "oidc",
        providerAccountId: "oidc-reinvited",
        userId: user._id,
      },
    ]);
    await memberships.insertOne({
      _id: inviteId,
      userId: null,
      workspaceId: workspace._id,
      role: "admin",
      invitedEmail: user.email,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
    resetSpies([users, workspaces, memberships]);

    const p = profile("oidc-reinvited", user.email, user.name);
    const account: Account = await accountFor(p);
    const config = await createAuthConfig(testBoundary());
    expect(
      await config.callbacks!.signIn!({
        user: { id: user._id.toString(), email: user.email },
        account,
        profile: p,
      }),
    ).toBe(true);

    const claimed = await memberships.findOne({ _id: inviteId });
    expect(claimed?.status).toBe("active");
    expect(claimed?.userId?.toString()).toBe(user._id.toString());
    // The pending invite's current role wins; no second workspace or user is created.
    expect(claimed?.role).toBe("admin");
    expect(await users.countDocuments()).toBe(1);
    expect(await workspaces.countDocuments()).toBe(1);
    expect(await memberships.countDocuments()).toBe(1);
    expect(spy(users, "insertOne")).not.toHaveBeenCalled();
    expect(spy(workspaces, "insertOne")).not.toHaveBeenCalled();
    expect(spy(memberships, "insertOne")).not.toHaveBeenCalled();
  });
});

describe("createDiscoveryFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches a discovery document only once for repeated calls", async () => {
    const issuer = "https://idp-discovery.example.com";
    const body = {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
      jwks_uri: `${issuer}/jwks`,
    };
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const fetchDiscovery = createDiscoveryFetch(issuer);
    const url = canonicalDiscoveryUrl(issuer);
    const first = await fetchDiscovery(url);
    const second = await fetchDiscovery(url);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await first.json()).toEqual(body);
    expect(await second.json()).toEqual(body);
  });

  it("always re-fetches non-discovery endpoints such as the token endpoint", async () => {
    const issuer = "https://idp-discovery.example.com";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const fetchDiscovery = createDiscoveryFetch(issuer);
    const url = `${issuer}/oauth2/token`;
    await fetchDiscovery(url);
    await fetchDiscovery(url);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

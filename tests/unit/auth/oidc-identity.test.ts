import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId, type Document } from "mongodb";
import type { Account, Profile } from "next-auth";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/auth", () => ({ isAuthEnabled: () => true, auth: async () => null }));
vi.mock("next/server", async () => ({
  ...(await vi.importActual<typeof import("next/server")>("next/server")),
  connection: async () => {},
}));

const records = vi.hoisted(() => new Map<string, Document[]>());
vi.mock("@/lib/db/client", async () => {
  const { ObjectId } = await vi.importActual<typeof import("mongodb")>("mongodb");
  function matches(row: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, value]) =>
      value instanceof ObjectId ? value.equals(row[key]) : row[key] === value,
    );
  }
  function collection(name: string) {
    if (!records.has(name)) records.set(name, []);
    const rows = records.get(name)!;
    return {
      async findOne(filter: Document) {
        return rows.find((row) => matches(row, filter)) ?? null;
      },
      async insertOne(row: Document) {
        rows.push(row);
        return { insertedId: row._id };
      },
      async updateOne(filter: Document, update: { $set: Document }) {
        const row = rows.find((row) => matches(row, filter));
        if (row) Object.assign(row, update.$set);
        return { matchedCount: row ? 1 : 0 };
      },
      aggregate(pipeline: Document[]) {
        const filter = pipeline[0].$match;
        return {
          toArray: async () =>
            rows
              .filter((row) => matches(row, filter))
              .slice(0, 1)
              .map((row) => ({
                ...row,
                workspace: (records.get("workspaces") ?? []).filter((workspace) =>
                  row.workspaceId.equals(workspace._id),
                ),
              })),
        };
      },
    };
  }
  return { getMongoClient: async () => ({ db: () => ({ collection }) }) };
});

import { createAuthConfig } from "@/lib/auth/config";
import LoginPage from "@/app/login/page";

const userId = new ObjectId();
const workspaceId = new ObjectId();
const subject = "stable-oidc-subject";
const oldEmail = "old@example.test";

async function signIn(
  profile: Profile,
  account: Account = {
    provider: "oidc",
    type: "oidc",
    providerAccountId: profile.sub!,
  },
) {
  const config = await createAuthConfig();
  const adapter = config.adapter!;
  // Match Auth.js's callback ordering: linked adapter user, otherwise a provisional UUID.
  const linked = await adapter.getUserByAccount!({
    provider: account.provider,
    providerAccountId: account.providerAccountId,
  });
  const accepted = await config.callbacks!.signIn!({
    user: linked ?? { id: randomUUID(), email: profile.email },
    account,
    profile,
  });
  if (!accepted) return { accepted };
  // Auth.js reads the linked user again after signIn, before generating the JWT.
  const persisted =
    (await adapter.getUserByAccount!({
      provider: account.provider,
      providerAccountId: account.providerAccountId,
    })) ?? (await adapter.getUserByEmail!(profile.email!));
  if (!persisted) throw new Error("Accepted sign-in did not persist a user");
  const token = await config.callbacks!.jwt!({
    user: persisted,
    token: { sub: persisted.id, email: persisted.email },
    account,
    profile,
    trigger: "signIn",
  });
  return { accepted, token, persisted };
}

describe("OIDC linked account identity", () => {
  beforeEach(() => {
    records.clear();
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://idp.example.test");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "test-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    const now = new Date();
    records.set("users", [
      { _id: userId, email: oldEmail, active: true, createdAt: now, updatedAt: now },
    ]);
    records.set("accounts", [
      { _id: new ObjectId(), provider: "oidc", providerAccountId: subject, userId },
    ]);
    records.set("workspaces", [{ _id: workspaceId, name: "Original", createdBy: userId }]);
    records.set("memberships", [
      { _id: new ObjectId(), workspaceId, userId, role: "member", status: "active" },
    ]);
    records.set("sessions", []);
    records.set("verification_tokens", []);
  });

  afterEach(() => vi.unstubAllEnvs());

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
    const result = await signIn({ sub: subject, email: "new@example.test", name: "New Name" });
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
    const before = JSON.stringify([...records]);
    expect((await signIn({ sub: subject, email: " TAKEN@EXAMPLE.TEST " })).accepted).toBe(false);
    expect(JSON.stringify([...records])).toBe(before);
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
    const before = JSON.stringify([...records]);
    expect((await signIn({ sub: subject, email: "new@example.test" })).accepted).toBe(false);
    expect(JSON.stringify([...records])).toBe(before);
  });

  it("still rejects an uninvited new subject", async () => {
    const memberships = JSON.stringify(records.get("memberships"));
    expect((await signIn({ sub: "new-subject", email: "stranger@example.test" })).accepted).toBe(
      false,
    );
    expect(JSON.stringify(records.get("memberships"))).toBe(memberships);
    expect(records.get("workspaces")).toHaveLength(1);
  });

  it("still bootstraps the first new account", async () => {
    for (const rows of records.values()) rows.length = 0;
    const result = await signIn({ sub: "first-subject", email: "first@example.test" });
    expect(result.accepted).toBe(true);
    expect(records.get("users")).toHaveLength(1);
    expect(records.get("workspaces")).toHaveLength(1);
    expect(result.token).toMatchObject({ sub: result.persisted?.id, role: "admin" });
  });

  it("does not use a new provider subject as a persisted user ID", async () => {
    const originalUser = { ...records.get("users")![0] };
    expect(
      (await signIn({ sub: userId.toHexString(), email: "stranger@example.test" })).accepted,
    ).toBe(false);
    expect(records.get("users")![0]).toEqual(originalUser);
  });

  it.each([
    { provider: "other", type: "oidc", providerAccountId: subject },
    { provider: "oidc", type: "oidc", providerAccountId: "different-subject" },
  ] as Account[])(
    "rejects a provider/account mismatch before updating identity: %j",
    async (account) => {
      const before = JSON.stringify([...records]);
      expect((await signIn({ sub: subject, email: oldEmail }, account)).accepted).toBe(false);
      expect(JSON.stringify([...records])).toBe(before);
    },
  );
});

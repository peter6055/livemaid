import { randomUUID } from "node:crypto";
import { encode } from "@auth/core/jwt";
import { MongoClient, ObjectId } from "mongodb";
import type { APIRequestContext, Page } from "@playwright/test";

// playwright-core no longer exports a `Playwright` interface; this is the worker fixture.
type Playwright = typeof import("playwright-core");

const SESSION_COOKIE = "next-auth.session-token";
const E2E_DB_SUFFIX = "_e2e_auth";

export interface SeededWorkspace {
  userId: string;
  workspaceId: string;
  email: string;
  role: "admin" | "member";
}

export interface SeedWorkspaceOptions {
  role?: "admin" | "member";
  email?: string;
  name?: string;
  /** When false the user document gets active: false (sign-in must be revoked). */
  active?: boolean;
  /**
   * Add this user's membership to an existing workspace instead of creating a new
   * workspace. Used to seed a second user (e.g. a member) in the same workspace.
   */
  workspaceId?: string;
}

export function authBaseUrl(): string {
  const url = process.env.PLAYWRIGHT_AUTH_BASE_URL;
  if (!url) {
    throw new Error(
      "PLAYWRIGHT_AUTH_BASE_URL must be set (it comes from the auth-mode global setup)",
    );
  }
  return url;
}

export function authSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET must be set (it comes from the auth-mode global setup)");
  }
  return secret;
}

export async function seedWorkspace(options: SeedWorkspaceOptions = {}): Promise<SeededWorkspace> {
  const role = options.role ?? "admin";
  const email = (options.email ?? `e2e-${role}-${randomUUID()}@example.test`).toLowerCase().trim();
  const name = options.name ?? `E2E ${role}`;
  const active = options.active ?? true;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI must be set (it comes from the auth-mode global setup)");
  }

  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(E2E_DB_SUFFIX)) {
      throw new Error(
        `Refusing to seed database "${db.databaseName}": the name must end with ${E2E_DB_SUFFIX}`,
      );
    }

    const now = new Date();
    const userId = new ObjectId();
    const workspaceId = options.workspaceId ? new ObjectId(options.workspaceId) : new ObjectId();

    if (!options.workspaceId) {
      await db.collection("workspaces").insertOne({
        _id: workspaceId,
        name: `E2E Workspace ${workspaceId.toHexString().slice(-6)}`,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      });
    }

    await db
      .collection("users")
      .insertOne({ _id: userId, email, name, active, createdAt: now, updatedAt: now });

    await db.collection("memberships").insertOne({
      _id: new ObjectId(),
      userId,
      workspaceId,
      role,
      invitedEmail: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    return {
      userId: userId.toHexString(),
      workspaceId: workspaceId.toHexString(),
      email,
      role,
    };
  } finally {
    await client.close();
  }
}

export async function signSessionToken(seeded: SeededWorkspace): Promise<string> {
  return encode({
    secret: authSecret(),
    salt: SESSION_COOKIE,
    token: {
      sub: seeded.userId,
      email: seeded.email,
      name: seeded.email,
      workspaceId: seeded.workspaceId,
      role: seeded.role,
    },
    maxAge: 60 * 60,
  });
}

export async function signInAs(page: Page, seeded: SeededWorkspace): Promise<void> {
  const value = await signSessionToken(seeded);
  await page.context().addCookies([
    {
      name: SESSION_COOKIE,
      value,
      url: `${authBaseUrl()}/`,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
}

export async function signedApi(
  playwright: Playwright,
  seeded: SeededWorkspace,
): Promise<APIRequestContext> {
  const value = await signSessionToken(seeded);
  return playwright.request.newContext({
    baseURL: authBaseUrl(),
    storageState: {
      cookies: [
        {
          name: SESSION_COOKIE,
          value,
          domain: new URL(authBaseUrl()).hostname,
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  });
}

export async function createDiagram(
  api: APIRequestContext,
  name: string,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, unknown> & { id: string }> {
  const res = await api.post("/api/diagrams", {
    data: { name, type: "flowchart", code: "flowchart TD\n  A --> B", ...overrides },
  });
  if (!res.ok()) {
    throw new Error(`POST /api/diagrams failed (${res.status()}): ${await res.text()}`);
  }
  return (await res.json()) as Record<string, unknown> & { id: string };
}

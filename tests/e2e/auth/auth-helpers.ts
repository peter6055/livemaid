import { randomUUID } from "node:crypto";
import { encodeSessionToken } from "../../../src/lib/auth/sessionToken";
import { MongoClient, ObjectId } from "mongodb";
import type { APIRequestContext, Page } from "@playwright/test";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { workspaceOwnerHeader } from "../../setup/owner-request";

// Must match SESSION_TTL_SECONDS in src/lib/auth/sessionState.ts.
const SESSION_TTL_SECONDS = 86_400;

// playwright-core no longer exports a `Playwright` interface; this is the worker fixture.
type Playwright = typeof import("playwright-core");

const E2E_DB_SUFFIX = "_e2e_auth";

export interface SeededWorkspace {
  userId: string;
  workspaceId: string;
  email: string;
  role: "admin" | "member";
  sessionEpoch: number;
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

    // Each test case starts in a fresh rate-limit window: direct-mode requests share the
    // `unknown` bucket, so accumulated counters from earlier cases would otherwise 429 unrelated
    // assertions. This is test isolation, not budget tuning or an enforcement bypass.
    await db.collection("rateLimitBuckets").deleteMany({});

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

    await db.collection("users").insertOne({
      _id: userId,
      email,
      name,
      active,
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    });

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
      sessionEpoch: 0,
    };
  } finally {
    await client.close();
  }
}

export async function signSessionToken(
  seeded: SeededWorkspace,
  baseUrl: string = authBaseUrl(),
): Promise<string> {
  const sessionStartedAt = Math.floor(Date.now() / 1000);
  return encodeSessionToken({
    secret: authSecret(),
    salt: getCookiePolicy(baseUrl).sessionName,
    token: {
      sub: seeded.userId,
      email: seeded.email,
      name: seeded.email,
      workspaceId: seeded.workspaceId,
      role: seeded.role,
      sessionEpoch: seeded.sessionEpoch,
      sessionStartedAt,
      sessionExpiresAt: sessionStartedAt + SESSION_TTL_SECONDS,
      sessionRenewedAt: sessionStartedAt,
      // The claim must name the deployment that will validate the token.
      deploymentId: getDeploymentId(baseUrl),
    },
    maxAge: SESSION_TTL_SECONDS,
  });
}

export async function signInAs(page: Page, seeded: SeededWorkspace): Promise<void> {
  const baseUrl = authBaseUrl();
  const policy = getCookiePolicy(baseUrl);
  const value = await signSessionToken(seeded, baseUrl);
  await page.context().addCookies([
    {
      name: policy.sessionName,
      value,
      url: `${baseUrl}/`,
      httpOnly: true,
      secure: policy.secure,
      sameSite: "Lax",
    },
  ]);
}

export async function signedApi(
  playwright: Playwright,
  seeded: SeededWorkspace,
): Promise<APIRequestContext> {
  const baseUrl = authBaseUrl();
  const policy = getCookiePolicy(baseUrl);
  const value = await signSessionToken(seeded, baseUrl);
  return playwright.request.newContext({
    baseURL: authBaseUrl(),
    // APIRequestContext does not add an Origin; custom mutations require the exact app origin.
    // The captured owner precondition is also required on every diagram/folder mutation.
    extraHTTPHeaders: {
      Origin: new URL(authBaseUrl()).origin,
      ...workspaceOwnerHeader(seeded.userId, seeded.workspaceId, getDeploymentId(authBaseUrl())),
    },
    storageState: {
      cookies: [
        {
          name: policy.sessionName,
          value,
          domain: new URL(baseUrl).hostname,
          path: policy.path,
          expires: -1,
          httpOnly: true,
          secure: policy.secure,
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

/**
 * Test isolation for long matrix cases: direct-mode clients share one rate-limit bucket, so a
 * single case that deliberately makes more than one category's per-actor allowance must start a
 * fresh window. This never changes production budgets or bypasses a limit assertion.
 */
export async function resetRateLimitBuckets(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI must be set for the security harness");
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(E2E_DB_SUFFIX)) {
      throw new Error(`Refusing to reset rate limits outside ${E2E_DB_SUFFIX}`);
    }
    await db.collection("rateLimitBuckets").deleteMany({});
  } finally {
    await client.close();
  }
}

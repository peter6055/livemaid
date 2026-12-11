// Invite-acceptance and session-boundary cases that need the real IdP login
// harness (authorized security run #227): AD-16, AD-17, AD-18, AD-23, AD-26,
// ID-26. Same safety contract as oidc-protocol.spec.ts (which owns ID-20):
// disposable DB, disposable IdP, real Next app, no seeded session tokens for the
// identity under test (seeded admin tokens are used only to drive the real invite APIs).
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { createHash, randomUUID } from "node:crypto";
import { BSON, ObjectId } from "mongodb";
import {
  readDiagramFixture,
  seedWorkspace,
  signSessionToken,
  signedApi,
  withTestDb,
  writeDiagramFixture,
} from "./security-fixtures";

const APP = process.env.PLAYWRIGHT_OIDC_BASE_URL as string;
const IDP = process.env.FAKE_OIDC_URL as string;
const APP_ORIGIN = new URL(APP).origin;
const LOGIN_BUTTON = /sign in with sso/i;
const SESSION_BASE = process.env.PLAYWRIGHT_AUTH_BASE_URL ?? process.env.BASE_URL;
const SESSION_COOKIE = getCookiePolicy(SESSION_BASE).sessionName;

type SessionUser = {
  id?: string;
  email?: string | null;
  name?: string | null;
  workspaceId?: string;
  role?: "admin" | "member";
};

type SessionLike = { user?: SessionUser; expires?: string };

type IdpRequest = {
  kind: "authorize" | "token" | "jwks";
  at: number;
  params: Record<string, string>;
  redirect?: string;
  profileEmail?: string;
  profileSub?: string;
};

type Profile = { sub: string; email: string; email_verified: boolean; name: string };

/** Preference documents are keyed by the owner id string (see src/lib/preferences/store.ts). */
type PreferencesDocument = { _id: string; theme?: string; updatedAt?: Date };

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
}

function profile(email: string, sub: string, extra: Record<string, unknown> = {}): Profile {
  return { sub, email, email_verified: true, name: `OIDC ${sub}`, ...extra };
}

async function setControl(patch: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${IDP}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`fake IdP control failed (${res.status}): ${await res.text()}`);
}

async function idpRequests(): Promise<IdpRequest[]> {
  const res = await fetch(`${IDP}/__requests`);
  return ((await res.json()) as { requests: IdpRequest[] }).requests;
}

/** Deliver a genuinely signed back-channel notification through the disposable IdP. */
async function sendBackchannel(
  sub: string,
  options: { jti?: string; fault?: string } = {},
): Promise<{ status: number; body: string }> {
  const res = await fetch(`${IDP}/__backchannel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appUrl: APP, sub, ...options }),
  });
  if (!res.ok) throw new Error(`fake IdP backchannel failed: ${await res.text()}`);
  return (await res.json()) as { status: number; body: string };
}

async function userEpoch(userId: string): Promise<number | undefined> {
  const user = await withTestDb((db) =>
    db.collection("users").findOne({ _id: new ObjectId(userId) }),
  );
  return user?.sessionEpoch as number | undefined;
}

async function sessionOf(context: BrowserContext): Promise<SessionLike | null> {
  const res = await context.request.get(`${APP}/api/auth/session`);
  expect(res.status()).toBe(200);
  return (await res.json()) as SessionLike | null;
}

/** Seed the CSRF cookie, retrying a transient dev-server connection reset. */
async function seedCsrf(context: BrowserContext): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await context.request.get(`${APP}/api/auth/csrf`);
      if (res.ok()) return;
      lastError = new Error(`csrf seed returned ${res.status()}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw lastError;
}

async function openLogin(page: Page): Promise<void> {
  // Keep invitation/callback coverage on the real same-tab fallback, not the popup flow.
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await seedCsrf(page.context());
  await page.goto(`${APP}/login?e2e=${randomUUID()}`);
  await expect(page.getByRole("button", { name: LOGIN_BUTTON })).toBeVisible();
}

async function completeLogin(page: Page): Promise<string> {
  const start = page.url();
  await page.getByRole("button", { name: LOGIN_BUTTON }).click();
  await page.waitForURL(
    (url) =>
      url.origin === APP_ORIGIN && !url.pathname.startsWith("/api/auth") && url.href !== start,
    { timeout: 150_000 },
  );
  return page.url();
}

async function loginInNewContext(context: BrowserContext): Promise<string> {
  const page = await context.newPage();
  await openLogin(page);
  return completeLogin(page);
}

/** Hold the IdP redirect (holdAuthorize) and return the callback URL it recorded. */
async function captureAuthorize(
  context: BrowserContext,
  page: Page,
  profileEmail?: string,
): Promise<string> {
  const before = (await idpRequests()).length;
  await openLogin(page);
  await page.getByRole("button", { name: LOGIN_BUTTON }).click();
  const matching = async () =>
    (await idpRequests())
      .slice(before)
      .filter(
        (request) =>
          request.kind === "authorize" && (!profileEmail || request.profileEmail === profileEmail),
      );
  await expect.poll(async () => (await matching()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  const entry = (await matching()).at(-1);
  if (!entry?.redirect) throw new Error("fake IdP did not record a callback URL");
  return entry.redirect;
}

/** Start the protocol sign-in while an existing session cookie is present. */
async function beginProtocolSignIn(context: BrowserContext, callbackUrl = "/"): Promise<string> {
  const csrfRes = await context.request.get(`${APP}/api/auth/csrf`);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await context.request.post(`${APP}/api/auth/signin/oidc`, {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-auth-return-redirect": "1",
      origin: APP_ORIGIN,
    },
    data: new URLSearchParams({ csrfToken, callbackUrl }).toString(),
  });
  const body = (await res.json()) as { url?: string };
  if (!body.url)
    throw new Error(`sign-in did not return an authorize URL: ${JSON.stringify(body)}`);
  return body.url;
}

async function userByEmail(email: string) {
  return withTestDb(async (db) => db.collection("users").findOne({ email }));
}

async function membershipsForEmail(email: string) {
  return withTestDb(async (db) =>
    db.collection("memberships").find({ invitedEmail: email }).toArray(),
  );
}

/** Deterministic BSON text so a snapshot comparison covers Dates and ObjectIds exactly. */
function stable(value: unknown): string {
  return BSON.EJSON.stringify(value ?? null, { relaxed: false });
}

/** Plant a genuine signed session token exactly as a browser would send it. */
async function plantSession(context: BrowserContext, token: string): Promise<void> {
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      url: `${APP}/`,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
}

function seedContentFixture(workspaceId: string): string {
  const id = `collateral-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  writeDiagramFixture({
    id,
    name: "Collateral",
    code: "flowchart TD\n  A --> B",
    type: "flowchart",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    folderId: null,
    workspaceId,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  });
  return id;
}

/** A user's business state: identity, grants, preferences, files and audit artifacts. */
async function collateralSnapshot(userId: string, contentId: string) {
  const user = await withTestDb(async (db) =>
    db.collection("users").findOne({ _id: new ObjectId(userId) }),
  );
  const memberships = await withTestDb(async (db) =>
    db
      .collection("memberships")
      .find({ userId: new ObjectId(userId) })
      .sort({ _id: 1 })
      .toArray(),
  );
  const preferences = await withTestDb(async (db) =>
    db.collection<PreferencesDocument>("userPreferences").find({ _id: userId }).toArray(),
  );
  const auditCount = await withTestDb(async (db) => db.collection("auditLogs").countDocuments());
  const journalCount = await withTestDb(async (db) =>
    db.collection("mutationJournal").countDocuments(),
  );
  const content = readDiagramFixture(contentId);
  return {
    epoch: user?.sessionEpoch,
    user: stable(user),
    email: user?.email,
    active: user?.active,
    memberships: stable(memberships),
    preferences: stable(preferences),
    content: createHash("sha256").update(stable(content)).digest("hex"),
    auditCount,
    journalCount,
  };
}

async function ensureIssuerSingleton(): Promise<void> {
  await withTestDb(async (db) => {
    const existing = await db
      .collection<{ _id: string; issuer: string }>("authConfiguration")
      .findOne({ _id: "oidc-issuer" });
    if (existing) {
      if (existing.issuer !== IDP) {
        throw new Error(`stored issuer ${existing.issuer} does not match the fake IdP ${IDP}`);
      }
      return;
    }
    await db
      .collection<{ _id: string; issuer: string }>("authConfiguration")
      .insertOne({ _id: "oidc-issuer", issuer: IDP });
  });
}

/** Link an existing user to a subject without going through a login (fixture, not a grant). */
async function linkSubject(userId: string, sub: string): Promise<void> {
  await withTestDb(async (db) =>
    db.collection("accounts").insertOne({
      _id: new ObjectId(),
      provider: "oidc",
      type: "oidc",
      providerAccountId: sub,
      userId: new ObjectId(userId),
    }),
  );
}

/**
 * Real fault seam: the users validator rejects only this user's epoch change while reads and
 * collateral writes still work. Returns an asserting restore.
 */
async function installUserEpochGuard(userId: string, epoch: number): Promise<() => Promise<void>> {
  const target = new ObjectId(userId);
  const saved = await withTestDb(async (db) => {
    const info = await db
      .command({ listCollections: 1, filter: { name: "users" } })
      .then((result) => result.cursor.firstBatch[0]);
    const options = info?.options ?? {};
    const validator = options.validator ?? {};
    await db.command({
      collMod: "users",
      validator: {
        $and: [validator, { $or: [{ _id: { $ne: target } }, { sessionEpoch: epoch }] }],
      },
      validationLevel: "strict",
      validationAction: "error",
    });
    return {
      validator: options.validator,
      level: options.validationLevel,
      action: options.validationAction,
    };
  });
  return async () => {
    await withTestDb(async (db) => {
      await db.command({
        collMod: "users",
        validator: saved.validator ?? {},
        validationLevel: (saved.level as "strict" | "moderate" | "off") ?? "strict",
        validationAction: (saved.action as "error" | "warn") ?? "error",
      });
    });
  };
}

/** The app callback URL the fake IdP recorded for the latest authorize of `sub`. */
async function lastAuthorizeCallback(sub: string): Promise<string> {
  const matches = (await idpRequests()).filter(
    (request) => request.kind === "authorize" && request.profileSub === sub && request.redirect,
  );
  const entry = matches.at(-1);
  if (!entry?.redirect) throw new Error(`fake IdP recorded no callback for ${sub}`);
  return entry.redirect;
}

async function inviteViaApi(
  adminApi: APIRequestContext,
  workspaceId: string,
  email: string,
  role: "admin" | "member" = "member",
): Promise<string> {
  const res = await adminApi.post(`/api/workspace/${workspaceId}/members`, {
    data: { email, role },
  });
  if (res.status() !== 201) {
    throw new Error(`invite failed (${res.status()}): ${await res.text()}`);
  }
  const body = (await res.json()) as { _id: string };
  return body._id;
}

async function cancelViaApi(
  adminApi: APIRequestContext,
  workspaceId: string,
  membershipId: string,
): Promise<number> {
  const res = await adminApi.delete(`/api/workspace/${workspaceId}/members/${membershipId}`);
  return res.status();
}

function isDeniedUrl(url: string): boolean {
  const parsed = new URL(url);
  return parsed.pathname === "/login" && parsed.searchParams.has("error");
}

// ---------------------------------------------------------------------------
// AD-16 — cancel the pending invite while the sign-in is accepting it.
// The final stored membership decides access; a canceled invite grants nothing.
// ---------------------------------------------------------------------------
test("AD-16 cancellation wins or revokes the acceptance; no manufactured membership", async ({
  browser,
  playwright,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("ad16-admin") });
  const adminApi = await signedApi(playwright, admin);
  const outcomes: string[] = [];

  for (let i = 0; i < 5; i++) {
    const email = uniqueEmail(`ad16-user-${i}`);
    const sub = `sub-ad16-${i}-${randomUUID().slice(0, 6)}`;
    const membershipId = await inviteViaApi(adminApi, admin.workspaceId, email, "member");
    await setControl({ reset: true, holdAuthorize: true, nextProfile: profile(email, sub) });

    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const callbackUrl = await captureAuthorize(context, page);

    // Both operations start together: the callback acceptance and the cancel.
    const [cancelStatus] = await Promise.all([
      cancelViaApi(adminApi, admin.workspaceId, membershipId),
      page.goto(callbackUrl).catch(() => null),
    ]);

    const session = await sessionOf(context);
    const row = await withTestDb(async (db) =>
      db.collection("memberships").findOne({ _id: new ObjectId(membershipId) }),
    );
    const activeForEmail = await withTestDb(async (db) =>
      db.collection("memberships").countDocuments({
        invitedEmail: email,
        workspaceId: new ObjectId(admin.workspaceId),
        status: "active",
      }),
    );
    const api = await context.request.get(`${APP}/api/diagrams`);
    const apiBody = (await api.json().catch(() => ({}))) as {
      items?: unknown[];
      total?: number;
    };
    const itemCount = Array.isArray(apiBody.items) ? apiBody.items.length : -1;
    const category = !session?.user?.id
      ? "denied-no-session"
      : api.status() === 401
        ? "session-revoked"
        : itemCount === 0
          ? "session-no-workspace-data"
          : "session-with-data";
    outcomes.push(category);
    console.log(
      "[AD-16]",
      JSON.stringify({
        iteration: i,
        cancelStatus,
        category,
        finalUrl: page.url(),
        sessionUserId: session?.user?.id,
        sessionWorkspaceId: session?.user?.workspaceId,
        apiStatus: api.status(),
        itemCount,
        inviteRowExists: Boolean(row),
        activeForEmail,
      }),
    );

    expect.soft(cancelStatus).toBe(204);
    // Cancellation is a permanent tombstone, not a deleted row; the invite grants nothing.
    expect.soft(row?.status).toBe("removed");
    expect.soft(row?.removedAt).toBeInstanceOf(Date);
    expect.soft(activeForEmail).toBe(0);
    // Final stored membership decides access: with a workspace claim the proxy
    // must revoke (401); without one the API must expose no workspace data.
    if (session?.user?.workspaceId) {
      expect.soft(api.status()).toBe(401);
    } else if (session?.user?.id) {
      expect.soft(api.status()).toBe(200);
      expect.soft(itemCount).toBe(0);
    }
    expect.soft(category).not.toBe("session-with-data");
    await context.close();
  }

  // Deterministic "accept then cancel": the session must lose access once the
  // membership is gone (final stored membership decides).
  const email = uniqueEmail("ad16-late");
  const sub = `sub-ad16-late-${randomUUID().slice(0, 6)}`;
  const membershipId = await inviteViaApi(adminApi, admin.workspaceId, email, "member");
  await setControl({ reset: true, nextProfile: profile(email, sub) });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const loginUrl = await loginInNewContextWithPage(page);
  const beforeCancel = await context.request.get(`${APP}/api/diagrams`);
  const cancelStatus = await cancelViaApi(adminApi, admin.workspaceId, membershipId);
  const afterCancel = await context.request.get(`${APP}/api/diagrams`);
  console.log(
    "[AD-16 late-cancel]",
    JSON.stringify({
      loginUrl,
      cancelStatus,
      beforeCancel: beforeCancel.status(),
      afterCancel: afterCancel.status(),
    }),
  );
  expect.soft(cancelStatus).toBe(204);
  expect.soft(beforeCancel.status()).toBe(200);
  expect.soft(afterCancel.status()).toBe(401);
  await context.close();

  console.log("[AD-16] distribution", JSON.stringify(outcomes));
  expect.soft(outcomes).toHaveLength(5);
  await adminApi.dispose();
});

async function loginInNewContextWithPage(page: Page): Promise<string> {
  await openLogin(page);
  return completeLogin(page);
}

// ---------------------------------------------------------------------------
// AD-17 — two concurrent callbacks for the same pending invite
// ---------------------------------------------------------------------------
test("AD-17 concurrent callbacks on one invite create one identity, one membership", async ({
  browser,
  playwright,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("ad17-admin") });
  const adminApi = await signedApi(playwright, admin);
  const email = uniqueEmail("ad17-user");
  const sub = `sub-ad17-${randomUUID().slice(0, 8)}`;
  const membershipId = await inviteViaApi(adminApi, admin.workspaceId, email, "member");

  const p = profile(email, sub);
  await setControl({ reset: true, profileQueue: [p, p] });
  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await Promise.all([openLogin(pageA), openLogin(pageB)]);
  const [urlA, urlB] = await Promise.all([completeLogin(pageA), completeLogin(pageB)]);

  const user = await userByEmail(email);
  const active = await withTestDb(async (db) =>
    db
      .collection("memberships")
      .find({
        userId: user?._id,
        workspaceId: new ObjectId(admin.workspaceId),
        status: "active",
      })
      .toArray(),
  );
  const inviteRow = await withTestDb(async (db) =>
    db.collection("memberships").findOne({ _id: new ObjectId(membershipId) }),
  );
  const accounts = await withTestDb(async (db) =>
    db.collection("accounts").find({ providerAccountId: sub }).toArray(),
  );
  const sessionA = await sessionOf(contextA);
  const sessionB = await sessionOf(contextB);
  const usersForEmail = await withTestDb(async (db) =>
    db.collection("users").countDocuments({ email }),
  );

  console.log(
    "[AD-17]",
    JSON.stringify({
      urlA,
      urlB,
      sessionA: sessionA?.user,
      sessionB: sessionB?.user,
      usersForEmail,
      active: active.map((m) => ({
        userId: m.userId?.toString(),
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
      })),
      inviteRow: inviteRow
        ? {
            status: inviteRow.status,
            userId: inviteRow.userId?.toString(),
            role: inviteRow.role,
          }
        : null,
      accounts: accounts.map((a) => a.userId?.toString()),
    }),
  );

  expect.soft(usersForEmail).toBe(1);
  expect.soft(active).toHaveLength(1);
  expect.soft(active[0]?.role).toBe("member");
  expect.soft(accounts).toHaveLength(1);
  expect.soft(inviteRow?.status).toBe("active");
  expect.soft(inviteRow?.userId?.toString()).toBe(user?._id?.toString());
  for (const session of [sessionA, sessionB].filter((s) => s?.user?.id)) {
    expect.soft(session?.user?.id).toBe(user?._id?.toString());
    expect.soft(session?.user?.workspaceId).toBe(admin.workspaceId);
    expect.soft(session?.user?.role).toBe("member");
  }
  expect.soft([sessionA, sessionB].filter((s) => s?.user?.id).length).toBeGreaterThanOrEqual(1);
  await contextA.close();
  await contextB.close();
  await adminApi.dispose();
});

// ---------------------------------------------------------------------------
// AD-18 — only the matching assured identity consumes an invite
// ---------------------------------------------------------------------------
test("AD-18 wrong email and unrelated-workspace invites are not consumed", async ({
  browser,
  playwright,
}) => {
  const w1 = await seedWorkspace({ role: "admin", email: uniqueEmail("ad18-w1-admin") });
  const w1Api = await signedApi(playwright, w1);

  // (a) an existing user with a different email cannot consume the invite.
  const targetEmail = uniqueEmail("ad18-target");
  const targetInvite = await inviteViaApi(w1Api, w1.workspaceId, targetEmail, "member");
  const existing = await seedWorkspace({ role: "admin", email: uniqueEmail("ad18-existing") });
  await setControl({
    reset: true,
    nextProfile: profile(existing.email, `sub-ad18-existing-${randomUUID().slice(0, 6)}`),
  });
  const existingContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const existingUrl = await loginInNewContext(existingContext);
  const existingSession = await sessionOf(existingContext);
  const targetRow = await withTestDb(async (db) =>
    db.collection("memberships").findOne({ _id: new ObjectId(targetInvite) }),
  );
  const wrongJoin = await withTestDb(async (db) =>
    db.collection("memberships").findOne({
      userId: new ObjectId(existing.userId),
      workspaceId: new ObjectId(w1.workspaceId),
    }),
  );
  console.log(
    "[AD-18a]",
    JSON.stringify({
      existingUrl,
      existingSession: existingSession?.user,
      targetRow: targetRow ? { status: targetRow.status, userId: targetRow.userId } : null,
      wrongJoin: Boolean(wrongJoin),
      targetUserCreated: Boolean(await userByEmail(targetEmail)),
    }),
  );
  expect.soft(targetRow?.status).toBe("pending");
  expect.soft(targetRow?.userId).toBeNull();
  expect.soft(wrongJoin).toBeNull();
  expect.soft(await userByEmail(targetEmail)).toBeNull();
  await existingContext.close();

  // (b) a user whose only invite is in an unrelated workspace joins that one only.
  const otherEmail = uniqueEmail("ad18-other");
  const w2 = await seedWorkspace({ role: "admin", email: uniqueEmail("ad18-w2-admin") });
  const w2Api = await signedApi(playwright, w2);
  await inviteViaApi(w2Api, w2.workspaceId, otherEmail, "member");
  const w1OtherInvite = await inviteViaApi(
    w1Api,
    w1.workspaceId,
    uniqueEmail("ad18-other-target"),
    "admin",
  );
  await setControl({
    reset: true,
    nextProfile: profile(otherEmail, `sub-ad18-other-${randomUUID().slice(0, 6)}`),
  });
  const otherContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const otherUrl = await loginInNewContext(otherContext);
  const otherSession = await sessionOf(otherContext);
  const otherUser = await userByEmail(otherEmail);
  const otherMemberships = await withTestDb(async (db) =>
    db.collection("memberships").find({ userId: otherUser?._id, status: "active" }).toArray(),
  );
  const w1InviteStillPending = await withTestDb(async (db) =>
    db.collection("memberships").findOne({ _id: new ObjectId(w1OtherInvite) }),
  );
  console.log(
    "[AD-18b]",
    JSON.stringify({
      otherUrl,
      otherSession: otherSession?.user,
      memberships: otherMemberships.map((m) => ({
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
      })),
      w1InviteStillPending: w1InviteStillPending?.status,
    }),
  );
  expect.soft(otherMemberships).toHaveLength(1);
  expect.soft(otherMemberships[0]?.workspaceId?.toString()).toBe(w2.workspaceId);
  expect.soft(otherMemberships[0]?.role).toBe("member");
  expect.soft(w1InviteStillPending?.status).toBe("pending");
  expect
    .soft(otherMemberships.some((m) => m.workspaceId?.toString() === w1.workspaceId))
    .toBe(false);
  await otherContext.close();
  await w1Api.dispose();
  await w2Api.dispose();
});

// ---------------------------------------------------------------------------
// AD-23 — cancel, reinvite with another role, retry the old flow
// ---------------------------------------------------------------------------
test("AD-23 canceled privilege is not resurrected; the current pending role wins", async ({
  browser,
  playwright,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("ad23-admin") });
  const adminApi = await signedApi(playwright, admin);
  const email = uniqueEmail("ad23-user");
  const sub = `sub-ad23-${randomUUID().slice(0, 8)}`;

  const memberInvite = await inviteViaApi(adminApi, admin.workspaceId, email, "member");
  expect.soft(await cancelViaApi(adminApi, admin.workspaceId, memberInvite)).toBe(204);

  // Retry the now-canceled flow: no pending invite, so no membership.
  await setControl({ reset: true, holdAuthorize: true, nextProfile: profile(email, sub) });
  const canceledContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const canceledPage = await canceledContext.newPage();
  const canceledCallback = await captureAuthorize(canceledContext, canceledPage);
  await canceledPage.goto(canceledCallback);
  const canceledUrl = canceledPage.url();
  const canceledSession = await sessionOf(canceledContext);
  const afterCancelMemberships = await membershipsForEmail(email);
  console.log(
    "[AD-23 canceled]",
    JSON.stringify({
      canceledUrl,
      session: canceledSession?.user ?? null,
      memberships: afterCancelMemberships.map((m) => m.role),
    }),
  );
  expect.soft(isDeniedUrl(canceledUrl)).toBe(true);
  expect.soft(canceledSession).toBeNull();
  expect.soft(afterCancelMemberships.filter((m) => m.status === "active")).toHaveLength(0);
  await canceledContext.close();

  // Reinvite as admin; the current pending membership controls the final role.
  const adminInvite = await inviteViaApi(adminApi, admin.workspaceId, email, "admin");
  await setControl({ reset: true, nextProfile: profile(email, sub) });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalUrl = await loginInNewContext(context);
  const session = await sessionOf(context);
  const user = await userByEmail(email);
  const memberships = await withTestDb(async (db) =>
    db.collection("memberships").find({ userId: user?._id }).toArray(),
  );
  const oldRow = await withTestDb(async (db) =>
    db.collection("memberships").findOne({ _id: new ObjectId(memberInvite) }),
  );
  const newRow = await withTestDb(async (db) =>
    db.collection("memberships").findOne({ _id: new ObjectId(adminInvite) }),
  );
  console.log(
    "[AD-23 reinvite]",
    JSON.stringify({
      finalUrl,
      session: session?.user,
      memberships: memberships.map((m) => ({
        id: m._id.toString(),
        role: m.role,
        status: m.status,
      })),
      oldRow: Boolean(oldRow),
      newRow: newRow ? { role: newRow.role, status: newRow.status } : null,
    }),
  );
  expect.soft(memberships).toHaveLength(1);
  expect.soft(memberships[0]?._id?.toString()).toBe(adminInvite);
  expect.soft(memberships[0]?.role).toBe("admin");
  // The canceled invite is a permanent tombstone and is never resurrected by the reinvite.
  expect.soft(oldRow?.status).toBe("removed");
  expect.soft(oldRow?.removedAt).toBeInstanceOf(Date);
  expect.soft(newRow?.role).toBe("admin");
  expect.soft(session?.user?.role).toBe("admin");
  expect.soft(session?.user?.workspaceId).toBe(admin.workspaceId);
  await context.close();
  await adminApi.dispose();
});

// ---------------------------------------------------------------------------
// AD-26 — the same email has pending invites in two workspaces
// ---------------------------------------------------------------------------
test("AD-26 two pending invites: only real grants activate, no invented workspace or role", async ({
  browser,
  playwright,
}) => {
  const w1 = await seedWorkspace({ role: "admin", email: uniqueEmail("ad26-w1-admin") });
  const w2 = await seedWorkspace({ role: "admin", email: uniqueEmail("ad26-w2-admin") });
  const w1Api = await signedApi(playwright, w1);
  const w2Api = await signedApi(playwright, w2);
  const email = uniqueEmail("ad26-user");
  const sub = `sub-ad26-${randomUUID().slice(0, 8)}`;
  await inviteViaApi(w1Api, w1.workspaceId, email, "member");
  await inviteViaApi(w2Api, w2.workspaceId, email, "admin");

  const p = profile(email, sub);
  await setControl({ reset: true, profileQueue: [p, p] });
  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await Promise.all([openLogin(pageA), openLogin(pageB)]);
  const [urlA, urlB] = await Promise.all([completeLogin(pageA), completeLogin(pageB)]);

  // One more login as the same identity consumes any remaining pending grant.
  await setControl({ reset: true, nextProfile: p });
  const contextC = await browser.newContext({ ignoreHTTPSErrors: true });
  const urlC = await loginInNewContext(contextC);

  const user = await userByEmail(email);
  const memberships = await withTestDb(async (db) =>
    db.collection("memberships").find({ userId: user?._id, status: "active" }).toArray(),
  );
  const inviteRows = await membershipsForEmail(email);
  const sessionA = await sessionOf(contextA);
  const sessionB = await sessionOf(contextB);
  const sessionC = await sessionOf(contextC);

  console.log(
    "[AD-26]",
    JSON.stringify({
      urls: [urlA, urlB, urlC],
      user: user?._id?.toString(),
      memberships: memberships.map((m) => ({
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
      })),
      inviteRows: inviteRows.map((m) => ({
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
        status: m.status,
      })),
      sessions: [sessionA, sessionB, sessionC].map((s) => ({
        id: s?.user?.id,
        workspaceId: s?.user?.workspaceId,
        role: s?.user?.role,
      })),
    }),
  );

  expect.soft(new URL(urlC).pathname).toMatch(/^\/workspace\//);
  expect.soft(memberships.length).toBeGreaterThanOrEqual(1);
  expect.soft(memberships.length).toBeLessThanOrEqual(2);
  const workspaceIds = memberships.map((m) => m.workspaceId?.toString());
  expect.soft(new Set(workspaceIds).size).toBe(workspaceIds.length);
  for (const membership of memberships) {
    const workspaceId = membership.workspaceId?.toString();
    const expectedRole =
      workspaceId === w1.workspaceId ? "member" : workspaceId === w2.workspaceId ? "admin" : null;
    expect.soft(expectedRole).not.toBeNull();
    expect.soft(membership.role).toBe(expectedRole);
  }
  // Only the two real invitations exist; no invented workspace.
  expect
    .soft(
      inviteRows.every(
        (m) =>
          m.workspaceId?.toString() === w1.workspaceId ||
          m.workspaceId?.toString() === w2.workspaceId,
      ),
    )
    .toBe(true);
  await contextA.close();
  await contextB.close();
  await contextC.close();
  await w1Api.dispose();
  await w2Api.dispose();
});

// ---------------------------------------------------------------------------
// ID-26 — IdP-side disable / ended IdP session vs the existing app session
// ---------------------------------------------------------------------------
test("ID-26 provider revocation notification invalidates an existing app session", async ({
  browser,
  playwright,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id26-admin") });
  const adminApi = await signedApi(playwright, admin);
  const email = uniqueEmail("id26-user");
  const sub = `sub-id26-${randomUUID().slice(0, 8)}`;
  await inviteViaApi(adminApi, admin.workspaceId, email, "member");
  await setControl({ reset: true, nextProfile: profile(email, sub) });

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const loginUrl = await loginInNewContextWithPage(page);
  const beforeSession = await sessionOf(context);
  const beforeApi = await context.request.get(`${APP}/api/diagrams`);
  const userId = beforeSession?.user?.id;
  const beforeEpoch = await userEpoch(userId!);

  // Negative notifications are rejected and change nothing while the session is valid.
  for (const fault of ["issuer", "audience", "signature", "event", "nonce", "stale"]) {
    const result = await sendBackchannel(sub, { fault });
    expect(result.status, `fault ${fault}: ${JSON.stringify(result)}`).toBe(400);
  }
  const stillValid = await sessionOf(context);
  expect(stillValid?.user?.id, "invalid notifications revoked the session").toBe(userId);
  expect((await context.request.get(`${APP}/api/diagrams`)).status()).toBe(200);
  expect(await userEpoch(userId!), "invalid notifications bumped the epoch").toBe(beforeEpoch);

  // A genuinely signed subject-bearing notification is acknowledged and denies immediately.
  const jti = randomUUID();
  const revoked = await sendBackchannel(sub, { jti });
  expect(revoked.status, `backchannel: ${JSON.stringify(revoked)}`).toBe(200);
  expect(await userEpoch(userId!), "notification epoch bump").toBe((beforeEpoch ?? 0) + 1);

  const afterSession = await sessionOf(context);
  expect(afterSession, "revoked session still present").toBeNull();
  expect((await context.request.get(`${APP}/api/diagrams`)).status()).toBe(401);

  // Replaying the acknowledged jti is an idempotent 200 without a second increment.
  const replay = await sendBackchannel(sub, { jti });
  expect(replay.status, `replay: ${JSON.stringify(replay)}`).toBe(200);
  expect(await userEpoch(userId!), "replay bumped the epoch twice").toBe((beforeEpoch ?? 0) + 1);

  // A fresh real login starts a new absolute window.
  const freshContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const freshPage = await freshContext.newPage();
  await loginInNewContextWithPage(freshPage);
  const fresh = await freshContext.request.get(`${APP}/api/auth/session`);
  const freshSession = (await fresh.json()) as SessionLike | null;
  expect(freshSession?.user?.id, "fresh login did not establish a session").toBeTruthy();
  await freshContext.close();

  // New-login denial controls remain: an IdP-side disable still blocks authorization.
  await setControl({
    reset: true,
    authorizeError: "access_denied",
    nextProfile: profile(email, sub),
  });
  const deniedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const deniedUrl = await loginInNewContext(deniedContext);
  await deniedContext.close();
  await setControl({
    reset: true,
    authorizeError: "login_required",
    nextProfile: profile(email, sub),
  });
  const endedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const endedUrl = await loginInNewContext(endedContext);
  await endedContext.close();

  console.log(
    "[ID-26]",
    JSON.stringify({
      loginUrl,
      beforeApi: beforeApi.status(),
      beforeEpoch,
      afterSession,
      deniedUrl,
      endedUrl,
      freshUserId: freshSession?.user?.id,
    }),
  );
  expect(isDeniedUrl(deniedUrl), "access_denied control").toBe(true);
  expect(isDeniedUrl(endedUrl), "login_required control").toBe(true);
  test.info().annotations.push({
    type: "provider-registration",
    description:
      "The disposable local IdP signs a real subject-bearing back-channel logout token. The deployment's actual IdP must be registered for the same notification profile; that registration is not verified by this harness.",
  });
  await context.close();
  await adminApi.dispose();
});

test("ID-26 back-channel dependency outage returns 503 without effects", async () => {
  await ensureIssuerSingleton();
  const seeded = await seedWorkspace({ role: "member" });
  const sub = `sub-id26-dep-${randomUUID().slice(0, 8)}`;
  await linkSubject(seeded.userId, sub);
  const beforeEpoch = await userEpoch(seeded.userId);
  const restore = await installUserEpochGuard(seeded.userId, beforeEpoch ?? 0);
  const jti = randomUUID();
  try {
    // A genuine signed notification whose epoch write fails must be an unavailable outcome,
    // never an acknowledgement or a false logout success.
    const result = await sendBackchannel(sub, { jti });
    expect(result.status, `backchannel outage: ${JSON.stringify(result)}`).toBe(503);
  } finally {
    await restore();
    await withTestDb(async (db) => {
      await db.collection<{ _id: string }>("securityLocks").deleteMany({ _id: "auth:bootstrap" });
      await db.collection("mutationJournal").deleteMany({ "intent.targetId": seeded.userId });
      await db.collection("oidcLogoutEvents").deleteMany({ userId: seeded.userId });
    });
  }

  expect(await userEpoch(seeded.userId), "outage bumped the epoch").toBe(beforeEpoch);
  expect(
    await withTestDb((db) =>
      db.collection("auditLogs").countDocuments({
        action: "user.session_revoke",
        targetId: seeded.userId,
      }),
    ),
    "outage wrote a success audit",
  ).toBe(0);
});

// ---------------------------------------------------------------------------
// Admission-gated callback revocation — a denied callback must leave a planted
// prelogin session untouched; an admitted one revokes it exactly once before the grant.
// ---------------------------------------------------------------------------
test("admission-gated callback revocation leaves rejected login collateral unchanged", async ({
  browser,
  playwright,
}) => {
  const a = await seedWorkspace({ role: "admin", email: uniqueEmail("gate-a") });
  const aToken = await signSessionToken(a);
  const contentId = seedContentFixture(a.workspaceId);
  await withTestDb((db) =>
    db.collection<PreferencesDocument>("userPreferences").insertOne({
      _id: a.userId,
      theme: "dark",
      updatedAt: new Date(),
    }),
  );

  // --- denied B: a genuine A credential planted only after B's initiation ---
  const bEmail = uniqueEmail("gate-b-denied");
  const bSub = `sub-gate-b-${randomUUID().slice(0, 8)}`;
  await setControl({ reset: true, nextProfile: profile(bEmail, bSub) });
  const deniedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const deniedPage = await deniedContext.newPage();
  const bAuthorize = await beginProtocolSignIn(deniedContext);
  const beforeDenial = await collateralSnapshot(a.userId, contentId);
  await plantSession(deniedContext, aToken);
  const deniedAttemptStartedAt = new Date();
  await deniedPage.goto(bAuthorize);
  const deniedUrl = deniedPage.url();
  const afterDenial = await collateralSnapshot(a.userId, contentId);
  const deniedSession = await sessionOf(deniedContext);
  const deniedApi = await deniedContext.request.get(`${APP}/api/diagrams`);
  const bUser = await userByEmail(bEmail);
  const bLinks = await withTestDb((db) =>
    db.collection("accounts").countDocuments({ providerAccountId: bSub }),
  );
  const bInvites = await withTestDb((db) =>
    db.collection("memberships").countDocuments({ invitedEmail: bEmail }),
  );
  // Privacy: login audit metadata carries no subject. A denied identity still must not create
  // any login audit during the attempt window.
  const bAudits = await withTestDb((db) =>
    db.collection("auditLogs").countDocuments({
      action: "user.login",
      createdAt: { $gte: deniedAttemptStartedAt },
    }),
  );
  console.log(
    "[gate denial]",
    JSON.stringify({
      deniedUrl,
      beforeDenial,
      afterDenial,
      deniedSession: deniedSession?.user,
      deniedApi: deniedApi.status(),
      bUser: Boolean(bUser),
      bLinks,
      bInvites,
      bAudits,
    }),
  );

  // The denied admission invokes neither boundary method: A's epoch, full user document,
  // memberships, preferences, content and audit artifacts are byte-identical, and B is ungranted.
  // A stays signed in, so /login?error is not observable (it bounces to A's workspace); B's
  // denial is proven by the unchanged A session and the absent B user/links/grants/login audit.
  expect.soft(afterDenial).toEqual(beforeDenial);
  expect.soft(afterDenial.epoch).toBe(0);
  expect.soft(afterDenial.journalCount).toBe(beforeDenial.journalCount);
  expect.soft(deniedSession?.user?.id).toBe(a.userId);
  expect.soft(deniedSession?.user?.email).toBe(a.email);
  expect.soft(deniedApi.status()).toBe(200);
  expect.soft(bUser).toBeNull();
  expect.soft(bLinks).toBe(0);
  expect.soft(bInvites).toBe(0);
  expect.soft(bAudits).toBe(0);
  await deniedContext.close();

  // --- admitted invited positive control: A is revoked exactly once before B2's grant ---
  const inviter = await seedWorkspace({ role: "admin", email: uniqueEmail("gate-inviter") });
  const inviterApi = await signedApi(playwright, inviter);
  const invitedEmail = uniqueEmail("gate-invited");
  const invitedSub = `sub-gate-invited-${randomUUID().slice(0, 8)}`;
  await inviteViaApi(inviterApi, inviter.workspaceId, invitedEmail, "member");

  await setControl({ reset: true, nextProfile: profile(invitedEmail, invitedSub) });
  const positiveContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const positivePage = await positiveContext.newPage();
  const invitedAuthorize = await beginProtocolSignIn(positiveContext);
  const beforePositive = await collateralSnapshot(a.userId, contentId);
  await plantSession(positiveContext, aToken);
  await positivePage.goto(invitedAuthorize);
  const positiveUrl = positivePage.url();
  const afterPositive = await collateralSnapshot(a.userId, contentId);
  const invitedSession = await sessionOf(positiveContext);
  const invitedApi = await positiveContext.request.get(`${APP}/api/diagrams`);
  const invitedUser = await userByEmail(invitedEmail);
  const invitedMembership = invitedUser
    ? await withTestDb((db) =>
        db.collection("memberships").findOne({
          userId: invitedUser._id,
          workspaceId: new ObjectId(inviter.workspaceId),
          status: "active",
        }),
      )
    : null;
  const invitedLinks = await withTestDb((db) =>
    db.collection("accounts").countDocuments({ providerAccountId: invitedSub }),
  );
  const parentJournal = invitedUser
    ? await withTestDb((db) =>
        db.collection("mutationJournal").findOne({
          "intent.action": "user.login",
          "intent.targetId": invitedUser._id.toString(),
        }),
      )
    : null;
  const prerequisite = parentJournal?.recovery?.prerequisite;
  const childJournal =
    prerequisite && typeof prerequisite.intent?.operationId === "string"
      ? await withTestDb((db) =>
          db.collection("mutationJournal").findOne({ _id: prerequisite.intent.operationId }),
        )
      : null;
  const childStep = prerequisite?.plan?.steps?.[0];
  const childAppliedAt = childJournal?.appliedReceipt?.appliedAt;
  const parentAppliedAt = parentJournal?.appliedReceipt?.appliedAt;
  console.log(
    "[gate admitted]",
    JSON.stringify({
      positiveUrl,
      beforePositive,
      afterPositive,
      invitedSession: invitedSession?.user,
      invitedApi: invitedApi.status(),
      invitedUserId: invitedUser?._id?.toString(),
      invitedRole: invitedMembership?.role,
      invitedLinks,
      prerequisite: prerequisite
        ? {
            action: prerequisite.intent?.action,
            actorId: prerequisite.intent?.actorId,
            kind: childStep?.kind,
            effect: childStep?.effect,
            target: childStep?.target?.id?.value,
          }
        : null,
      childState: childJournal?.state,
      childAppliedAt,
      parentAppliedAt,
    }),
  );

  // Exactly one epoch increment for authentic A, then the invited grant.
  expect.soft(afterPositive.epoch).toBe(1);
  expect.soft(afterPositive.email).toBe(beforePositive.email);
  expect.soft(afterPositive.active).toBe(beforePositive.active);
  expect.soft(afterPositive.memberships).toBe(beforePositive.memberships);
  expect.soft(afterPositive.preferences).toBe(beforePositive.preferences);
  expect.soft(afterPositive.content).toBe(beforePositive.content);
  expect.soft(new URL(positiveUrl).pathname).not.toBe("/login");
  expect.soft(invitedUser).not.toBeNull();
  expect.soft(invitedLinks).toBe(1);
  expect.soft(invitedMembership?.role).toBe("member");
  expect.soft(invitedSession?.user?.id).toBe(invitedUser?._id?.toString());
  expect.soft(invitedSession?.user?.workspaceId).toBe(inviter.workspaceId);
  expect.soft(invitedApi.status()).toBe(200);
  // The sealed child is the parent's prerequisite: a single epochIncrement on A, applied first.
  expect.soft(prerequisite?.intent?.action).toBe("user.session_revoke");
  expect.soft(prerequisite?.intent?.actorId).toBe(a.userId);
  expect.soft(childStep?.kind).toBe("epochIncrement");
  expect.soft(childStep?.effect).toBe("revoke");
  expect.soft(childStep?.target?.id?.value).toBe(a.userId);
  expect.soft(childJournal?.state).toBe("complete");
  expect
    .soft(
      Boolean(
        childAppliedAt &&
        parentAppliedAt &&
        new Date(childAppliedAt).getTime() <= new Date(parentAppliedAt).getTime(),
      ),
    )
    .toBe(true);

  await positiveContext.close();
  await inviterApi.dispose();
});

// ---------------------------------------------------------------------------
// Sign-in-start revocation — valid initiation revokes once; cancellation, denial,
// completion and replay must never repeat it, and A=B keeps the post-hook epoch.
// ---------------------------------------------------------------------------
test("sign-in-start revocation is not repeated by a later callback or cancellation", async ({
  browser,
}) => {
  const a = await seedWorkspace({ role: "admin", email: uniqueEmail("start-a") });
  const aSub = `sub-start-a-${randomUUID().slice(0, 8)}`;
  const contentId = seedContentFixture(a.workspaceId);
  await withTestDb((db) =>
    db.collection<PreferencesDocument>("userPreferences").insertOne({
      _id: a.userId,
      theme: "dark",
      updatedAt: new Date(),
    }),
  );
  await ensureIssuerSingleton();
  await linkSubject(a.userId, aSub);

  const aToken = await signSessionToken(a);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await plantSession(context, aToken);

  // 1) A valid CSRF/Origin initiation revokes the prelogin credential exactly once.
  await setControl({ reset: true, nextProfile: profile(a.email, aSub) });
  const authorizeUrl = await beginProtocolSignIn(context);
  const afterStart = await collateralSnapshot(a.userId, contentId);
  console.log("[start initiation]", JSON.stringify({ afterStart }));
  expect.soft(afterStart.epoch).toBe(1);

  // 2) IdP-side cancellation: a denied callback adds no increment.
  await setControl({
    reset: true,
    authorizeError: "access_denied",
    nextProfile: profile(a.email, aSub),
  });
  await plantSession(context, aToken);
  await page.goto(authorizeUrl);
  const cancelledUrl = page.url();
  const afterCancellation = await collateralSnapshot(a.userId, contentId);
  console.log("[start cancellation]", JSON.stringify({ cancelledUrl, afterCancellation }));
  expect.soft(isDeniedUrl(cancelledUrl)).toBe(true);
  expect.soft(afterCancellation).toEqual(afterStart);

  // 3) A denied uninvited identity does not bump A's current valid credential.
  const bEmail = uniqueEmail("start-b");
  const bSub = `sub-start-b-${randomUUID().slice(0, 8)}`;
  await setControl({ reset: true, nextProfile: profile(bEmail, bSub) });
  const deniedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const deniedPage = await deniedContext.newPage();
  const deniedAuthorize = await beginProtocolSignIn(deniedContext);
  await plantSession(deniedContext, await signSessionToken({ ...a, sessionEpoch: 1 }));
  const deniedAttemptStartedAt = new Date();
  await deniedPage.goto(deniedAuthorize);
  const deniedUrl = deniedPage.url();
  const afterDenial = await collateralSnapshot(a.userId, contentId);
  const deniedSession = await sessionOf(deniedContext);
  const bUser = await userByEmail(bEmail);
  const bLinks = await withTestDb((db) =>
    db.collection("accounts").countDocuments({ providerAccountId: bSub }),
  );
  // Privacy: login audit metadata carries no subject. A denied identity still must not create
  // any login audit during the attempt window.
  const bAudits = await withTestDb((db) =>
    db.collection("auditLogs").countDocuments({
      action: "user.login",
      createdAt: { $gte: deniedAttemptStartedAt },
    }),
  );
  console.log(
    "[start denial]",
    JSON.stringify({
      deniedUrl,
      afterDenial,
      deniedSession: deniedSession?.user,
      bUser: Boolean(bUser),
      bLinks,
      bAudits,
    }),
  );
  // A stays signed in, so /login?error is not observable (it bounces to A's workspace); B's
  // denial is proven by the unchanged A session and the absent B user/links/login audit.
  expect.soft(afterDenial).toEqual(afterStart);
  expect.soft(afterDenial.epoch).toBe(1);
  expect.soft(deniedSession?.user?.id).toBe(a.userId);
  expect.soft(deniedSession?.user?.email).toBe(a.email);
  expect.soft(bUser).toBeNull();
  expect.soft(bLinks).toBe(0);
  expect.soft(bAudits).toBe(0);
  await deniedContext.close();

  // 4) A successful eligible A=B completion keeps the initiation epoch and mints a valid session.
  await setControl({ reset: true, reuseCode: true, nextProfile: profile(a.email, aSub) });
  await plantSession(context, aToken);
  const completionUrl = await loginInNewContextWithPage(page);
  const afterCompletion = await collateralSnapshot(a.userId, contentId);
  const session = await sessionOf(context);
  const api = await context.request.get(`${APP}/api/diagrams`);
  console.log(
    "[start completion]",
    JSON.stringify({ completionUrl, afterCompletion, session: session?.user, api: api.status() }),
  );
  expect.soft(new URL(completionUrl).pathname).not.toBe("/login");
  expect.soft(afterCompletion.epoch).toBe(1);
  expect.soft(afterCompletion.memberships).toBe(afterStart.memberships);
  expect.soft(afterCompletion.preferences).toBe(afterStart.preferences);
  expect.soft(afterCompletion.content).toBe(afterStart.content);
  expect.soft(session?.user?.id).toBe(a.userId);
  expect.soft(session?.user?.workspaceId).toBe(a.workspaceId);
  expect.soft(api.status()).toBe(200);

  // 5) Replaying the successful callback adds no increment and no grant.
  const replayCallback = await lastAuthorizeCallback(aSub);
  const aLinksBeforeReplay = await withTestDb((db) =>
    db.collection("accounts").countDocuments({ providerAccountId: aSub }),
  );
  await page.goto(replayCallback).catch(() => null);
  const replayUrl = page.url();
  const afterReplay = await collateralSnapshot(a.userId, contentId);
  const aLinksAfterReplay = await withTestDb((db) =>
    db.collection("accounts").countDocuments({ providerAccountId: aSub }),
  );
  const replaySession = await sessionOf(context);
  const replayApi = await context.request.get(`${APP}/api/diagrams`);
  console.log(
    "[start replay]",
    JSON.stringify({
      replayUrl,
      afterReplay,
      aLinksBeforeReplay,
      aLinksAfterReplay,
      replaySession: replaySession?.user,
      replayApi: replayApi.status(),
    }),
  );
  // A stays signed in, so the replayed callback's /login?error bounces to A's workspace.
  expect.soft(new URL(replayUrl).pathname).toBe(`/workspace/${a.workspaceId}`);
  expect.soft(afterReplay).toEqual(afterCompletion);
  expect.soft(afterReplay.epoch).toBe(afterCompletion.epoch);
  expect.soft(aLinksAfterReplay).toBe(aLinksBeforeReplay);
  expect.soft(replaySession?.user?.id).toBe(a.userId);
  expect.soft(replayApi.status()).toBe(200);
  await context.close();
});

// Real OIDC protocol E2E for the authorized auth/API security run (#227).
//
// Every case drives the actual browser through LiveMaid's login button, the fake
// local IdP's authorization endpoint, the real authorization-code + PKCE exchange,
// the real Next callback handler and the real Mongo database. Session tokens are
// never seeded here: that is the point of this suite.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import {
  SESSION_COOKIE,
  seedPendingInvite,
  seedWorkspace,
  signSessionToken,
  withTestDb,
} from "./security-fixtures";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";

const APP = process.env.PLAYWRIGHT_OIDC_BASE_URL as string;
const IDP = process.env.FAKE_OIDC_URL as string;
const APP_ORIGIN = new URL(APP).origin;
const CLIENT_ID = process.env.OIDC_CLIENT_ID as string;

const LOGIN_BUTTON = /sign in with sso/i;

type SessionUser = {
  id?: string;
  email?: string | null;
  name?: string | null;
  workspaceId?: string;
  role?: "admin" | "member";
};

type SessionLike = { user?: SessionUser; expires?: string };

type IdpRequest = {
  kind: "authorize" | "token" | "jwks" | "discovery";
  at: number;
  params: Record<string, string>;
  method?: string;
  path?: string;
  authMethod?: string;
  redirect?: string;
  profileEmail?: string;
  profileSub?: string;
};

function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
}

function profile(email: string, sub: string, extra: Record<string, unknown> = {}) {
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
  const body = (await res.json()) as { requests: IdpRequest[] };
  return body.requests;
}

async function counts() {
  return withTestDb(async (db) => ({
    users: await db.collection("users").countDocuments(),
    accounts: await db.collection("accounts").countDocuments(),
    workspaces: await db.collection("workspaces").countDocuments(),
    memberships: await db.collection("memberships").countDocuments(),
  }));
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
  // Keep protocol/callback coverage on the real same-tab fallback, not the popup flow.
  await page.addInitScript(() => {
    window.open = () => null;
  });
  // Seed the CSRF cookie before the login page's parallel session requests. On a
  // cold context Auth.js can rotate it between getCsrfToken() and the signIn POST,
  // which makes the real client fail intermittently with MissingCSRF.
  await seedCsrf(page.context());
  // The probe keeps the pre-login URL distinct from a post-denial /login URL,
  // so completeLogin cannot resolve on the URL it started from.
  await page.goto(`${APP}/login?e2e=${randomUUID()}`);
  await expect(page.getByRole("button", { name: LOGIN_BUTTON })).toBeVisible();
}

/** Click the real SSO button and wait until the app (not the IdP or callback) answers. */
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

/** Begin the OIDC sign-in while a pre-existing session cookie is present. */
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
  if (!body.url) {
    throw new Error(`sign-in did not return an authorize URL: ${JSON.stringify(body)}`);
  }
  return body.url;
}

/**
 * Complete the authorized redirect with the IdP holding it (holdAuthorize), so the
 * browser stays on the IdP and the app's state/PKCE cookies are still unspent.
 * Playwright routes cannot stop a 302 hop, so the callback URL comes from the IdP log.
 */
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

/** Finish a real login, then return the callback URL it consumed (for replay tests). */
async function loginAndCaptureCallback(context: BrowserContext, page: Page): Promise<string> {
  const before = (await idpRequests()).length;
  await openLogin(page);
  await completeLogin(page);
  const entry = (await idpRequests())
    .slice(before)
    .filter((request) => request.kind === "authorize")
    .at(-1);
  if (!entry?.redirect) throw new Error("fake IdP did not record a callback URL");
  return entry.redirect;
}

function withParams(callbackUrl: string, patch: Record<string, string | null>): string {
  const url = new URL(callbackUrl);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  return url.toString();
}

function isDeniedUrl(url: string): boolean {
  const parsed = new URL(url);
  return parsed.pathname === "/login" && parsed.searchParams.has("error");
}

async function userByEmail(email: string) {
  return withTestDb(async (db) => db.collection("users").findOne({ email }));
}

async function activeMembershipsFor(userId: ObjectId) {
  return withTestDb(async (db) =>
    db.collection("memberships").find({ userId, status: "active" }).toArray(),
  );
}

async function tokenRequest(fields: Record<string, string>): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    client_secret: process.env.OIDC_CLIENT_SECRET as string,
    redirect_uri: `${APP}/api/auth/callback/oidc`,
    ...fields,
  });
  return fetch(`${IDP}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

async function wipeDatabase(): Promise<void> {
  await withTestDb(async (db) => {
    for (const collection of [
      "users",
      "accounts",
      "workspaces",
      "memberships",
      "auditLogs",
      "userPreferences",
    ]) {
      await db.collection(collection).deleteMany({});
    }
  });
}

// ---------------------------------------------------------------------------
// ID-01 — positive baseline: real code + PKCE + state login of an invited user
// ---------------------------------------------------------------------------
test("ID-01 real OIDC authorization-code + PKCE + state login provisions the invited membership", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id01-admin") });
  const email = uniqueEmail("id01-invitee");
  await seedPendingInvite(admin.workspaceId, email, "member");

  const sub = `sub-id01-${randomUUID().slice(0, 8)}`;
  await setControl({ reset: true, nextProfile: profile(email, sub) });

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await openLogin(page);
  const finalUrl = await completeLogin(page);

  await expect.soft(["/", `/workspace/${admin.workspaceId}`]).toContain(new URL(finalUrl).pathname);

  const session = await sessionOf(context);
  const user = await userByEmail(email);
  const memberships = user ? await activeMembershipsFor(user._id as ObjectId) : [];
  const account = user
    ? await withTestDb(async (db) =>
        db.collection("accounts").findOne({ provider: "oidc", providerAccountId: sub }),
      )
    : null;

  console.log(
    "[ID-01] evidence",
    JSON.stringify({ finalUrl, session, userId: user?._id?.toString(), account, memberships }),
  );

  await expect.soft(session?.user?.email).toBe(email);
  await expect.soft(session?.user?.workspaceId).toBe(admin.workspaceId);
  await expect.soft(session?.user?.role).toBe("member");

  await expect.soft(user).not.toBeNull();
  await expect.soft(account).not.toBeNull();
  await expect.soft(account?.userId?.toString()).toBe(user?._id?.toString());
  await expect.soft(memberships).toHaveLength(1);
  expect.soft(memberships[0]?.role).toBe("member");
  expect.soft(memberships[0]?.workspaceId?.toString()).toBe(admin.workspaceId);

  // Exactly one user document for this email.
  await expect
    .soft(await withTestDb(async (db) => db.collection("users").countDocuments({ email })))
    .toBe(1);

  // A protected API accepts the browser-issued session.
  const diagrams = await context.request.get(`${APP}/api/diagrams`);
  expect.soft(diagrams.status()).toBe(200);

  // Proof the login went through the IdP, not a seeded session token.
  const requests = await idpRequests();
  const authorize = requests.find((r) => r.kind === "authorize");
  const token = requests.find((r) => r.kind === "token");
  console.log("[ID-01] authorize", JSON.stringify(authorize?.params));
  console.log("[ID-01] token", JSON.stringify(token?.params));
  expect.soft(authorize?.params.code_challenge_method).toBe("S256");
  expect.soft(authorize?.params.code_challenge).toBeTruthy();
  expect.soft(authorize?.params.state).toBeTruthy();
  expect.soft(token?.params.code_verifier).toBeTruthy();
  expect.soft(token?.authMethod).toBeTruthy();

  await context.close();
});

// ID-01b (hardening): OIDC Core recommends a nonce on the authorization request.
test("ID-01b OIDC authorization request should carry a nonce", async ({ browser }) => {
  await setControl({
    reset: true,
    holdAuthorize: true,
    nextProfile: profile(uniqueEmail("id01b"), "sub-id01b"),
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await captureAuthorize(context, page);
  const authorize = (await idpRequests()).find((r) => r.kind === "authorize");
  console.log("[ID-01b] authorize", JSON.stringify(authorize?.params));
  expect.soft(authorize?.params.nonce).toBeTruthy();

  // Each flow gets a fresh nonce, not one reused across authorizations.
  const secondContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const secondPage = await secondContext.newPage();
  await captureAuthorize(secondContext, secondPage);
  const secondAuthorize = (await idpRequests())
    .filter((request) => request.kind === "authorize")
    .at(-1);
  expect.soft(secondAuthorize?.params.nonce).toBeTruthy();
  expect.soft(secondAuthorize?.params.nonce).not.toBe(authorize?.params.nonce);
  await secondContext.close();

  // The nonce is browser-bound in a sealed HttpOnly cookie and consumed on success.
  const nonceCookie = (await context.cookies()).find((cookie) => cookie.name.includes(".nonce"));
  expect.soft(nonceCookie).toBeDefined();
  expect.soft(nonceCookie?.httpOnly).toBe(true);

  await setControl({
    reset: false,
    holdAuthorize: false,
    nextProfile: profile(uniqueEmail("id01b-ok"), "sub-id01b-ok"),
  });
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id01b-admin") });
  const okEmail = uniqueEmail("id01b-invited");
  await seedPendingInvite(admin.workspaceId, okEmail, "member");
  await setControl({ reset: true, nextProfile: profile(okEmail, "sub-id01b-ok") });
  const okContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const okPage = await okContext.newPage();
  await openLogin(okPage);
  await completeLogin(okPage);
  const leftover = (await okContext.cookies()).find((cookie) => cookie.name.includes(".nonce"));
  expect.soft(leftover).toBeUndefined();
  await okContext.close();
  await context.close();
});

test("OIDC nonce faults never admit identity or provision", async ({ browser }) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("nonce-admin") });
  for (const [name, fault] of [
    ["missing", { nonceMissing: true }],
    ["mismatch", { nonceMismatch: true }],
    ["other-flow", { nonceOverride: `other-${randomUUID()}` }],
  ] as const) {
    const email = uniqueEmail(`nonce-${name}`);
    await seedPendingInvite(admin.workspaceId, email, "member");
    await setControl({
      reset: true,
      ...fault,
      nextProfile: profile(email, `sub-nonce-${name}`),
    });
    const before = await counts();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const finalUrl = await loginInNewContext(context);
    const session = await sessionOf(context);
    console.log(`[nonce ${name}]`, JSON.stringify({ finalUrl, before, session }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(session).toBeNull();
    expect.soft(await userByEmail(email)).toBeNull();
    expect.soft(await counts()).toEqual(before);
    await context.close();
  }
});

test("a previous flow's ID token cannot complete a new nonce-bound flow", async ({ browser }) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("replay-admin") });
  const emailA = uniqueEmail("replay-a");
  await seedPendingInvite(admin.workspaceId, emailA, "member");
  await setControl({ reset: true, nextProfile: profile(emailA, "sub-replay-a") });
  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  await loginInNewContext(contextA);
  const sessionA = await sessionOf(contextA);
  expect.soft(sessionA?.user?.email).toBe(emailA);
  const epochA = (await userByEmail(emailA))?.sessionEpoch;
  const apiA = await contextA.request.get(`${APP}/api/diagrams`);
  expect.soft(apiA.status()).toBe(200);

  const emailB = uniqueEmail("replay-b");
  await seedPendingInvite(admin.workspaceId, emailB, "member");
  await setControl({
    reset: false,
    replayPreviousIdToken: true,
    nextProfile: profile(emailB, "sub-replay-b"),
  });
  const before = await counts();
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalB = await loginInNewContext(contextB);
  const sessionB = await sessionOf(contextB);
  console.log("[replay]", JSON.stringify({ finalB, before, sessionB }));
  expect.soft(isDeniedUrl(finalB)).toBe(true);
  expect.soft(sessionB).toBeNull();
  expect.soft(await userByEmail(emailB)).toBeNull();
  expect.soft(await counts()).toEqual(before);

  // Collateral: the already-admitted flow A keeps its session and epoch.
  expect.soft((await sessionOf(contextA))?.user?.email).toBe(emailA);
  expect.soft((await userByEmail(emailA))?.sessionEpoch).toBe(epochA);
  expect.soft((await contextA.request.get(`${APP}/api/diagrams`)).status()).toBe(200);
  await contextB.close();
  await contextA.close();
});

test("an ID token with a bad signature is rejected before identity admission", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("badsig-admin") });
  const email = uniqueEmail("badsig");
  await seedPendingInvite(admin.workspaceId, email, "member");
  await setControl({ reset: true, badSignature: true, nextProfile: profile(email, "sub-badsig") });
  const before = await counts();
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalUrl = await loginInNewContext(context);
  const session = await sessionOf(context);
  const jwksRequests = (await idpRequests()).filter((r) => r.kind === "jwks").length;
  console.log("[bad-signature]", JSON.stringify({ finalUrl, before, session, jwksRequests }));
  expect.soft(isDeniedUrl(finalUrl)).toBe(true);
  expect.soft(session).toBeNull();
  expect.soft(await userByEmail(email)).toBeNull();
  expect.soft(await counts()).toEqual(before);
  await context.close();
});

// ---------------------------------------------------------------------------
// ID-02 — state: missing, wrong and cross-browser state are rejected
// ---------------------------------------------------------------------------
test.describe("ID-02 state binding", () => {
  test("missing state is rejected with no session or provisioning", async ({ browser }) => {
    await setControl({
      reset: true,
      holdAuthorize: true,
      nextProfile: profile(uniqueEmail("id02a"), "sub-id02a"),
    });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const before = await counts();

    const callbackUrl = await captureAuthorize(context, page);
    await page.goto(withParams(callbackUrl, { state: null }));
    const finalUrl = page.url();

    console.log("[ID-02 missing-state]", JSON.stringify({ finalUrl, before }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(await sessionOf(context)).toBeNull();
    expect.soft(await counts()).toEqual(before);
    await context.close();
  });

  test("tampered state is rejected with no session or provisioning", async ({ browser }) => {
    await setControl({
      reset: true,
      holdAuthorize: true,
      nextProfile: profile(uniqueEmail("id02b"), "sub-id02b"),
    });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const before = await counts();

    const callbackUrl = await captureAuthorize(context, page);
    await page.goto(withParams(callbackUrl, { state: `tampered-${randomUUID()}` }));
    const finalUrl = page.url();

    console.log("[ID-02 tampered-state]", JSON.stringify({ finalUrl, before }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(await sessionOf(context)).toBeNull();
    expect.soft(await counts()).toEqual(before);
    await context.close();
  });

  test("state minted in browser A cannot complete in browser B", async ({ browser }) => {
    const emailA = uniqueEmail("id02c-a");
    const emailB = uniqueEmail("id02c-b");
    await setControl({
      reset: true,
      holdAuthorize: true,
      profileQueue: [profile(emailA, "sub-id02c-a"), profile(emailB, "sub-id02c-b")],
    });
    const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
    const pageA = await contextA.newPage();
    const callbackA = await captureAuthorize(contextA, pageA, emailA);

    const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
    const pageB = await contextB.newPage();
    await captureAuthorize(contextB, pageB, emailB);

    const before = await counts();
    await pageB.goto(callbackA);
    const finalUrl = pageB.url();

    console.log("[ID-02 cross-browser]", JSON.stringify({ finalUrl, before }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(await sessionOf(contextB)).toBeNull();
    expect.soft(await counts()).toEqual(before);
    await contextB.close();
    await contextA.close();
  });
});

// ---------------------------------------------------------------------------
// ID-03 — PKCE: S256 is sent, the token endpoint enforces the verifier, and a
// browser without its PKCE cookie cannot complete the callback.
// ---------------------------------------------------------------------------
test("ID-03 PKCE is required end to end and a confidential secret cannot replace it", async ({
  browser,
}) => {
  // (a) the app's authorization request carries S256.
  await setControl({
    reset: true,
    holdAuthorize: true,
    nextProfile: profile(uniqueEmail("id03a"), "sub-id03a"),
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await captureAuthorize(context, page);
  const authorize = (await idpRequests()).find((r) => r.kind === "authorize");
  console.log("[ID-03a] authorize", JSON.stringify(authorize?.params));
  expect.soft(authorize?.params.code_challenge_method).toBe("S256");
  expect.soft(authorize?.params.code_challenge).toBeTruthy();
  await context.close();

  // (b) direct token exchange: missing and wrong verifier are rejected, the
  // correct verifier succeeds, and the code is single use.
  await setControl({ reset: true, nextProfile: profile(uniqueEmail("id03b"), "sub-id03b") });
  const verifier = `verifier-${randomUUID()}`;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorizeUrl = new URL(`${IDP}/authorize`);
  authorizeUrl.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: `${APP}/api/auth/callback/oidc`,
    response_type: "code",
    state: `state-${randomUUID()}`,
    nonce: `nonce-${randomUUID()}`,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "openid email profile",
  }).toString();
  const authorizeRes = await fetch(authorizeUrl, { redirect: "manual" });
  expect.soft(authorizeRes.status).toBe(302);
  const location = authorizeRes.headers.get("location");
  const code = new URL(location as string).searchParams.get("code");
  expect.soft(code).toBeTruthy();

  const missing = await tokenRequest({ code: code as string });
  const wrong = await tokenRequest({ code: code as string, code_verifier: `wrong-${verifier}` });
  const correct = await tokenRequest({ code: code as string, code_verifier: verifier });
  const replay = await tokenRequest({ code: code as string, code_verifier: verifier });
  console.log(
    "[ID-03b] token statuses",
    JSON.stringify({
      missing: missing.status,
      wrong: wrong.status,
      correct: correct.status,
      replay: replay.status,
    }),
  );
  expect.soft(missing.status).toBe(400);
  expect.soft(wrong.status).toBe(400);
  expect.soft(correct.status).toBe(200);
  expect.soft(replay.status).toBe(400);

  // (c) a callback replayed without the browser's PKCE verifier cookie is refused.
  await setControl({
    reset: true,
    holdAuthorize: true,
    nextProfile: profile(uniqueEmail("id03c"), "sub-id03c"),
  });
  const pkceContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const pkcePage = await pkceContext.newPage();
  const callbackUrl = await captureAuthorize(pkceContext, pkcePage);
  const before = await counts();
  await pkceContext.clearCookies({ name: /pkce/i });
  await pkcePage.goto(callbackUrl);
  const finalUrl = pkcePage.url();
  console.log("[ID-03c] downgrade", JSON.stringify({ finalUrl, before }));
  expect.soft(isDeniedUrl(finalUrl)).toBe(true);
  expect.soft(await sessionOf(pkceContext)).toBeNull();
  expect.soft(await counts()).toEqual(before);
  await pkceContext.close();
});

// ---------------------------------------------------------------------------
// ID-04 — replaying a consumed callback cannot mint a second session/identity
// ---------------------------------------------------------------------------
test("ID-04 replayed callback creates no second session, account or membership", async ({
  browser,
}) => {
  await wipeDatabase();
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id04-admin") });
  const email = uniqueEmail("id04-user");
  await seedPendingInvite(admin.workspaceId, email, "member");
  const sub = `sub-id04-${randomUUID().slice(0, 8)}`;
  // Even if the IdP wrongly allows code reuse, the app must refuse the replay.
  await setControl({ reset: true, reuseCode: true, nextProfile: profile(email, sub) });

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const callbackUrl = await loginAndCaptureCallback(context, page);
  const session = await sessionOf(context);
  const user = await userByEmail(email);
  const before = await counts();
  const tokensBefore = (await idpRequests()).filter((r) => r.kind === "token").length;

  await page.goto(callbackUrl);
  await page
    .waitForURL((url) => url.origin === APP_ORIGIN && !url.pathname.startsWith("/api/auth"), {
      timeout: 60_000,
    })
    .catch(() => {});
  const finalUrl = page.url();
  const after = await counts();
  const tokensAfter = (await idpRequests()).filter((r) => r.kind === "token").length;
  const sessionAfter = await sessionOf(context);

  console.log(
    "[ID-04] replay",
    JSON.stringify({ finalUrl, before, after, tokensBefore, tokensAfter, sessionAfter }),
  );

  expect.soft(after).toEqual(before);
  expect.soft(tokensAfter).toBe(tokensBefore);
  expect.soft(sessionAfter?.user?.id).toBe(session?.user?.id);
  expect.soft(sessionAfter?.user?.id).toBe(user?._id?.toString());
  await context.close();
});

// ---------------------------------------------------------------------------
// ID-05 — wrong issuer / audience must be rejected before account linkage
// ---------------------------------------------------------------------------
test("ID-05 wrong issuer and audience tokens are rejected without provisioning", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id05-admin") });

  for (const fault of ["issuerMismatch", "audienceMismatch"] as const) {
    const email = uniqueEmail(`id05-${fault.toLowerCase()}`);
    await seedPendingInvite(admin.workspaceId, email, "member");
    await setControl({
      reset: true,
      [fault]: true,
      nextProfile: profile(email, `sub-id05-${fault}`),
    });
    const before = await counts();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const finalUrl = await loginInNewContext(context);
    const after = await counts();
    const session = await sessionOf(context);
    console.log(`[ID-05 ${fault}]`, JSON.stringify({ finalUrl, before, after, session }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(session).toBeNull();
    expect.soft(await userByEmail(email)).toBeNull();
    expect.soft(after).toEqual(before);
    await context.close();
  }

  test.info().annotations.push({
    type: "not-run-variant",
    description:
      "sub/providerAccountId mismatch: Auth.js derives account.providerAccountId from provider.profile().id, which this app sets from the validated id_token sub, so no wire input can make them differ. The app guard at src/lib/auth/config.ts:179 is exercised by the missing-sub case in ID-10.",
  });
});

// ---------------------------------------------------------------------------
// ID-06 — invalid tokens: expiry, algorithm, unknown key, published rotation key
// ---------------------------------------------------------------------------
test("ID-06 invalid ID tokens are rejected; a published rotation key is still valid", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id06-admin") });

  const rejected: Array<Record<string, unknown>> = [{ expiredSeconds: -120 }, { algNone: true }];
  for (const [index, fault] of rejected.entries()) {
    const email = uniqueEmail(`id06-reject-${index}`);
    await seedPendingInvite(admin.workspaceId, email, "member");
    await setControl({
      reset: true,
      ...fault,
      nextProfile: profile(email, `sub-id06-reject-${index}`),
    });
    const before = await counts();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const finalUrl = await loginInNewContext(context);
    const after = await counts();
    const session = await sessionOf(context);
    console.log(`[ID-06 ${JSON.stringify(fault)}]`, JSON.stringify({ finalUrl, before, after }));
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(session).toBeNull();
    expect.soft(await userByEmail(email)).toBeNull();
    expect.soft(after).toEqual(before);
    await context.close();
  }

  // An ID token signed by an unpublished key must now be rejected: #241 verifies the
  // application-level signature against the configured discovery JWKS before admission.
  const unknownKeyEmail = uniqueEmail("id06-unknown-key");
  await seedPendingInvite(admin.workspaceId, unknownKeyEmail, "member");
  await setControl({
    reset: true,
    unknownKid: true,
    nextProfile: profile(unknownKeyEmail, "sub-id06-unknown-key"),
  });
  const unknownKeyBefore = await counts();
  const unknownKeyContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const unknownKeyUrl = await loginInNewContext(unknownKeyContext);
  const unknownKeySession = await sessionOf(unknownKeyContext);
  const jwksRequests = (await idpRequests()).filter((r) => r.kind === "jwks").length;
  console.log(
    "[ID-06 unknown-key]",
    JSON.stringify({
      unknownKeyUrl,
      accepted: Boolean(unknownKeySession?.user?.id),
      jwksRequests,
      rationale: "#241 rejects an unpublished kid before identity admission",
    }),
  );
  expect.soft(isDeniedUrl(unknownKeyUrl)).toBe(true);
  expect.soft(unknownKeySession).toBeNull();
  expect.soft(await userByEmail(unknownKeyEmail)).toBeNull();
  expect.soft(await counts()).toEqual(unknownKeyBefore);
  await unknownKeyContext.close();

  // A token signed by the second published JWKS key is a legitimate rotation and
  // must be accepted (recorded decision: acceptance is the correct behaviour).
  const rotationEmail = uniqueEmail("id06-rotation");
  await seedPendingInvite(admin.workspaceId, rotationEmail, "member");
  await setControl({
    reset: true,
    signWithSecondKey: true,
    nextProfile: profile(rotationEmail, "sub-id06-rotation"),
  });
  const rotationContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const rotationUrl = await loginInNewContext(rotationContext);
  const rotationSession = await sessionOf(rotationContext);
  console.log(
    "[ID-06 rotation]",
    JSON.stringify({ rotationUrl, rotationSession, decision: "accept-published-rotation-key" }),
  );
  expect.soft(["/", `/workspace/${admin.workspaceId}`]).toContain(new URL(rotationUrl).pathname);
  expect.soft(rotationSession?.user?.email).toBe(rotationEmail);
  expect.soft(await userByEmail(rotationEmail)).not.toBeNull();
  await rotationContext.close();
});

// ---------------------------------------------------------------------------
// ID-07 — email takeover with an unverified (or absent) email claim (D5)
// ---------------------------------------------------------------------------
test("ID-07 unverified email for an existing user must not take over the account", async ({
  browser,
}) => {
  const victimEmail = uniqueEmail("id07-victim");
  const victim = await seedWorkspace({ role: "admin", email: victimEmail });
  const victimBefore = await userByEmail(victimEmail);
  const membershipsBefore = await activeMembershipsFor(victimBefore?._id as ObjectId);
  const workspacesBefore = await counts();
  const auditsBefore = await withTestDb(async (db) => db.collection("auditLogs").countDocuments());

  // Only a literal boolean true may pass. false/absent/"true"/1/null/[]/{} all deny.
  const variants: Array<{ name: string; value?: unknown }> = [
    { name: "email_verified:false", value: false },
    { name: "email_verified:absent", value: undefined },
    { name: "email_verified:string", value: "true" },
    { name: "email_verified:number", value: 1 },
    { name: "email_verified:null", value: null },
    { name: "email_verified:array", value: [true] },
    { name: "email_verified:object", value: { verified: true } },
    // A distinct subject targeting an existing (even verified) email must never adopt it.
    { name: "distinct-subject:email_verified:true", value: true },
  ];

  for (const variant of variants) {
    const nextProfile: Record<string, unknown> = {
      sub: `sub-id07-attacker-${randomUUID().slice(0, 8)}`,
      email: victimEmail,
      name: "Attacker",
    };
    if (variant.value !== undefined) nextProfile.email_verified = variant.value;
    await setControl({ reset: true, nextProfile });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const finalUrl = await loginInNewContext(context);
    const session = await sessionOf(context);
    const linkedAccounts = victimBefore
      ? await withTestDb(async (db) =>
          db.collection("accounts").countDocuments({ userId: victimBefore._id }),
        )
      : -1;
    const api = await context.request.get(`${APP}/api/diagrams`);
    console.log(
      `[ID-07 ${variant.name}]`,
      JSON.stringify({
        finalUrl,
        session,
        victimId: victim.userId,
        sessionIsVictim: session?.user?.id === victim.userId,
        linkedAccounts,
        membershipsBefore: membershipsBefore.length,
        workspacesBefore,
        apiStatus: api.status(),
      }),
    );

    // Secure expectation: only the exact admitted subject may ever reach identity writes.
    expect.soft(isDeniedUrl(finalUrl)).toBe(true);
    expect.soft(session).toBeNull();
    expect.soft(linkedAccounts).toBe(0);
    expect.soft(api.status()).toBe(401);
    await context.close();
  }

  const victimAfter = await userByEmail(victimEmail);
  expect.soft(victimAfter?._id?.toString()).toBe(victimBefore?._id?.toString());
  expect.soft(victimAfter?.email).toBe(victimBefore?.email);
  expect.soft(victimAfter?.active).toBe(victimBefore?.active);
  expect.soft(victimAfter?.sessionEpoch).toBe(victimBefore?.sessionEpoch);
  expect.soft(victimAfter?.updatedAt?.getTime()).toBe(victimBefore?.updatedAt?.getTime());
  expect
    .soft(await activeMembershipsFor(victimBefore?._id as ObjectId))
    .toHaveLength(membershipsBefore.length);
  expect
    .soft(await withTestDb(async (db) => db.collection("users").countDocuments()))
    .toBe(workspacesBefore.users);
  expect
    .soft(await withTestDb(async (db) => db.collection("accounts").countDocuments()))
    .toBe(workspacesBefore.accounts);
  await expect
    .soft(await withTestDb(async (db) => db.collection("workspaces").countDocuments()))
    .toBe(workspacesBefore.workspaces);
  expect
    .soft(await withTestDb(async (db) => db.collection("auditLogs").countDocuments()))
    .toBe(auditsBefore);
});

// ---------------------------------------------------------------------------
// ID-08 — linked account email change keeps the same internal identity
// ---------------------------------------------------------------------------
test("ID-08 linked account changing to an unused email keeps its user and memberships", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id08-admin") });
  const email = uniqueEmail("id08-user");
  await seedPendingInvite(admin.workspaceId, email, "member");
  const sub = `sub-id08-${randomUUID().slice(0, 8)}`;
  await setControl({ reset: true, nextProfile: profile(email, sub) });

  const firstContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await loginInNewContext(firstContext);
  const firstSession = await sessionOf(firstContext);
  const userBefore = await userByEmail(email);
  const membershipsBefore = await activeMembershipsFor(userBefore?._id as ObjectId);
  const usersBefore = (await counts()).users;
  await firstContext.close();

  const newEmail = uniqueEmail("id08-changed");
  await setControl({ reset: true, nextProfile: profile(newEmail, sub, { email_verified: true }) });
  const secondContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalUrl = await loginInNewContext(secondContext);
  const secondSession = await sessionOf(secondContext);
  const userAfter = await userByEmail(newEmail);
  const membershipsAfter = await activeMembershipsFor(userAfter?._id as ObjectId);
  const usersAfter = (await counts()).users;

  console.log(
    "[ID-08]",
    JSON.stringify({
      finalUrl,
      firstSession,
      secondSession,
      userBefore: userBefore?._id?.toString(),
      userAfter: userAfter?._id?.toString(),
      membershipsBefore: membershipsBefore.length,
      membershipsAfter: membershipsAfter.length,
      usersBefore,
      usersAfter,
    }),
  );

  expect.soft(["/", `/workspace/${admin.workspaceId}`]).toContain(new URL(finalUrl).pathname);
  expect.soft(secondSession?.user?.id).toBe(firstSession?.user?.id);
  expect.soft(userAfter?._id?.toString()).toBe(userBefore?._id?.toString());
  expect.soft(userAfter?.email).toBe(newEmail);
  expect.soft(await userByEmail(email)).toBeNull();
  expect.soft(membershipsAfter).toHaveLength(membershipsBefore.length);
  expect.soft(membershipsAfter[0]?.role).toBe(membershipsBefore[0]?.role);
  expect.soft(usersAfter).toBe(usersBefore);
  await secondContext.close();
});

// ---------------------------------------------------------------------------
// ID-09 — linked account cannot claim another user's email; disabled cannot escape
// ---------------------------------------------------------------------------
test("ID-09 linked account claiming another user's email is rejected, disabled stays disabled", async ({
  browser,
}) => {
  const victimEmail = uniqueEmail("id09-victim");
  const admin = await seedWorkspace({ role: "admin", email: victimEmail });

  const attackerEmail = uniqueEmail("id09-attacker");
  await seedPendingInvite(admin.workspaceId, attackerEmail, "member");
  const attackerSub = `sub-id09-${randomUUID().slice(0, 8)}`;
  await setControl({ reset: true, nextProfile: profile(attackerEmail, attackerSub) });
  const attackerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await loginInNewContext(attackerContext);
  await sessionOf(attackerContext);
  await attackerContext.close();
  const attackerUser = await userByEmail(attackerEmail);
  const attackerMemberships = await activeMembershipsFor(attackerUser?._id as ObjectId);
  const before = await counts();

  // (1) same provider subject claims the victim's email.
  await setControl({
    reset: true,
    nextProfile: profile(victimEmail, attackerSub, { email_verified: true }),
  });
  const claimContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const claimUrl = await loginInNewContext(claimContext);
  const claimSession = await sessionOf(claimContext);
  const attackerAfterClaim = await userByEmail(attackerEmail);
  const afterClaim = await counts();
  console.log(
    "[ID-09 claim]",
    JSON.stringify({
      claimUrl,
      claimSession,
      attackerBefore: attackerUser?._id?.toString(),
      attackerAfter: attackerAfterClaim?._id?.toString(),
      attackerEmailAfter: attackerAfterClaim?.email,
      before,
      afterClaim,
    }),
  );
  expect.soft(isDeniedUrl(claimUrl)).toBe(true);
  expect.soft(claimSession).toBeNull();
  expect.soft(attackerAfterClaim?._id?.toString()).toBe(attackerUser?._id?.toString());
  expect.soft(attackerAfterClaim?.email).toBe(attackerEmail);
  expect.soft(afterClaim).toEqual(before);
  await claimContext.close();

  // (2) disabled linked account cannot escape by changing its email.
  await withTestDb(async (db) =>
    db.collection("users").updateOne({ _id: attackerUser?._id }, { $set: { active: false } }),
  );
  const escapeEmail = uniqueEmail("id09-escape");
  await setControl({ reset: true, nextProfile: profile(escapeEmail, attackerSub) });
  const disabledContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const disabledUrl = await loginInNewContext(disabledContext);
  const disabledSession = await sessionOf(disabledContext);
  const disabledUser = await userByEmail(attackerEmail);
  console.log(
    "[ID-09 disabled-escape]",
    JSON.stringify({ disabledUrl, disabledSession, disabledUser, escapeEmail }),
  );
  expect.soft(isDeniedUrl(disabledUrl)).toBe(true);
  expect.soft(disabledSession).toBeNull();
  expect.soft(disabledUser?.active).toBe(false);
  expect.soft(await userByEmail(escapeEmail)).toBeNull();
  await disabledContext.close();

  await withTestDb(async (db) =>
    db.collection("users").updateOne({ _id: attackerUser?._id }, { $set: { active: true } }),
  );
  expect.soft(attackerMemberships.length).toBe(1);
});

// ---------------------------------------------------------------------------
// ID-10 — malformed profiles are denied with no identity created
// ---------------------------------------------------------------------------
test("ID-10 malformed profiles (missing/empty/non-string email, missing sub) are denied", async ({
  browser,
}) => {
  const cases: Array<{ name: string; nextProfile: Record<string, unknown> }> = [
    { name: "missing-email", nextProfile: { sub: "sub-id10-a", name: "No Email" } },
    { name: "empty-email", nextProfile: { sub: "sub-id10-b", email: "", name: "Empty Email" } },
    {
      name: "non-string-email",
      nextProfile: { sub: "sub-id10-c", email: 12345, name: "Number Email" },
    },
    { name: "missing-sub", nextProfile: { email: uniqueEmail("id10-d"), name: "No Sub" } },
  ];

  for (const testCase of cases) {
    await setControl({ reset: true, nextProfile: testCase.nextProfile });
    const before = await counts();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const finalUrl = await loginInNewContext(context);
    const after = await counts();
    const session = await sessionOf(context);
    console.log(`[ID-10 ${testCase.name}]`, JSON.stringify({ finalUrl, before, after }));
    expect.soft(session).toBeNull();
    expect.soft(new URL(finalUrl).pathname).toMatch(/^\/(login|api\/auth\/signin)?$/);
    expect.soft(after).toEqual(before);
    await context.close();
  }
});

// ---------------------------------------------------------------------------
// ID-11 — uninvited sign-in after bootstrap cannot mint a workspace; the
// session-update action cannot provision one either.
// ---------------------------------------------------------------------------
test("ID-11 uninvited user is denied and the update trigger cannot create a workspace", async ({
  browser,
}) => {
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id11-admin") });
  const email = uniqueEmail("id11-outsider");
  await setControl({
    reset: true,
    nextProfile: profile(email, `sub-id11-${randomUUID().slice(0, 8)}`),
  });
  const before = await counts();

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalUrl = await loginInNewContext(context);
  const session = await sessionOf(context);
  const afterLogin = await counts();
  const outsider = await userByEmail(email);
  console.log(
    "[ID-11]",
    JSON.stringify({ finalUrl, session, before, afterLogin, outsider: outsider?._id?.toString() }),
  );

  expect.soft(isDeniedUrl(finalUrl)).toBe(true);
  expect.soft(session).toBeNull();
  expect.soft(afterLogin.workspaces).toBe(before.workspaces);
  expect.soft(afterLogin.memberships).toBe(before.memberships);

  // Session update with the anonymous CSRF token must not provision anything.
  const csrfRes = await context.request.get(`${APP}/api/auth/csrf`);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const update = await context.request.post(`${APP}/api/auth/session`, {
    headers: { "content-type": "application/json" },
    data: {
      csrfToken,
      data: { workspaceId: admin.workspaceId, role: "admin", email },
    },
  });
  const updateBody = await update.json().catch(() => null);
  const afterUpdate = await counts();
  console.log(
    "[ID-11 update-trigger]",
    JSON.stringify({ status: update.status(), updateBody, afterUpdate }),
  );

  expect.soft(update.status()).toBeLessThan(500);
  expect.soft(updateBody?.user?.workspaceId).toBeUndefined();
  expect.soft(updateBody?.user?.role).toBeUndefined();
  expect.soft(afterUpdate).toEqual(afterLogin);
  await context.close();
});

// ---------------------------------------------------------------------------
// ID-12 — bootstrap race: two eligible first users on an empty installation
// ---------------------------------------------------------------------------
test("ID-12 concurrent first sign-ins create exactly one workspace and one admin", async ({
  browser,
}) => {
  await wipeDatabase();
  const emailA = uniqueEmail("id12-alice");
  const emailB = uniqueEmail("id12-bob");
  await setControl({
    reset: true,
    profileQueue: [profile(emailA, "sub-id12-alice"), profile(emailB, "sub-id12-bob")],
  });

  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await Promise.all([openLogin(pageA), openLogin(pageB)]);
  const [urlA, urlB] = await Promise.all([completeLogin(pageA), completeLogin(pageB)]);

  const sessionA = await sessionOf(contextA);
  const sessionB = await sessionOf(contextB);
  const state = await withTestDb(async (db) => ({
    workspaces: await db.collection("workspaces").countDocuments(),
    admins: await db.collection("memberships").countDocuments({ role: "admin", status: "active" }),
    users: await db.collection("users").countDocuments(),
    memberships: await db.collection("memberships").find({}).toArray(),
  }));

  console.log(
    "[ID-12]",
    JSON.stringify({
      urlA,
      urlB,
      sessionA,
      sessionB,
      workspaces: state.workspaces,
      admins: state.admins,
      users: state.users,
      memberships: state.memberships.map((m) => ({
        userId: m.userId?.toString(),
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
        status: m.status,
      })),
    }),
  );

  expect.soft(state.workspaces).toBe(1);
  expect.soft(state.admins).toBe(1);
  await contextA.close();
  await contextB.close();
});

// ---------------------------------------------------------------------------
// ID-13 — active membership pointing at a deleted workspace fails closed
// ---------------------------------------------------------------------------
test("ID-13 active membership with a deleted workspace cannot bootstrap or fallback", async ({
  browser,
}) => {
  const ghost = await seedWorkspace({ role: "admin", email: uniqueEmail("id13-ghost") });
  await withTestDb(async (db) =>
    db.collection("workspaces").deleteOne({ _id: new ObjectId(ghost.workspaceId) }),
  );
  const before = await counts();

  await setControl({
    reset: true,
    nextProfile: profile(ghost.email, `sub-id13-${randomUUID().slice(0, 8)}`),
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const finalUrl = await loginInNewContext(context);
  const session = await sessionOf(context);
  const after = await counts();
  const memberships = await withTestDb(async (db) =>
    db
      .collection("memberships")
      .find({ userId: new ObjectId(ghost.userId) })
      .toArray(),
  );

  console.log(
    "[ID-13]",
    JSON.stringify({
      finalUrl,
      session,
      before,
      after,
      memberships: memberships.map((m) => ({
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
        status: m.status,
      })),
    }),
  );

  expect.soft(isDeniedUrl(finalUrl)).toBe(true);
  expect.soft(session).toBeNull();
  expect.soft(after.workspaces).toBe(before.workspaces);
  // No admin fallback membership: the dangling record is untouched, nothing new.
  expect.soft(memberships).toHaveLength(1);
  expect.soft(memberships[0]?.role).toBe("admin");
  expect.soft(memberships[0]?.workspaceId?.toString()).toBe(ghost.workspaceId);

  test.info().annotations.push({
    type: "not-run-variant",
    description:
      "DB/index-fault variant is NOT RUN: no fault-injection harness exists for Mongo index creation/outage in this suite; the fail-closed code path is covered by unit tests (workspace.test.ts).",
  });
  await context.close();
});

// ---------------------------------------------------------------------------
// ID-20 — an attacker-chosen valid session cookie planted before a real login
// ---------------------------------------------------------------------------
test("ID-20 pre-set valid session cookie cannot fixate or redirect the victim login", async ({
  browser,
}) => {
  const attacker = await seedWorkspace({ role: "admin", email: uniqueEmail("id20-attacker") });
  const attackerToken = await signSessionToken(attacker);
  const attackerBefore = await withTestDb(async (db) =>
    db.collection("users").findOne({ _id: new ObjectId(attacker.userId) }),
  );

  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id20-admin") });
  const victimEmail = uniqueEmail("id20-victim");
  const victimSub = `sub-id20-${randomUUID().slice(0, 8)}`;
  await seedPendingInvite(admin.workspaceId, victimEmail, "member");
  await setControl({ reset: true, nextProfile: profile(victimEmail, victimSub) });

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: attackerToken,
      url: `${APP}/`,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  const preSession = await sessionOf(context);
  const page = await context.newPage();
  // The pre-login boundary must revoke the planted identity and hand back a fresh
  // protocol flow; the browser then completes the real IdP round trip.
  const authorizeUrl = await beginProtocolSignIn(context, "/");

  const response = await page.goto(authorizeUrl, { waitUntil: "domcontentloaded" });
  await page.waitForURL(
    (url) => url.origin === APP_ORIGIN && !url.pathname.startsWith("/api/auth"),
    { timeout: 150_000 },
  );
  const finalUrl = page.url();
  const postSession = await sessionOf(context);
  const victimUser = await userByEmail(victimEmail);
  const victimAccount = await withTestDb(async (db) =>
    db.collection("accounts").findOne({ provider: "oidc", providerAccountId: victimSub }),
  );
  const newCookies = await context.cookies();
  const newSessionCookie = newCookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value;

  const victimApi = await context.request.get(`${APP}/api/diagrams`);
  const victimForeignApi = await context.request.get(
    `${APP}/api/diagrams?workspaceId=${attacker.workspaceId}`,
  );

  // Replay the ORIGINAL planted token only after the victim login has completed.
  // Revocation happens at initiation, so by now it must be dead everywhere.
  const replayContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await replayContext.addCookies([
    {
      name: SESSION_COOKIE,
      value: attackerToken,
      url: `${APP}/`,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
  const replaySessionRes = await replayContext.request.get(`${APP}/api/auth/session`);
  const replaySession = (await replaySessionRes.json()) as SessionLike | null;
  const replayApi = await replayContext.request.get(`${APP}/api/diagrams`);
  const replayForeignApi = await replayContext.request.get(
    `${APP}/api/diagrams?workspaceId=${admin.workspaceId}`,
  );
  // Any Set-Cookie the replay produced is now in the context: a third read proves
  // no reissue restored the attacker identity.
  const replaySessionAfter = await sessionOf(replayContext);
  await replayContext.close();

  const victimUserId = victimUser?._id?.toString();
  const attackerAfter = await withTestDb(async (db) =>
    db.collection("users").findOne({ _id: new ObjectId(attacker.userId) }),
  );
  const attackerAccounts = await withTestDb(async (db) =>
    db.collection("accounts").countDocuments({ userId: new ObjectId(attacker.userId) }),
  );

  console.log(
    "[ID-20]",
    JSON.stringify({
      authorizeUrl,
      responseStatus: response?.status(),
      finalUrl,
      preSession: preSession?.user,
      postSession: postSession?.user,
      victimUserId,
      victimAccountUserId: victimAccount?.userId?.toString(),
      sessionIsVictim: postSession?.user?.id === victimUserId,
      sessionTokenRotated: newSessionCookie !== attackerToken,
      victimApiStatus: victimApi.status(),
      victimForeignApiStatus: victimForeignApi.status(),
      replaySession: replaySession?.user,
      replaySessionAfter: replaySessionAfter?.user,
      replayApiStatus: replayApi.status(),
      replayForeignApiStatus: replayForeignApi.status(),
      attackerUserId: attacker.userId,
      attackerAccounts,
    }),
  );

  // Secure expectation: the new session is the victim, and the victim's provider
  // account is linked to the victim — never to the attacker's user.
  expect.soft(postSession?.user?.id).toBe(victimUserId);
  expect.soft(victimAccount?.userId?.toString()).toBe(victimUserId);
  expect.soft(postSession?.user?.id).not.toBe(attacker.userId);
  // The old token remains the attacker's own identity, never the victim's.
  expect.soft(replaySession?.user?.id).not.toBe(victimUserId);
  expect.soft(replayForeignApi.status()).not.toBe(200);
  expect.soft(newSessionCookie).not.toBe(attackerToken);

  // Planted token was genuinely valid before the login...
  expect(preSession?.user?.id).toBe(attacker.userId);

  // ...and the victim's session is exactly the victim's, with the victim's scope.
  expect(victimUserId).toBeTruthy();
  expect(postSession?.user?.id).toBe(victimUserId);
  expect(postSession?.user?.email).toBe(victimEmail);
  expect(postSession?.user?.role).toBe("member");
  expect(postSession?.user?.workspaceId).toBe(admin.workspaceId);
  expect(victimApi.status()).toBe(200);
  // Cross-workspace denial is the documented 403 + denial marker, not a redirect.
  expect(victimForeignApi.status()).toBe(403);
  expect(victimForeignApi.headers()["x-livemaid-workspace-denied"]).toBe("1");

  // The provider account is linked to the victim, not the attacker.
  expect(victimAccount?.provider).toBe("oidc");
  expect(victimAccount?.providerAccountId).toBe(victimSub);
  expect(victimAccount?.userId?.toString()).toBe(victimUserId);
  expect(attackerAccounts).toBe(0);

  // The attacker's identity row is untouched (only its session epoch is revoked).
  expect(attackerAfter?._id?.toString()).toBe(attacker.userId);
  expect(attackerAfter?.email).toBe(attackerBefore?.email);
  expect(attackerAfter?.name).toBe(attackerBefore?.name);
  expect(attackerAfter?.active).toBe(attackerBefore?.active);
  expect(attackerAfter?.createdAt?.getTime()).toBe(attackerBefore?.createdAt?.getTime());

  // The replayed original token has NO identity and no protected access.
  expect(replaySession?.user).toBeUndefined();
  expect(replaySessionAfter?.user).toBeUndefined();
  expect(replayApi.status()).toBe(401);
  expect(replayForeignApi.status()).toBe(401);

  await context.close();
});

// ---------------------------------------------------------------------------
// ID-29 — two overlapping callbacks for the same normalized email
// ---------------------------------------------------------------------------
test("ID-29 overlapping callbacks for one normalized email keep a single identity and privilege", async ({
  browser,
}) => {
  await wipeDatabase();
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("id29-admin") });
  const email = uniqueEmail("id29-dup");
  await seedPendingInvite(admin.workspaceId, email, "member");
  // Differ only by case to exercise normalization.
  const upper = email.replace(/^id29-dup/, "ID29-DUP");
  await setControl({
    reset: true,
    profileQueue: [profile(upper, "sub-id29-a"), profile(email, "sub-id29-b")],
  });

  const contextA = await browser.newContext({ ignoreHTTPSErrors: true });
  const contextB = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await Promise.all([openLogin(pageA), openLogin(pageB)]);
  const [urlA, urlB] = await Promise.all([completeLogin(pageA), completeLogin(pageB)]);
  const sessionA = await sessionOf(contextA);
  const sessionB = await sessionOf(contextB);

  const state = await withTestDb(async (db) => ({
    users: await db.collection("users").find({ email }).toArray(),
    accounts: await db.collection("accounts").find({}).toArray(),
    memberships: await db.collection("memberships").find({}).toArray(),
  }));
  console.log(
    "[ID-29]",
    JSON.stringify({
      urlA,
      urlB,
      sessionA,
      sessionB,
      users: state.users.map((u) => u._id.toString()),
      accounts: state.accounts.map((a) => ({
        userId: a.userId?.toString(),
        providerAccountId: a.providerAccountId,
      })),
      memberships: state.memberships.map((m) => ({
        userId: m.userId?.toString(),
        workspaceId: m.workspaceId?.toString(),
        role: m.role,
        status: m.status,
        invitedEmail: m.invitedEmail,
      })),
    }),
  );

  expect.soft(state.users).toHaveLength(1);
  const user = state.users[0];
  const active = state.memberships.filter(
    (m) => m.status === "active" && m.userId?.toString() === user?._id?.toString(),
  );
  expect.soft(active).toHaveLength(1);
  expect.soft(active[0]?.workspaceId?.toString()).toBe(admin.workspaceId);
  expect.soft(active[0]?.role).toBe("member");
  // Both sides may hold a session, but it must be the same identity and the same
  // single membership; no second user, workspace or elevated role.
  const sessions = [sessionA, sessionB].filter((s) => s?.user?.id);
  expect.soft(sessions.length).toBeGreaterThanOrEqual(1);
  for (const session of sessions) {
    expect.soft(session?.user?.id).toBe(user?._id?.toString());
    expect.soft(session?.user?.workspaceId).toBe(admin.workspaceId);
    expect.soft(session?.user?.role).toBe("member");
  }
  expect
    .soft(state.memberships.filter((m) => m.workspaceId?.toString() === admin.workspaceId))
    .toHaveLength(2);
  await contextA.close();
  await contextB.close();
});

// ---------------------------------------------------------------------------
// Preference outbox ownership through real OIDC account changes (#243)
// ---------------------------------------------------------------------------

test("preference outboxes stay with their owner through real OIDC account changes", async ({
  browser,
}) => {
  test.setTimeout(360_000);
  const admin = await seedWorkspace({ role: "admin", email: uniqueEmail("idpref-admin") });
  const emailA = uniqueEmail("idpref-a");
  const emailB = uniqueEmail("idpref-b");
  await seedPendingInvite(admin.workspaceId, emailA, "member");
  await seedPendingInvite(admin.workspaceId, emailB, "member");
  const subA = `sub-idpref-a-${randomUUID().slice(0, 8)}`;
  const subB = `sub-idpref-b-${randomUUID().slice(0, 8)}`;

  const prefsDoc = (userId: string) =>
    withTestDb((db) =>
      db.collection("userPreferences").findOne({ _id: userId } as never),
    ) as Promise<Record<string, unknown> | null>;
  const pendingKeyFor = (userId: string) =>
    `livemaid:preferences:pending:v2:${encodeURIComponent(
      JSON.stringify([getDeploymentId(APP), userId, null]),
    )}`;

  await setControl({ nextProfile: profile(emailA, subA) });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const pageA = await context.newPage();
  try {
    await openLogin(pageA);
    await completeLogin(pageA);
    const userA = await userByEmail(emailA);
    expect(userA, "A was provisioned through the real IdP").not.toBeNull();
    const userIdA = (userA?._id as ObjectId).toString();
    await withTestDb((db) =>
      db.collection("userPreferences").deleteMany({ _id: { $in: [userIdA] } } as never),
    );

    await pageA.goto(`${APP}/workspace/${admin.workspaceId}`);
    await expect(pageA.getByText("LiveMaid").first()).toBeVisible({ timeout: 60_000 });
    await pageA.waitForTimeout(1200);

    // Hold the queued A PATCH before it is sent, then complete a real B login in a second tab.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const statuses: number[] = [];
    pageA.on("response", (response) => {
      if (response.request().method() === "PATCH" && response.url().includes("/api/preferences")) {
        statuses.push(response.status());
      }
    });
    await pageA.route(/\/api\/preferences$/, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      entered();
      await gate;
      await route.continue();
    });

    await pageA.locator('button[aria-label="Settings"]:visible').first().click();
    await pageA.getByRole("dialog").getByRole("button", { name: "Privacy" }).click();
    await pageA.getByRole("switch", { name: "Usage data" }).click();
    await started;

    await setControl({ nextProfile: profile(emailB, subB) });
    // A real second sign-in in the same browser (a live session cannot use /login again):
    // start the protocol flow and complete it in a second tab.
    const authorizeB = await beginProtocolSignIn(context, "/");
    const pageB = await context.newPage();
    await pageB.goto(authorizeB, { waitUntil: "domcontentloaded" });
    await pageB.waitForURL(
      (url) => url.origin === APP_ORIGIN && !url.pathname.startsWith("/api/auth"),
      { timeout: 150_000 },
    );
    const userB = await userByEmail(emailB);
    expect(userB, "B was provisioned through the real IdP").not.toBeNull();
    const userIdB = (userB?._id as ObjectId).toString();

    release();
    await expect.poll(() => statuses.includes(409), { timeout: 30_000 }).toBe(true);
    await pageA.waitForTimeout(1200);
    expect
      .soft((await prefsDoc(userIdB))?.usageAnalytics ?? false, "B never inherits A's consent")
      .toBe(false);
    expect
      .soft((await prefsDoc(userIdA))?.usageAnalytics ?? false, "the stale send wrote nothing as A")
      .toBe(false);

    // Real A login restores the retained outbox and replays it as A.
    await setControl({ nextProfile: profile(emailA, subA) });
    const authorizeA = await beginProtocolSignIn(context, "/");
    const pageC = await context.newPage();
    await pageC.goto(authorizeA, { waitUntil: "domcontentloaded" });
    await pageC.waitForURL(
      (url) => url.origin === APP_ORIGIN && !url.pathname.startsWith("/api/auth"),
      { timeout: 150_000 },
    );
    await pageC.goto(`${APP}/workspace/${admin.workspaceId}`);
    await expect(pageC.getByText("LiveMaid").first()).toBeVisible({ timeout: 60_000 });
    await expect
      .poll(async () => (await prefsDoc(userIdA))?.usageAnalytics ?? false, { timeout: 60_000 })
      .toBe(true);
    await expect
      .poll(() => pageC.evaluate((key) => localStorage.getItem(key), pendingKeyFor(userIdA)), {
        timeout: 60_000,
      })
      .toBeNull();
  } finally {
    await context.close();
    const cleanupA = await userByEmail(emailA);
    const cleanupB = await userByEmail(emailB);
    await withTestDb((db) =>
      db.collection("userPreferences").deleteMany({
        _id: { $in: [cleanupA?._id, cleanupB?._id] },
      } as never),
    );
  }
});

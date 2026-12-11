import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { seedPendingInvite, seedWorkspace, withTestDb } from "./security-fixtures";

const APP = process.env.PLAYWRIGHT_OIDC_BASE_URL as string;
const IDP = process.env.FAKE_OIDC_URL as string;
const LOGIN = /sign in with sso/i;

type IdpRequest = {
  kind: string;
  params: Record<string, string>;
  redirect?: string;
  authMethod?: string;
};

async function requests(): Promise<IdpRequest[]> {
  const response = await fetch(`${IDP}/__requests`);
  expect(response.ok).toBe(true);
  return ((await response.json()) as { requests: IdpRequest[] }).requests;
}

async function prepare() {
  const id = randomUUID();
  const admin = await seedWorkspace({ role: "admin", email: `popup-admin-${id}@example.test` });
  const email = `popup-member-${id}@example.test`;
  const sub = `popup-${id}`;
  await seedPendingInvite(admin.workspaceId, email);
  const response = await fetch(`${IDP}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      reset: true,
      holdAuthorize: true,
      nextProfile: { sub, email, email_verified: true, name: "Popup test member" },
    }),
  });
  expect(response.ok).toBe(true);
  return {
    email,
    sub,
    workspaceId: admin.workspaceId,
    destination: `/workspace/${admin.workspaceId}/settings`,
  };
}

async function screenshot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true });
}

async function openLogin(page: Page, destination: string) {
  // Avoid the existing cold-context parallel CSRF-cookie rotation race.
  expect((await page.context().request.get(`${APP}/api/auth/csrf`)).ok()).toBe(true);
  await page.goto(`${APP}/login?redirect=${encodeURIComponent(destination)}`);
  await expect(page.getByRole("button", { name: LOGIN })).toBeVisible();
  await screenshot(page, "login");
}

async function anonymous(context: BrowserContext) {
  const response = await context.request.get(`${APP}/api/auth/session`);
  expect(response.status()).toBe(200);
  expect(await response.json()).toBeNull();
  expect((await context.request.get(`${APP}/api/diagrams`)).status()).toBe(401);
  expect((await context.cookies()).some((cookie) => cookie.name.includes(".session-token"))).toBe(
    false,
  );
}

async function heldPopup(page: Page, { waiting = true }: { waiting?: boolean } = {}) {
  const created = page.context().waitForEvent("page", { timeout: 15_000 });
  await page.getByRole("button", { name: LOGIN }).click();
  const popup = await created;
  await expect(popup.getByText("authorized (held for test)")).toBeVisible({ timeout: 60_000 });
  expect(new URL(popup.url()).origin === new URL(IDP).origin).toBe(true);
  expect(await popup.evaluate(() => window.opener === null)).toBe(true);
  expect(new URL(page.url()).pathname).toBe("/login");
  if (waiting) {
    await expect(page.getByRole("button", { name: "Waiting for sign-in…" })).toBeDisabled();
    await expect(page.getByRole("main").getByRole("status")).toHaveText("Waiting for sign-in…");
  }
  await screenshot(popup, "idp-held");
  await screenshot(page, "original-waiting");
  return popup;
}

async function callback(): Promise<string> {
  const authorize = (await requests()).filter((entry) => entry.kind === "authorize").at(-1);
  if (!authorize?.redirect) throw new Error("Test IdP did not record a callback");
  return authorize.redirect;
}

async function complete(popup: Page, page: Page, destination: string) {
  const closed = popup.waitForEvent("close", { timeout: 60_000 });
  // The test-only IdP releases its genuine code/state, never a forged session.
  await popup.goto(await callback()).catch((error: unknown) => {
    if (!popup.isClosed()) throw error;
  });
  await closed;
  await expect(page).toHaveURL(`${APP}${destination}`, { timeout: 60_000 });
  await screenshot(page, "authenticated-destination");
}

async function admitted(context: BrowserContext, identity: Awaited<ReturnType<typeof prepare>>) {
  const response = await context.request.get(`${APP}/api/auth/session`);
  expect(response.status()).toBe(200);
  const session = await response.json();
  expect(session?.user?.email).toBe(identity.email);
  expect(session?.user?.workspaceId).toBe(identity.workspaceId);
  expect(session?.user?.role).toBe("member");
  expect((await context.request.get(`${APP}/api/diagrams`)).status()).toBe(200);
  const cookies = await context.cookies();
  const sessionCookie = cookies.find((cookie) => cookie.name.includes(".session-token"));
  expect(Boolean(sessionCookie)).toBe(true);
  expect(sessionCookie?.httpOnly).toBe(true);
  expect(cookies.some((cookie) => /\.(state|pkce\.code_verifier|nonce)$/.test(cookie.name))).toBe(
    false,
  );

  const entries = await requests();
  const authorize = entries.filter((entry) => entry.kind === "authorize").at(-1);
  const token = entries.filter((entry) => entry.kind === "token").at(-1);
  expect(authorize?.params.code_challenge_method).toBe("S256");
  expect(Boolean(authorize?.params.state)).toBe(true);
  expect(Boolean(authorize?.params.nonce)).toBe(true);
  expect(Boolean(token?.params.code_verifier)).toBe(true);
  expect(Boolean(token?.authMethod)).toBe(true);
  const challenge = createHash("sha256").update(token!.params.code_verifier).digest("base64url");
  expect(challenge === authorize?.params.code_challenge).toBe(true);
  const returnedState = new URL(authorize!.redirect!).searchParams.get("state");
  expect(returnedState === authorize?.params.state).toBe(true);
  expect(entries.filter((entry) => entry.kind === "token").length).toBe(1);

  const linked = await withTestDb(async (db) => {
    const user = await db.collection("users").findOne({ email: identity.email });
    return {
      user: Boolean(user),
      account: Boolean(
        await db
          .collection("accounts")
          .findOne({ provider: "oidc", providerAccountId: identity.sub, userId: user?._id }),
      ),
      membership: Boolean(
        await db
          .collection("memberships")
          .findOne({ userId: user?._id, status: "active", role: "member" }),
      ),
    };
  });
  expect(linked).toEqual({ user: true, account: true, membership: true });
}

test("real OIDC popup isolates the IdP, closes after admission, and restores the original safe destination", async ({
  page,
}) => {
  const identity = await prepare();
  await openLogin(page, identity.destination);
  const popup = await heldPopup(page);
  await anonymous(page.context());
  await complete(popup, page, identity.destination);
  expect(page.context().pages()).toHaveLength(1);
  await admitted(page.context(), identity);
});

test("blocked popup falls back to same-tab real OIDC and preserves the safe destination", async ({
  page,
}) => {
  const identity = await prepare();
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await openLogin(page, identity.destination);
  await page.getByRole("button", { name: LOGIN }).click();
  await expect(page.getByText("authorized (held for test)")).toBeVisible({ timeout: 60_000 });
  expect(new URL(page.url()).origin === new URL(IDP).origin).toBe(true);
  expect(page.context().pages()).toHaveLength(1);
  await anonymous(page.context());
  await screenshot(page, "blocked-popup-idp");
  await page.goto(await callback());
  await expect(page).toHaveURL(`${APP}${identity.destination}`, { timeout: 60_000 });
  await screenshot(page, "fallback-authenticated-destination");
  await admitted(page.context(), identity);
});

test("unavailable BroadcastChannel and localStorage fall back to same-tab real OIDC with the deep link", async ({
  page,
}) => {
  const identity = await prepare();
  await page.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Unavailable for test", "SecurityError");
      },
    });
  });
  await openLogin(page, identity.destination);
  await page.getByRole("button", { name: LOGIN }).click();
  await expect(page.getByText("authorized (held for test)")).toBeVisible({ timeout: 60_000 });
  expect(new URL(page.url()).origin === new URL(IDP).origin).toBe(true);
  expect(page.context().pages()).toHaveLength(1);
  await anonymous(page.context());
  await screenshot(page, "unavailable-hints-same-tab-idp");
  await page.goto(await callback());
  await expect(page).toHaveURL(`${APP}${identity.destination}`, { timeout: 60_000 });
  await screenshot(page, "unavailable-hints-authenticated-deep-link");
  await admitted(page.context(), identity);
});

test("COOP-severed provider window continues the original tab without allowing duplicate sign-in", async ({
  page,
}) => {
  const identity = await prepare();
  await page.addInitScript(() => {
    const open = window.open;
    window.open = (...args) => {
      const popup = open.apply(window, args);
      Object.defineProperty(window, "__oidcPopupHandle", { configurable: true, value: popup });
      return popup;
    };
  });
  await page.context().route(`${IDP}/authorize**`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "cross-origin-opener-policy": "same-origin" },
    });
  });
  await openLogin(page, identity.destination);
  const heldResponse = page.context().waitForEvent("response", {
    predicate: (response) =>
      new URL(response.url()).origin === new URL(IDP).origin &&
      new URL(response.url()).pathname === "/authorize",
  });
  const popup = await heldPopup(page, { waiting: false });
  expect((await heldResponse).headers()["cross-origin-opener-policy"]).toBe("same-origin");
  // COOP reports the old WindowProxy closed even though the provider page is alive, so the true
  // window state is unknowable here: report the cancellation and keep the attempt alive.
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { __oidcPopupHandle?: Window }).__oidcPopupHandle?.closed,
      ),
    )
    .toBe(true);
  expect(popup.isClosed()).toBe(false);
  await anonymous(page.context());
  await expect(page.getByRole("button", { name: /sign-in cancelled/i })).toBeDisabled();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(/cancelled/i);
  await expect(page.getByRole("button", { name: LOGIN })).toHaveCount(0);
  expect((await requests()).filter((entry) => entry.kind === "authorize")).toHaveLength(1);
  await screenshot(page, "coop-cancelled");
  // A genuine completion still wins over the notice.
  await complete(popup, page, identity.destination);
  await admitted(page.context(), identity);
});

test("closing the OIDC popup reports a cancellation and does not enable a competing attempt", async ({
  page,
}) => {
  const identity = await prepare();
  await openLogin(page, identity.destination);
  const popup = await heldPopup(page);
  await popup.close();
  await expect(page.getByRole("button", { name: /sign-in cancelled/i })).toBeDisabled();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    /authentication cancelled/i,
  );
  await expect(page.getByRole("button", { name: LOGIN })).toHaveCount(0);
  expect((await requests()).filter((entry) => entry.kind === "authorize")).toHaveLength(1);
  await screenshot(page, "closed-popup-cancelled");
});

test("spoofed popup completion hints cannot navigate without a real server session", async ({
  page,
}) => {
  const identity = await prepare();
  await openLogin(page, identity.destination);
  const signInRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/signin/oidc",
  );
  const popup = await heldPopup(page);
  const request = await signInRequest;
  const destination = new URLSearchParams(request.postData() ?? "").get("callbackUrl");
  const attempt = destination ? new URL(destination, APP).searchParams.get("attempt") : null;
  expect(Boolean(attempt && /^[0-9a-f]{32}$/.test(attempt))).toBe(true);
  await page.evaluate(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "livemaid:auth-popup",
        newValue: JSON.stringify({
          attempt: "00000000000000000000000000000000",
          outcome: "failed",
        }),
      }),
    );
  });
  await expect(page.getByRole("button", { name: /waiting for sign-in/i })).toBeDisabled();
  await expect(page.getByRole("button", { name: LOGIN })).toHaveCount(0);

  // Even an exact matching attempt is only a wake-up hint, never proof of identity.
  const verification = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/client-owner",
  );
  await page.evaluate((id) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://untrusted.example.test",
        data: { attempt: id, authenticated: true },
      }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "livemaid:auth-popup",
        newValue: JSON.stringify({ attempt: id, authenticated: true, owner: { role: "admin" } }),
      }),
    );
  }, attempt);
  const response = await verification;
  // Read only admission status; never print protocol values or session contents.
  expect(response.status()).toBe(401);
  await expect(
    page.getByRole("alert").filter({ hasText: /could not verify sign-in/i }),
  ).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");
  await anonymous(page.context());
  expect((await requests()).some((entry) => entry.kind === "token")).toBe(false);
  expect(
    await withTestDb((db) => db.collection("users").countDocuments({ email: identity.email })),
  ).toBe(0);
  await screenshot(page, "spoofed-hint-refused");

  // A subsequent real callback is still allowed to finish the original attempt.
  await complete(popup, page, identity.destination);
  await admitted(page.context(), identity);
});

test("denied admission uses the storage hint and permits a fresh real retry", async ({ page }) => {
  const identity = await prepare();
  const control = (verified: boolean) =>
    fetch(`${IDP}/__control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reset: true,
        holdAuthorize: true,
        nextProfile: {
          sub: identity.sub,
          email: identity.email,
          email_verified: verified,
          name: "Popup test member",
        },
      }),
    });
  expect((await control(false)).ok).toBe(true);
  await openLogin(page, identity.destination);
  const popup = await heldPopup(page);
  await popup.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined });
  });
  let accessDenied = false;
  page.context().on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname === "/login" && url.searchParams.get("error") === "AccessDenied")
      accessDenied = true;
  });
  const closed = popup.waitForEvent("close", { timeout: 60_000 });
  await popup.goto(await callback()).catch(() => {
    if (!popup.isClosed()) throw new Error("Denied callback navigation failed");
  });
  await closed;
  expect(accessDenied).toBe(true);
  await expect(page.getByRole("main").getByRole("alert")).toContainText(/denied.*invitation/i);
  await expect(page.getByRole("button", { name: LOGIN })).toBeEnabled();
  await anonymous(page.context());
  await screenshot(page, "admission-denied-retry");
  expect((await control(true)).ok).toBe(true);
  const retry = await heldPopup(page);
  await complete(retry, page, identity.destination);
  await admitted(page.context(), identity);
});

test("a denied popup with unavailable notifications stays open with recovery instructions", async ({
  page,
}) => {
  const identity = await prepare();
  await openLogin(page, identity.destination);
  const popup = await heldPopup(page);
  await popup.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { configurable: true, value: undefined });
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Unavailable for test", "SecurityError");
      },
    });
  });
  const target = new URL(await callback());
  target.searchParams.set("state", randomUUID());
  await popup.goto(target.toString());
  await expect(popup.getByText(/return to the original tab and reload/i)).toBeVisible();
  await expect(popup.getByRole("button", { name: LOGIN })).toHaveCount(0);
  expect(popup.isClosed()).toBe(false);
  await expect(page.getByRole("button", { name: /waiting for sign-in/i })).toBeDisabled();
  await expect(page.getByRole("button", { name: LOGIN })).toHaveCount(0);
  await screenshot(popup, "denial-notification-unavailable");
  await screenshot(page, "denial-original-still-waiting");
});

for (const fault of ["tampered state", "missing PKCE cookie"] as const) {
  test(`OIDC popup rejects ${fault} without a session and recovers from the original tab`, async ({
    page,
  }) => {
    const identity = await prepare();
    await openLogin(page, identity.destination);
    const popup = await heldPopup(page);
    const target = new URL(await callback());
    if (fault === "tampered state") target.searchParams.set("state", randomUUID());
    else await page.context().clearCookies({ name: /pkce/i });
    const closed = popup.waitForEvent("close", { timeout: 60_000 });
    await popup.goto(target.toString()).catch(() => {
      if (!popup.isClosed()) throw new Error("Denied callback navigation failed");
    });
    await closed;
    await expect(page.getByRole("main").getByRole("alert")).toContainText(/denied|failed/i);
    await expect(page.getByRole("main").getByRole("alert")).toContainText(/account|invitation/i);
    await anonymous(page.context());
    expect(new URL(page.url()).pathname).toBe("/login");
    expect((await requests()).some((entry) => entry.kind === "token")).toBe(false);
    expect(
      await withTestDb((db) => db.collection("users").countDocuments({ email: identity.email })),
    ).toBe(0);
    await screenshot(page, "original-denial-retry");
    await expect(page.getByRole("button", { name: LOGIN })).toBeEnabled();
    const retry = await heldPopup(page);
    await screenshot(retry, "retry-idp-held");
    await complete(retry, page, identity.destination);
    await admitted(page.context(), identity);
  });
}

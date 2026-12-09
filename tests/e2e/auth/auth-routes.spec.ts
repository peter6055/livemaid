import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { seedWorkspace, signInAs } from "./auth-helpers";

test.describe("auth routes", () => {
  test("/login renders the SSO button when auth is configured", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /sign in with sso/i })).toBeVisible();
  });

  test("/auth-popup/preparing shows a loading state without a session", async ({ page }) => {
    const response = await page.goto("/auth-popup/preparing");
    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe("/auth-popup/preparing");
    await expect(page.getByRole("status")).toContainText("Preparing sign-in");
    await expect(page.locator(".animate-spin")).toBeVisible();
  });

  test("popup opens on the preparing page before the provider URL resolves", async ({ page }) => {
    let releaseCsrf = () => {};
    const csrfHeld = new Promise<void>((resolve) => {
      releaseCsrf = resolve;
    });
    await page.route("**/api/auth/csrf", async (route) => {
      await csrfHeld;
      await route.continue();
    });
    await page.route("**/api/auth/signin/oidc**", (route) =>
      route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } }),
    );
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: /sign in with sso/i }).click();
    const popup = await popupPromise;
    // The window must never be blank while the provider URL is being fetched.
    await expect(popup.getByRole("status")).toContainText("Preparing sign-in");
    await expect(popup.locator(".animate-spin")).toBeVisible();
    releaseCsrf();
  });

  test("sign-in shows progress until the request fails", async ({ page }, testInfo) => {
    let attempts = 0;
    let releaseRequest = () => {};
    let releaseRetry = () => {};
    const requestHeld = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    const retryHeld = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    await page.route("**/api/auth/signin/oidc**", async (route) => {
      const attempt = ++attempts;
      await (attempt === 1 ? requestHeld : retryHeld);
      await route.fulfill({
        status: attempt === 1 ? 503 : 200,
        json: {
          url:
            attempt === 1
              ? "http://localhost/error?error=Configuration"
              : new URL("/sign-in-destination", route.request().url()).href,
        },
      });
    });

    await page.addInitScript(() => {
      window.open = () => null;
    });
    await page.goto("/login");
    const button = page.getByRole("main").getByRole("button");
    await expect(button).toHaveText("Sign in with SSO");
    await expect(button).toBeEnabled();
    await page.screenshot({
      path: testInfo.outputPath("sign-in-initial.png"),
      animations: "disabled",
    });
    const request = page.waitForRequest(
      (request) => request.method() === "POST" && request.url().includes("/api/auth/signin/oidc"),
    );
    try {
      await button.click();
      await request;
      await expect.soft(button).toHaveText(/signing in|waiting for sign-in/i, { timeout: 2_000 });
      await expect.soft(button).toBeDisabled({ timeout: 2_000 });
      await expect.soft(button).toHaveAttribute("aria-busy", "true");
      await page.screenshot({
        path: testInfo.outputPath("sign-in-pending.png"),
        animations: "disabled",
      });
      await button.evaluate((element: HTMLButtonElement) => element.click());
      expect(attempts).toBe(1);
    } finally {
      releaseRequest();
    }

    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      /sign-in.*(?:failed|denied|unavailable)/i,
    );
    await expect(button).toHaveText("Sign in with SSO");
    await expect(button).toBeEnabled();
    await page.screenshot({
      path: testInfo.outputPath("sign-in-error.png"),
      animations: "disabled",
    });

    await page.route("**/sign-in-destination", (route) =>
      route.fulfill({ contentType: "text/html", body: "Sign-in destination" }),
    );
    const retry = page.waitForRequest(
      (request) => request.method() === "POST" && request.url().includes("/api/auth/signin/oidc"),
    );
    try {
      await button.click();
      await retry;
      await expect.poll(() => attempts).toBe(2);
      await expect(button).toHaveText(/signing in|waiting for sign-in/i);
      await expect(button).toBeDisabled();
      await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    } finally {
      releaseRetry();
    }
    await expect(page).toHaveURL(/\/sign-in-destination$/);
    await page.goBack();
    await expect(button).toHaveText("Sign in with SSO");
    await expect(button).toBeEnabled();
  });

  test("popup sign-in continues only after server verifies the session", async ({
    page,
  }, testInfo) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const target = `/workspace/${seeded.workspaceId}/settings?tab=members`;
    let completionUrl = "";
    await page.route("**/api/auth/signin/oidc**", async (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      await route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page
      .context()
      .route("**/fake-idp", (route) =>
        route.fulfill({ contentType: "text/html", body: "SSO provider" }),
      );
    await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
    let sessionRequests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/auth/session")) sessionRequests++;
    });
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    await expect(page.getByRole("main").getByRole("button").first()).toBeDisabled();
    await page.screenshot({
      path: testInfo.outputPath("popup-waiting.png"),
      animations: "disabled",
    });
    const attempt = new URL(completionUrl, page.url()).searchParams.get("attempt");
    expect(attempt).toMatch(/^[0-9a-f]{32}$/);
    await page.evaluate(() => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: "wrong" });
      channel.postMessage(null);
      channel.close();
    });
    await expect(page).toHaveURL(/\/login/);
    await page.evaluate((id) => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: id });
      channel.close();
    }, attempt);
    await expect(page.getByRole("main").getByRole("alert")).toContainText(/could not verify/i);
    await expect(page.getByRole("button", { name: /retry verification/i })).toBeEnabled();
    await expect(page.getByRole("button", { name: /stop waiting|cancel sign-in/i })).toHaveCount(0);
    expect(sessionRequests).toBe(0);
    await expect(page).toHaveURL(/\/login/);
    await page.screenshot({
      path: testInfo.outputPath("popup-verification-error.png"),
      animations: "disabled",
    });
    await signInAs(page, seeded);
    await page.getByRole("button", { name: /retry verification/i }).click();
    await page.waitForURL(`**${target}`);
    await page.screenshot({
      path: testInfo.outputPath("popup-continued.png"),
      animations: "disabled",
    });
    await popup.close();
  });

  test("popup sign-in works when BroadcastChannel cannot be constructed", async ({
    page,
  }, testInfo) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const target = `/workspace/${seeded.workspaceId}/settings`;
    let completionUrl = "";
    await page.context().addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", {
        configurable: true,
        value: class {
          constructor() {
            throw new Error("BroadcastChannel unavailable");
          }
        },
      });
    });
    await page.route("**/api/auth/signin/oidc**", (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      return route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
    const button = page.getByRole("button", { name: "Sign in with SSO" });
    await expect(button).toBeEnabled();
    const popupPromise = page.waitForEvent("popup");
    await button.click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    await expect(page.getByRole("main").getByRole("button").first()).toBeDisabled();
    await page.screenshot({
      path: testInfo.outputPath("storage-fallback-waiting.png"),
      animations: "disabled",
    });
    await signInAs(page, seeded);
    const verification = page.waitForResponse("**/api/client-owner");
    await popup.goto(new URL(completionUrl, page.url()).href).catch(() => {});
    expect((await verification).status()).toBe(200);
    await expect.poll(() => popup.isClosed()).toBe(true);
    await page.waitForURL(`**${target}`);
    await page.screenshot({
      path: testInfo.outputPath("storage-fallback-continued.png"),
      animations: "disabled",
    });
  });

  test("popup completion notifies the original tab and closes", async ({ page }, testInfo) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const target = `/workspace/${seeded.workspaceId}/settings`;
    let completionUrl = "";
    await page.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
    });
    await page.route("**/api/auth/signin/oidc**", async (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      await route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) =>
      route.fulfill({
        headers: { "cross-origin-opener-policy": "same-origin" },
        body: "SSO provider",
      }),
    );
    await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    await page.screenshot({
      path: testInfo.outputPath("popup-coop-waiting.png"),
      animations: "disabled",
    });
    await signInAs(page, seeded);
    await popup.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
    });
    await popup.goto(new URL(completionUrl, page.url()).href).catch(() => {});
    await expect.poll(() => popup.isClosed()).toBe(true);
    await page.waitForURL(`**${target}`);
    await page.screenshot({
      path: testInfo.outputPath("popup-complete.png"),
      animations: "disabled",
    });
  });

  test("popup waiting remains busy under COOP without duplicate sign-in", async ({
    page,
  }, testInfo) => {
    let attempts = 0;
    await page.addInitScript(() => {
      const open = window.open;
      window.open = (...args) => {
        const popup = open.apply(window, args);
        Object.defineProperty(window, "__popupHandle", { configurable: true, value: popup });
        return popup;
      };
    });
    await page.route("**/api/auth/signin/oidc**", (route) => {
      attempts++;
      return route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) =>
      route.fulfill({
        headers: { "cross-origin-opener-policy": "same-origin" },
        body: "SSO provider",
      }),
    );
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    await expect
      .poll(() =>
        page.evaluate(() => (window as Window & { __popupHandle?: Window }).__popupHandle?.closed),
      )
      .toBe(true);
    expect(popup.isClosed()).toBe(false);
    // COOP hides the window's real state, so this reads as a close; it must not allow a retry.
    const busy = page.getByRole("main").getByRole("button").first();
    await expect(page.getByRole("button", { name: /sign-in cancelled/i })).toBeDisabled();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(/cancelled/i);
    await expect(page.getByRole("button", { name: /stop waiting|cancel sign-in/i })).toHaveCount(0);
    await expect(
      page.getByText(
        /complete sign-in in the new window|does not cancel|session that may already exist|you stopped waiting/i,
      ),
    ).toHaveCount(0);
    await busy.evaluate((button: HTMLButtonElement) => button.click());
    expect(attempts).toBe(1);
    await page.screenshot({
      path: testInfo.outputPath("popup-coop-cancelled.png"),
      animations: "disabled",
    });
    await popup.close();
    await expect(busy).toBeDisabled();
    expect(attempts).toBe(1);
    await expect(page).toHaveURL(/\/login/);
  });

  test("reloading during session verification prevents a late redirect", async ({ page }) => {
    let completionUrl = "";
    await page.route("**/api/auth/signin/oidc**", (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      return route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/client-owner", async (route) => {
      await held;
      await route
        .fulfill({ json: { owner: { deploymentId: "test", userId: "test", workspaceId: "test" } } })
        .catch(() => {});
    });
    const request = page.waitForRequest("**/api/client-owner");
    const attempt = new URL(completionUrl, page.url()).searchParams.get("attempt");
    await page.evaluate((id) => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: id });
      channel.close();
    }, attempt);
    await request;
    try {
      await page.reload();
    } finally {
      release();
    }
    await expect(page.getByRole("button", { name: "Sign in with SSO" })).toBeEnabled();
    await expect(page).toHaveURL(/\/login/);
    if (!popup.isClosed()) await popup.close();
  });

  test("popup initiation failure closes the window and allows retry", async ({ page }) => {
    await page.route("**/api/auth/signin/oidc**", (route) =>
      route.fulfill({ status: 503, json: { url: "http://localhost/error?error=Configuration" } }),
    );
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      /sign-in.*(?:failed|denied|unavailable)/i,
    );
    await expect.poll(() => popup.isClosed()).toBe(true);
    await expect(page.getByRole("button", { name: "Sign in with SSO" })).toBeEnabled();
  });

  test("popup sign-in fails safely without secure randomness", async ({ page }) => {
    await page.goto("/login");
    await page.evaluate(() => {
      crypto.getRandomValues = () => {
        throw new Error("Unavailable");
      };
    });
    let requests = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/auth/signin/oidc")) requests++;
    });
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      /sign-in.*(?:failed|denied|unavailable)/i,
    );
    expect(requests).toBe(0);
  });

  test("unavailable notification channels use same-tab sign-in", async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined, configurable: true });
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new Error("Unavailable");
        },
      });
    });
    let callbackUrl = "";
    await page.route("**/api/auth/signin/oidc**", (route) => {
      callbackUrl = new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      return route.fulfill({
        json: { url: new URL("/sign-in-destination", route.request().url()).href },
      });
    });
    await page.route("**/sign-in-destination", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login?redirect=%2Fworkspace%2Fexample%2Fsettings");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await expect(page).toHaveURL(/\/sign-in-destination$/);
    expect(callbackUrl).toContain("/workspace/example/settings");
    await expect.poll(() => popup.isClosed()).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("same-tab-fallback.png"),
      animations: "disabled",
    });
  });

  test("unavailable popup session storage uses same-tab sign-in", async ({ page }) => {
    await page.addInitScript(() => {
      const open = window.open.bind(window);
      window.open = (...args) => {
        const popup = open(...args);
        if (popup)
          Object.defineProperty(popup, "sessionStorage", {
            get() {
              throw new Error("Unavailable");
            },
          });
        return popup;
      };
    });
    let callbackUrl = "";
    await page.route("**/api/auth/signin/oidc**", (route) => {
      callbackUrl = new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      return route.fulfill({
        json: { url: new URL("/sign-in-destination", route.request().url()).href },
      });
    });
    await page.route("**/sign-in-destination", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login?redirect=%2Fworkspace%2Fexample%2Fsettings");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await expect(page).toHaveURL(/\/sign-in-destination$/);
    expect(callbackUrl).toContain("/workspace/example/settings");
    await expect.poll(() => popup.isClosed()).toBe(true);
  });

  test("failure hints are attempt-bound, never grant identity, and allow retry", async ({
    page,
  }, testInfo) => {
    let completionUrl = "";
    await page.route("**/api/auth/signin/oidc**", (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      return route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    const attempt = new URL(completionUrl, page.url()).searchParams.get("attempt");
    expect(attempt).toMatch(/^[0-9a-f]{32}$/);
    await page.evaluate((id) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://untrusted.example.test",
          data: { attempt: id, outcome: "failed" },
        }),
      );
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: "wrong", outcome: "failed" });
      channel.close();
    }, attempt);
    await page.waitForTimeout(300);
    await expect(page.getByRole("main").getByRole("button").first()).toBeDisabled();
    await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    await page.evaluate((id) => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: id, outcome: "failed" });
      channel.close();
    }, attempt);
    const alert = page.getByRole("main").getByRole("alert");
    await expect(alert).toContainText(/failed|denied/i);
    expect((await alert.innerText()).length).toBeLessThan(140);
    await expect(page.getByRole("button", { name: "Sign in with SSO" })).toBeEnabled();
    await expect(page).toHaveURL(/\/login/);
    expect((await page.request.get("/api/client-owner")).status()).toBe(401);
    await page.screenshot({
      path: testInfo.outputPath("popup-failure.png"),
      animations: "disabled",
    });
    const retryPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const retry = await retryPromise;
    await retry.waitForURL("**/fake-idp");
    const nextAttempt = new URL(completionUrl, page.url()).searchParams.get("attempt");
    expect(nextAttempt).not.toBe(attempt);
    let verificationRequests = 0;
    await page.route("**/api/client-owner", async (route) => {
      verificationRequests++;
      await route.continue();
    });
    await page.evaluate((id) => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: id, outcome: "failed" });
      channel.postMessage({ attempt: id });
      channel.close();
    }, attempt);
    await page.waitForTimeout(300);
    expect(verificationRequests).toBe(0);
    await expect(page.getByRole("main").getByRole("button").first()).toBeDisabled();
    await expect(page).toHaveURL(/\/login/);
    if (!popup.isClosed()) await popup.close();
    await retry.close();
  });

  test("popup login denial notifies the original tab without nesting windows", async ({
    page,
  }, testInfo) => {
    await page.route("**/api/auth/signin/oidc**", (route) =>
      route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } }),
    );
    await page.context().route("**/fake-idp", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login");
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    let nestedWindows = 0;
    popup.on("popup", () => {
      nestedWindows++;
    });
    await popup.goto(new URL("/login?error=AccessDenied", page.url()).href).catch(() => {});
    await expect.poll(() => popup.isClosed()).toBe(true);
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with SSO" })).toBeEnabled();
    await expect(page).toHaveURL(/\/login/);
    expect(nestedWindows).toBe(0);
    expect((await page.request.get("/api/client-owner")).status()).toBe(401);
    await page.screenshot({
      path: testInfo.outputPath("popup-denied-parent.png"),
      animations: "disabled",
    });
  });

  test("popup initiation keeps the configured app base path", async ({ page }) => {
    let completionUrl = "";
    await page.route("**/livemaid/api/auth/csrf", (route) =>
      route.fulfill({ json: { csrfToken: "test" } }),
    );
    await page.route("**/livemaid/api/auth/signin/oidc", async (route) => {
      completionUrl =
        new URLSearchParams(route.request().postData() ?? "").get("callbackUrl") ?? "";
      await route.fulfill({ json: { url: "https://idp.example.test/fake-idp" } });
    });
    await page.context().route("**/fake-idp", (route) => route.fulfill({ body: "SSO provider" }));
    await page.goto("/login");
    await page.evaluate(() => {
      window.__APP_BASE__ = `${window.location.origin}/livemaid`;
    });
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in with SSO" }).click();
    const popup = await popupPromise;
    await popup.waitForURL("**/fake-idp");
    expect(new URL(completionUrl).pathname).toBe("/livemaid/auth-popup/complete");
    await page.route("**/livemaid/api/client-owner", (route) => route.fulfill({ status: 401 }));
    const verification = page.waitForResponse("**/livemaid/api/client-owner");
    const attempt = new URL(completionUrl).searchParams.get("attempt");
    await page.evaluate((id) => {
      const channel = new BroadcastChannel("livemaid:auth-popup");
      channel.postMessage({ attempt: id });
      channel.close();
    }, attempt);
    expect((await verification).status()).toBe(401);
    await expect(page.getByRole("main").getByRole("alert")).toContainText(/could not verify/i);
    await expect(page.getByRole("button", { name: /retry verification/i })).toBeEnabled();
    await expect(page).toHaveURL(/\/login/);
    await popup.close();
  });

  test("unauthenticated page requests redirect to /login", async ({ page }) => {
    await page.goto("/");
    await page.waitForURL("**/login");
    await expect(page.getByRole("heading", { name: "Sign in to LiveMaid" })).toBeVisible();
  });

  test("a signed-in user visiting /login goes to their workspace", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    await page.goto("/login");
    await page.waitForURL(`**/workspace/${seeded.workspaceId}`);
  });

  test("a signed-in user visiting /login continues to the redirect target", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    const diagramId = `redirect-${randomUUID()}`;
    const target = `/workspace/${seeded.workspaceId}/editor/${diagramId}`;
    await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
    await page.waitForURL(`**${target}`);
  });

  test("unauthenticated API requests return 401 JSON", async ({ request }) => {
    const response = await request.get("/api/diagrams");
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  test("a seeded session opens the workspace shell", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);
    await page.goto(`/workspace/${seeded.workspaceId}`);

    const header = page.locator("header");
    await expect(header.getByText("LiveMaid", { exact: true })).toBeVisible();

    const accountMenu = page.getByRole("button", { name: "Account menu" });
    await expect(accountMenu).toBeVisible();
    await accountMenu.click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  });

  test("old /editor/<id> redirects to the workspace-scoped editor", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    const legacyId = `legacy-${randomUUID()}`;
    await page.goto(`/editor/${legacyId}`);
    await page.waitForURL(`**/workspace/${seeded.workspaceId}/editor/${legacyId}`);
    await expect(page).toHaveURL(
      new RegExp(`/workspace/${seeded.workspaceId}/editor/${legacyId}$`),
    );
  });

  test("a session for workspace A cannot open workspace B", async ({ page }) => {
    const workspaceA = await seedWorkspace({ role: "admin" });
    const workspaceB = await seedWorkspace({ role: "admin" });
    await signInAs(page, workspaceA);

    await page.goto(`/workspace/${workspaceB.workspaceId}`);
    await page.waitForURL("**/restricted");
    await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  });
});

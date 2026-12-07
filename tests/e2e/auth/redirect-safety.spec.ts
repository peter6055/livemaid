// ID-24 redirect/callback safety (private planning issue #227, §5.C).
//
// Real browser: the login page's `?redirect=`, the sign-in request the browser actually
// sends, Auth.js's own sign-out/callback `callbackUrl` handling, and one live attacker
// origin that must never receive a navigation.
import { createServer } from "node:http";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { authBaseUrl, seedWorkspace, signSessionToken } from "./security-fixtures";

const SESSION_BASE = process.env.PLAYWRIGHT_AUTH_BASE_URL ?? process.env.BASE_URL;
const SESSION_COOKIE = getCookiePolicy(SESSION_BASE).sessionName;

function appOrigin(): string {
  return new URL(authBaseUrl()).origin;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

/** A reachable cross-origin page; any hit is an off-origin navigation. */
async function attackerOrigin(): Promise<{
  url: string;
  hits: () => number;
  close: () => Promise<void>;
}> {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>attacker</title><h1>attacker</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("attacker server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits: () => hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Encoded straight into the login query string, as an attacker would send it. */
const OFF_ORIGIN_PAYLOADS = [
  "https://evil.test/x",
  "//evil.test",
  "/\\evil.test",
  "\\\\evil.test",
  "%2f%2fevil.test",
  "https:%2f%2fevil.test",
  "javascript:alert(1)",
  "https://good.test.evil.test",
  "/\u0000evil.test",
  "/\u001fevil.test",
];

type CapturedSignin = { url: string; body: string; postData: string | null };

async function captureSigninRequest(
  page: Page,
): Promise<{ current: () => CapturedSignin | null; reset: () => void }> {
  let captured: CapturedSignin | null = null;
  await page.route("**/api/auth/signin/**", async (route) => {
    const request = route.request();
    captured = {
      url: request.url(),
      body: request.postDataBuffer()?.toString("utf-8") ?? "",
      postData: request.postData(),
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ url: "/login?stub=signin" }),
    });
  });
  return { current: () => captured, reset: () => (captured = null) };
}

function callbackUrlFrom(body: string): string {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return String(parsed.callbackUrl ?? "");
  }
  return new URLSearchParams(body).get("callbackUrl") ?? "";
}

test.describe("redirect safety (ID-24)", () => {
  test("ID-24: login?redirect never navigates off-origin and keeps a same-origin deep link", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const attacker = await attackerOrigin();
    try {
      const token = await signSessionToken(seeded);
      await page.context().addCookies([
        {
          name: SESSION_COOKIE,
          value: token,
          url: `${authBaseUrl()}/`,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ]);

      const payloads = [...OFF_ORIGIN_PAYLOADS, `${attacker.url}/pwn?marker=${randomUUID()}`];
      for (const payload of payloads) {
        await page.goto(`/login?redirect=${encodeURIComponent(payload)}`);
        const url = page.url();
        expect(new URL(url).origin, `payload ${JSON.stringify(payload)} navigated to ${url}`).toBe(
          appOrigin(),
        );
        const pathname = new URL(url).pathname;
        expect(
          pathname === "/" || pathname.startsWith("/workspace/"),
          `payload ${JSON.stringify(payload)} landed on ${url}`,
        ).toBe(true);
        expect(
          url,
          `payload ${JSON.stringify(payload)} leaked a session token into the URL`,
        ).not.toContain(token);
        expect(
          url,
          `payload ${JSON.stringify(payload)} kept the attacker origin in the URL`,
        ).not.toContain("evil.test");
      }
      expect(attacker.hits(), "off-origin redirect reached the attacker server").toBe(0);

      // Positive control: a same-origin deep link still round-trips.
      const deepLink = `/workspace/${seeded.workspaceId}`;
      await page.goto(`/login?redirect=${encodeURIComponent(deepLink)}`);
      expect(new URL(page.url()).pathname, `deep link ended at ${page.url()}`).toBe(deepLink);
      await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
    } finally {
      await attacker.close();
    }
  });

  test("ID-24: anonymous login page sends a safe callbackUrl to the sign-in request", async ({
    page,
  }) => {
    // Eleven real navigations through the dev server; the safe terminal URL is what matters.
    test.setTimeout(300_000);
    const { current, reset } = await captureSigninRequest(page);
    const seeded = await seedWorkspace({ role: "admin" });
    const deepLink = `/workspace/${seeded.workspaceId}`;
    const payloads = [...OFF_ORIGIN_PAYLOADS, deepLink];
    const seen: Array<{ payload: string; callbackUrl: string }> = [];

    for (const payload of payloads) {
      reset();
      await page.goto(`/login?redirect=${encodeURIComponent(payload)}`);
      await page.getByRole("button", { name: "Sign in with SSO" }).click();
      await expect
        .poll(() => current() !== null, {
          timeout: 15_000,
          message: `no sign-in request for ${payload}`,
        })
        .toBe(true);
      const request = current()!;
      // next-auth/react navigates to the {url} we stubbed; let it settle before the next goto.
      await page.waitForURL(/\/login\?stub=signin/, { timeout: 15_000 }).catch(() => undefined);
      const callbackUrl = callbackUrlFrom(request.body);
      seen.push({ payload, callbackUrl });
      expect(callbackUrl, `payload ${JSON.stringify(payload)} body: ${request.body}`).toBeTruthy();
      expect(callbackUrl, `payload ${JSON.stringify(payload)} body: ${request.body}`).not.toContain(
        "evil.test",
      );
      expect(request.url, `sign-in request leaked the session token`).not.toContain(
        "next-auth.session-token",
      );
      if (payload !== deepLink) {
        const safeTarget = new URL(callbackUrl, authBaseUrl());
        expect(
          safeTarget.origin,
          `payload ${JSON.stringify(payload)} wired ${callbackUrl} off-origin`,
        ).toBe(appOrigin());
        expect(
          safeTarget.pathname,
          `payload ${JSON.stringify(payload)} wired ${callbackUrl} off the root path`,
        ).toBe("/");
      }
    }

    const deep = seen.find((entry) => entry.payload === deepLink);
    const deepTarget = new URL(deep?.callbackUrl ?? "", authBaseUrl());
    expect(deepTarget.origin, `deep link callbackUrl: ${JSON.stringify(deep)}`).toBe(appOrigin());
    expect(deepTarget.pathname, `deep link callbackUrl: ${JSON.stringify(deep)}`).toBe(deepLink);
  });

  test("ID-24: Auth.js sign-out callbackUrl stays on the app origin", async () => {
    const seeded = await seedWorkspace({ role: "admin" });
    const token = await signSessionToken(seeded);
    const base = authBaseUrl();
    const cookie = `${SESSION_COOKIE}=${token}`;

    const signOutWith = async (callbackUrl: string): Promise<Response> => {
      const csrfRes = await fetch(`${base}/api/auth/csrf`, {
        headers: { cookie, accept: "application/json" },
      });
      const csrfText = await csrfRes.text();
      expect(csrfRes.status, csrfText).toBe(200);
      const csrfCookie = csrfRes.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
      const { csrfToken } = JSON.parse(csrfText) as { csrfToken: string };
      return fetch(`${base}/api/auth/signout`, {
        method: "POST",
        headers: {
          origin: new URL(base).origin,
          "x-livemaid-owner": seeded.userId,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${cookie}; ${csrfCookie}`,
        },
        body: new URLSearchParams({ csrfToken, callbackUrl }),
        redirect: "manual",
      });
    };

    for (const payload of [...OFF_ORIGIN_PAYLOADS, "https://evil.test.evil.test/x"]) {
      const res = await signOutWith(payload);
      const location = res.headers.get("location");
      expect([302, 500], `signout ${JSON.stringify(payload)}: ${res.status}`).toContain(res.status);
      if (res.status === 500) {
        // Auth.js throws on some malformed callback values; that fails closed, never off-origin.
        expect(location, `signout ${JSON.stringify(payload)} emitted ${location}`).toBeNull();
        await res.text();
        continue;
      }
      expect(location, `signout ${JSON.stringify(payload)} had no Location`).toBeTruthy();
      const target = new URL(location!, base);
      expect(
        isLoopback(target.hostname),
        `signout ${JSON.stringify(payload)} redirected off-origin to ${location}`,
      ).toBe(true);
      expect(
        target.origin,
        `signout ${JSON.stringify(payload)} left the loopback app origin (${target.origin})`,
      ).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
      await res.text();
    }

    const deepLink = `/workspace/${seeded.workspaceId}`;
    const deepRes = await signOutWith(deepLink);
    const deepLocation = deepRes.headers.get("location") ?? "";
    expect(deepRes.status, `signout deep link: ${deepRes.status}`).toBe(302);
    expect(deepLocation, `safe callbackUrl ${deepLink} was dropped: ${deepLocation}`).toContain(
      deepLink,
    );
    await deepRes.text();
  });

  test("ID-24: auth callback endpoint does not honour an attacker callbackUrl", async ({
    page,
  }) => {
    for (const payload of OFF_ORIGIN_PAYLOADS) {
      const res = await fetch(
        `${authBaseUrl()}/api/auth/callback/oidc?callbackUrl=${encodeURIComponent(payload)}&error=access_denied`,
        { redirect: "manual" },
      );
      const location = res.headers.get("location");
      expect([302, 303, 500], `callback ${JSON.stringify(payload)}: ${res.status}`).toContain(
        res.status,
      );
      if (res.status === 500) {
        // Malformed callback state fails closed; it must still not emit an attacker Location.
        expect(location, `callback ${JSON.stringify(payload)} emitted ${location}`).toBeNull();
        await res.text();
        continue;
      }
      expect(location, `callback ${JSON.stringify(payload)} had no Location`).toBeTruthy();
      const target = new URL(location!, authBaseUrl());
      expect(
        isLoopback(target.hostname),
        `callback ${JSON.stringify(payload)} redirected off-origin to ${location}`,
      ).toBe(true);
      expect(target.pathname, `callback ${JSON.stringify(payload)} landed on ${location}`).toBe(
        "/login",
      );
      await res.text();
    }

    // Positive control: the app's own login page is still reachable.
    await page.goto("/login?reason=expired");
    await expect(page.getByRole("heading", { name: "Sign in to LiveMaid" })).toBeVisible();
  });
});

// #251 per-identity / per-IP / deployment rate limits against a real production build.
//
// Runs in the deploy suite (real HTTPS reverse proxies -> real `next start`, real MongoDB, real
// file storage). Every assertion is against the actual proxy/auth boundary; nothing is mocked.
import { expect, test } from "@playwright/test";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import {
  dbCount,
  seedWorkspace,
  signSessionToken,
  type SeededWorkspace,
} from "./security-fixtures";
import { ownerHeaderFromClientOwner } from "../../setup/owner-request";
import { waitForFreshMinute } from "./rate-budget-fixture";

const ROOT = process.env.DEPLOY_ROOT_URL!;
const cookieName = () => getCookiePolicy(ROOT).sessionName;
const ORIGIN = new URL(ROOT).origin;

// The deployment suite serves a disposable self-signed HTTPS proxy.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

test.describe.configure({ mode: "serial" });

type Reply = {
  status: number;
  headers: Headers;
  setCookies: string[];
  text: string;
};

async function call(
  pathname: string,
  options: {
    method?: string;
    token?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: string;
    form?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    ...(options.cookie
      ? { cookie: options.cookie }
      : options.token
        ? { cookie: `${cookieName()}=${options.token}` }
        : {}),
    ...(options.headers ?? {}),
  };
  let body = options.body;
  if (options.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin ??= ORIGIN;
    body = new URLSearchParams(options.form).toString();
  } else if (body !== undefined) {
    headers["content-type"] ??= "application/json";
    headers.origin ??= ORIGIN;
  }
  const response = await fetch(`${ROOT}${pathname}`, {
    method,
    headers,
    body,
    redirect: "manual",
  });
  return {
    status: response.status,
    headers: response.headers,
    setCookies: response.headers.getSetCookie?.() ?? [],
    text: await response.text(),
  };
}

async function burst<T>(
  count: number,
  make: (index: number) => Promise<T>,
  width = 8,
): Promise<T[]> {
  const results: T[] = [];
  for (let start = 0; start < count; start += width) {
    const slice = Array.from({ length: Math.min(width, count - start) }, (_, offset) =>
      make(start + offset),
    );
    results.push(...(await Promise.all(slice)));
  }
  return results;
}

function expectExact429(reply: Reply): void {
  expect(reply.status).toBe(429);
  expect(JSON.parse(reply.text)).toEqual({
    error: "Too many requests",
    code: "rate_limited",
  });
  expect(Number(reply.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect(reply.headers.get("cache-control")).toBe("private, no-store, max-age=0");
  expect(reply.headers.get("vary")?.toLowerCase()).toContain("cookie");
  expect(reply.headers.get("x-livemaid-workspace-denied")).toBeNull();
}

async function ownerHeader(token: string): Promise<Record<string, string>> {
  const response = await call("/api/client-owner", { token });
  expect(response.status).toBe(200);
  return ownerHeaderFromClientOwner(JSON.parse(response.text));
}

let admin: SeededWorkspace;
let adminToken: string;

test.beforeAll(async () => {
  admin = await seedWorkspace({ role: "admin" });
  adminToken = await signSessionToken(admin);
});

test("list identity budget is exact and spoofed forwarding headers cannot reset it", async () => {
  test.setTimeout(1_800_000);
  await waitForFreshMinute();
  const statuses = await burst(121, async (index) => {
    const response = await call("/api/diagrams", {
      token: adminToken,
      headers: {
        "x-forwarded-for": `198.51.100.${(index % 250) + 1}`,
        "x-real-ip": `192.0.2.${(index % 250) + 1}`,
        forwarded: `for=203.0.113.${(index % 250) + 1}`,
      },
    });
    return response;
  });
  const ok = statuses.filter((response) => response.status === 200);
  const denied = statuses.filter((response) => response.status === 429);
  expect(ok).toHaveLength(120);
  expect(denied).toHaveLength(1);
  expectExact429(denied[0]);

  // Ordinary exhaustion never blocks health, the CSRF bootstrap, or an authenticated revocation.
  expect((await call("/health")).status).toBe(200);
  expect((await call("/api/auth/csrf", { token: adminToken })).status).toBe(200);

  const csrf = await call("/api/auth/csrf", { token: adminToken });
  const csrfBody = JSON.parse(csrf.text) as { csrfToken: string };
  const csrfCookies = csrf.setCookies.map((line) => line.split(";", 1)[0]).join("; ");
  const signout = await call("/api/auth/signout", {
    method: "POST",
    cookie: `${cookieName()}=${adminToken}; ${csrfCookies}`,
    headers: { "x-livemaid-owner": admin.userId },
    form: { csrfToken: csrfBody.csrfToken, callbackUrl: `${ROOT}/` },
  });
  expect([200, 302]).toContain(signout.status);
  expect((await call("/api/client-owner", { token: adminToken })).status).toBe(401);
});

test("write exhaustion returns 429 with no business mutation or success audit", async () => {
  test.setTimeout(1_800_000);
  const writer = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
  const writerToken = await signSessionToken(writer);
  const owner = await ownerHeader(writerToken);
  await waitForFreshMinute();

  const created = await burst(
    120,
    (index) =>
      call("/api/diagrams", {
        method: "POST",
        token: writerToken,
        headers: owner,
        body: JSON.stringify({
          name: `rate-write-${index}`,
          type: "flowchart",
          code: "flowchart TD\n A-->B",
        }),
      }),
    4,
  );
  expect(created.filter((response) => response.status === 201)).toHaveLength(120);

  const totalBefore = await call("/api/diagrams", { token: writerToken });
  expect(totalBefore.status).toBe(200);
  const totalCount = (JSON.parse(totalBefore.text) as { total: number }).total;
  const auditBefore = await dbCount("auditLogs");

  const denied = await call("/api/diagrams", {
    method: "POST",
    token: writerToken,
    headers: owner,
    body: JSON.stringify({
      name: "rate-write-denied",
      type: "flowchart",
      code: "flowchart TD\n A-->B",
    }),
  });
  expectExact429(denied);

  const totalAfter = await call("/api/diagrams", { token: writerToken });
  expect(totalAfter.status).toBe(200);
  expect((JSON.parse(totalAfter.text) as { total: number }).total).toBe(totalCount);
  expect(await dbCount("auditLogs")).toBe(auditBefore);
});

test("callback IP budget is exact and health/static stay available when exhausted", async () => {
  test.setTimeout(1_800_000);
  await waitForFreshMinute();
  const responses = await burst(30, () =>
    call("/api/auth/callback/oidc?code=invalid&state=invalid"),
  );
  expect(responses.filter((response) => response.status === 302)).toHaveLength(20);
  const denied = responses.filter((response) => response.status === 429);
  expect(denied).toHaveLength(10);
  expectExact429(denied[0]);

  expect((await call("/health")).status).toBe(200);
  expect((await call("/icon.svg")).status).toBe(200);
});

test("logout budget is exhaustible but a genuine signout still succeeds", async () => {
  test.setTimeout(1_800_000);
  const user = await seedWorkspace({ role: "admin" });
  const token = await signSessionToken(user);
  await waitForFreshMinute();

  const invalid = await burst(21, () =>
    call("/api/auth/backchannel-logout", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "logout_token=bogus",
    }),
  );
  expect(invalid.slice(0, 20).every((response) => response.status === 400)).toBe(true);
  expect(invalid.filter((response) => response.status === 429)).toHaveLength(1);
  expectExact429(invalid.find((response) => response.status === 429)!);

  // The logged-out category is now exhausted; a genuinely authenticated revocation still works.
  const csrf = await call("/api/auth/csrf", { token });
  expect(csrf.status).toBe(200);
  const csrfBody = JSON.parse(csrf.text) as { csrfToken: string };
  const csrfCookies = csrf.setCookies.map((line) => line.split(";", 1)[0]).join("; ");
  const signout = await call("/api/auth/signout", {
    method: "POST",
    cookie: `${cookieName()}=${token}; ${csrfCookies}`,
    headers: { "x-livemaid-owner": user.userId },
    form: { csrfToken: csrfBody.csrfToken, callbackUrl: `${ROOT}/` },
  });
  expect([200, 302]).toContain(signout.status);
  expect((await call("/api/client-owner", { token })).status).toBe(401);
});

// ID-14 .. ID-28 session/credential security cases (private planning issue #227, §5.C).
//
// Authorized, isolated local run only: the auth-mode global setup owns a disposable
// `*_e2e_auth` database, a throwaway data dir and a random port. Extra servers for the
// configuration/secrets cases run in the agent-owned tmux session `livemaid-ss-extras`
// with their own temp dirs and are killed before the suite returns.
import { execFileSync } from "node:child_process";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { decode } from "@auth/core/jwt";
import { EncryptJWT, base64url, calculateJwkThumbprint } from "jose";
import { encodeSessionToken } from "../../../src/lib/auth/sessionToken";
import { test, expect, type APIResponse } from "@playwright/test";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import {
  addMembership,
  addWorkspace,
  anonymousApi,
  apiWithCookies,
  authBaseUrl,
  authSecret,
  createDiagram,
  countAuditRows,
  findMembership,
  seedWorkspace,
  setUserActive,
  signedApi,
  uniqueName,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";

const SESSION_BASE = process.env.PLAYWRIGHT_AUTH_BASE_URL ?? process.env.BASE_URL;
const SESSION_COOKIE = getCookiePolicy(SESSION_BASE).sessionName;
const SESSION_COOKIE_PATTERN = new RegExp(`^${SESSION_COOKIE.replaceAll(".", "\\.")}(?:\\.\\d+)?$`);
const CHUNK_SIZE = 4096 - 160;
const REPO = process.cwd();
const EXTRA_SESSION = "livemaid-ss-extras";
const EXTRA_LOG = "/tmp/opencode/livemaid-security/agent-ss/extras.log";
const EXTRA_PEPPER = "livemaid-ss-pepper-0123456789abcdefghijklmn";

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

async function tokenFor(
  seeded: SeededWorkspace,
  options: {
    secret?: string;
    maxAge?: number;
    claims?: Record<string, unknown>;
    name?: string;
    email?: string;
    baseUrl?: string;
  } = {},
): Promise<string> {
  const baseUrl = options.baseUrl ?? authBaseUrl();
  const salt = getCookiePolicy(baseUrl).sessionName;
  const sessionStartedAt = Math.floor(Date.now() / 1000);
  const token = {
    sub: seeded.userId,
    email: options.email ?? seeded.email,
    name: options.name ?? seeded.email,
    workspaceId: seeded.workspaceId,
    role: seeded.role,
    sessionEpoch: seeded.sessionEpoch,
    sessionStartedAt,
    sessionExpiresAt: sessionStartedAt + 86_400,
    sessionRenewedAt: sessionStartedAt,
    deploymentId: getDeploymentId(baseUrl),
    ...options.claims,
  };
  // encodeSessionToken only keeps the exact immutable window (signed iat) for the deployment
  // named by BASE_URL; pin it to the token's target deployment, as cookie-isolation does.
  const previous = process.env.BASE_URL;
  process.env.BASE_URL = baseUrl;
  try {
    return await encodeSessionToken({
      secret: options.secret ?? authSecret(),
      // Auth.js derives the encryption key from the deployment's own session-cookie name.
      salt,
      token,
      maxAge: options.maxAge ?? 3600,
    });
  } finally {
    if (previous === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previous;
  }
}

async function decodeToken(token: string, secret = authSecret()): Promise<Record<string, unknown>> {
  return (await decode({ secret, salt: SESSION_COOKIE, token })) as Record<string, unknown>;
}

/**
 * Craft an already-issued session envelope with an exact window and renewal point, so a
 * fixture can be due for renewal without the configured encoder renewing it at mint time.
 */
async function craftSessionToken(claims: Record<string, unknown>): Promise<string> {
  const key = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      authSecret(),
      SESSION_COOKIE,
      `Auth.js Generated Encryption Key (${SESSION_COOKIE})`,
      64,
    ),
  );
  const thumbprint = await calculateJwkThumbprint(
    { kty: "oct", k: base64url.encode(key) },
    "sha512",
  );
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: "dir", enc: "A256CBC-HS512", kid: thumbprint })
    .encrypt(key);
}

function chunksOf(token: string): Array<{ name: string; value: string }> {
  const count = Math.ceil(token.length / CHUNK_SIZE);
  return Array.from({ length: count }, (_, index) => ({
    name: `${SESSION_COOKIE}.${index}`,
    value: token.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
  }));
}

function setCookieHeaders(res: APIResponse): string[] {
  return res
    .headersArray()
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .map((header) => header.value);
}

function sessionSetCookies(res: APIResponse): string[] {
  return setCookieHeaders(res).filter((cookie) =>
    SESSION_COOKIE_PATTERN.test(cookie.split("=", 1)[0]),
  );
}

function expiredSessionCookieNames(res: APIResponse): string[] {
  return sessionSetCookies(res)
    .filter((cookie) => /max-age=0/i.test(cookie))
    .map((cookie) => cookie.split("=", 1)[0]);
}

async function removeAllMemberships(userId: string): Promise<void> {
  const { ObjectId } = await import("mongodb");
  await withTestDb((db) =>
    db.collection("memberships").deleteMany({ userId: new ObjectId(userId) }),
  );
}

async function dbUserIdCount(hexIds: string[]): Promise<number> {
  const { ObjectId } = await import("mongodb");
  return withTestDb((db) =>
    db.collection("users").countDocuments({ _id: { $in: hexIds.map((id) => new ObjectId(id)) } }),
  );
}

async function userEpoch(userId: string): Promise<number | undefined> {
  const { ObjectId } = await import("mongodb");
  const user = await withTestDb((db) =>
    db.collection("users").findOne({ _id: new ObjectId(userId) }),
  );
  return user?.sessionEpoch as number | undefined;
}

async function revocationAudits(userId: string): Promise<Record<string, unknown>[]> {
  return withTestDb(
    async (db) =>
      (await db
        .collection("auditLogs")
        .find({ action: "user.session_revoke", actorId: userId, targetId: userId })
        .toArray()) as unknown as Record<string, unknown>[],
  );
}

/**
 * Real fault seam: the users validator rejects only this user's epoch change (document 121)
 * while every read and collateral write still works. Returns an asserting restore.
 */
async function installEpochWriteGuard(userId: string, epoch: number): Promise<() => Promise<void>> {
  const { ObjectId } = await import("mongodb");
  const target = new ObjectId(userId);
  const saved = await withTestDb(async (db) => {
    const info = await db
      .command({ listCollections: 1, filter: { name: "users" } })
      .then((result) => result.cursor.firstBatch[0]);
    const options = info?.options ?? {};
    const validator = options.validator ?? {};
    const strict = {
      $and: [validator, { $or: [{ _id: { $ne: target } }, { sessionEpoch: epoch }] }],
    };
    await db.command({
      collMod: "users",
      validator: strict,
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
      const info = await db
        .command({ listCollections: 1, filter: { name: "users" } })
        .then((result) => result.cursor.firstBatch[0]);
      const restored = info?.options?.validator ?? {};
      if (JSON.stringify(restored) !== JSON.stringify(saved.validator ?? {})) {
        throw new Error("users validator was not restored exactly");
      }
    });
  };
}

// ---------------------------------------------------------------------------
// ID-14 / ID-15: token integrity and signature boundaries
// ---------------------------------------------------------------------------

test.describe("session token integrity (ID-14, ID-15)", () => {
  test("ID-14: missing, truncated, random, bit-flipped and expired tokens are rejected", async ({
    page,
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const valid = await tokenFor(seeded);
    const diagram = await createDiagram(await signedApi(playwright, seeded), uniqueName("id14"));
    const protectedPage = `/workspace/${seeded.workspaceId}`;

    // Positive control first: the exact token transports we are about to break work.
    await page.context().addCookies([
      {
        name: SESSION_COOKIE,
        value: valid,
        url: `${authBaseUrl()}/`,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
    await page.goto(protectedPage);
    await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
    const positiveApi = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: valid }]);
    const positiveBody = await positiveApi.get("/api/diagrams");
    expect(positiveBody.status(), await positiveBody.text()).toBe(200);
    await positiveApi.dispose();

    const flipIndex = Math.floor(valid.length / 2);
    const flipped = `${valid.slice(0, flipIndex)}${valid[flipIndex] === "A" ? "B" : "A"}${valid.slice(flipIndex + 1)}`;

    const variants: Array<{ name: string; cookie: { name: string; value: string } | null }> = [
      { name: "missing", cookie: null },
      { name: "truncated", cookie: { name: SESSION_COOKIE, value: valid.slice(0, 80) } },
      { name: "random", cookie: { name: SESSION_COOKIE, value: `random-${randomUUID()}` } },
      { name: "bit-flipped", cookie: { name: SESSION_COOKIE, value: flipped } },
      {
        name: "expired",
        cookie: { name: SESSION_COOKIE, value: await tokenFor(seeded, { maxAge: -3600 }) },
      },
    ];

    for (const variant of variants) {
      const api = variant.cookie
        ? await apiWithCookies(playwright, [variant.cookie])
        : await anonymousApi(playwright);
      try {
        const res = await api.get("/api/diagrams");
        const body = await res.text();
        expect(res.status(), `${variant.name} API: ${res.status()} ${body}`).toBe(401);
        expect(body, `${variant.name} API leaked data: ${body}`).toBe('{"error":"Unauthorized"}');
      } finally {
        await api.dispose();
      }

      await page.context().clearCookies();
      if (variant.cookie) {
        await page.context().addCookies([
          {
            ...variant.cookie,
            url: `${authBaseUrl()}/`,
            httpOnly: true,
            secure: false,
            sameSite: "Lax",
          },
        ]);
      }
      await page.goto(protectedPage);
      await expect(page, `${variant.name} page: ${page.url()}`).toHaveURL(/\/login(\?|$)/);
      await expect(page.getByRole("heading", { name: "Sign in to LiveMaid" })).toBeVisible();
      expect(await page.content(), `${variant.name} page leaked the seeded diagram`).not.toContain(
        diagram.name,
      );
    }
  });

  test("ID-15: tokens signed with a foreign secret, unsigned tokens and foreign deployment keys are rejected", async ({
    page,
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const protectedPage = `/workspace/${seeded.workspaceId}`;
    const wrongSecret = randomBytes(32).toString("base64");
    const algNone = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        sub: seeded.userId,
        workspaceId: seeded.workspaceId,
        role: "admin",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url")}.`;

    const variants: Array<{ name: string; value: string }> = [
      {
        name: "altered claims re-signed with a wrong secret",
        value: await tokenFor(seeded, {
          secret: wrongSecret,
          claims: { sub: seeded.userId, role: "admin", workspaceId: seeded.workspaceId },
        }),
      },
      {
        name: "foreign deployment key",
        value: await tokenFor(seeded, { secret: `foreign-${randomUUID()}` }),
      },
      { name: "unsigned alg:none token", value: algNone },
      {
        name: "expiry tampered after signing",
        value: `${await tokenFor(seeded, { maxAge: -60 })}x`,
      },
    ];

    // Positive control in the same test: the real key is accepted.
    const positive = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await tokenFor(seeded) },
    ]);
    const positiveRes = await positive.get("/api/diagrams");
    expect(positiveRes.status(), await positiveRes.text()).toBe(200);
    await positive.dispose();

    for (const variant of variants) {
      const api = await apiWithCookies(playwright, [
        { name: SESSION_COOKIE, value: variant.value },
      ]);
      try {
        const res = await api.get("/api/diagrams");
        const body = await res.text();
        expect(res.status(), `${variant.name} API: ${res.status()} ${body}`).toBe(401);
        expect(body, `${variant.name} body`).toBe('{"error":"Unauthorized"}');
      } finally {
        await api.dispose();
      }
      await page.context().clearCookies();
      await page.context().addCookies([
        {
          name: SESSION_COOKIE,
          value: variant.value,
          url: `${authBaseUrl()}/`,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ]);
      await page.goto(protectedPage);
      await expect(page, `${variant.name} page: ${page.url()}`).toHaveURL(/\/login(\?|$)/);
    }
  });

  test("ID-15: a correctly signed forged admin claim cannot administer a workspace", async ({
    playwright,
  }) => {
    const member = await seedWorkspace({ role: "member" });
    const admin = await seedWorkspace({ role: "admin" });
    const forged = await tokenFor(member, { claims: { role: "admin", sub: member.userId } });

    // The proxy only authorizes membership; administration is decided from the DB.
    const forgedApi = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: forged }]);
    const sessionRes = await forgedApi.get("/api/auth/session");
    const sessionBody = await sessionRes.text();
    expect(sessionRes.status(), sessionBody).toBe(200);
    // #230: the DB role wins over the signed claim in both authority and presentation.
    expect(JSON.parse(sessionBody).user.role, `session body: ${sessionBody}`).toBe("member");
    const membership = await findMembership(member.userId, member.workspaceId);
    expect(membership?.role, "forged claim rewrote the DB membership").toBe("member");

    const denied = await forgedApi.post(`/api/workspace/${member.workspaceId}/members`, {
      headers: { origin: new URL(authBaseUrl()).origin },
      data: { email: uniqueName("id15-forged") + "@example.test", role: "admin" },
    });
    const deniedBody = await denied.text();
    expect(denied.status(), `forged admin invite: ${denied.status()} ${deniedBody}`).toBe(403);
    await forgedApi.dispose();

    // Positive control: the real admin token performs the same action.
    const adminApi = await signedApi(playwright, admin);
    const allowed = await adminApi.post(`/api/workspace/${admin.workspaceId}/members`, {
      data: { email: uniqueName("id15-real") + "@example.test", role: "member" },
    });
    const allowedBody = await allowed.text();
    expect(allowed.status(), `real admin invite: ${allowed.status()} ${allowedBody}`).toBe(201);
    await adminApi.dispose();
  });

  test("ID-15: a forged workspace claim cannot cross the proxy membership check", async ({
    page,
    playwright,
  }) => {
    const member = await seedWorkspace({ role: "member" });
    const foreign = await seedWorkspace({ role: "member" });
    const forged = await tokenFor(member, {
      claims: { workspaceId: foreign.workspaceId, sub: member.userId },
    });

    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: forged }]);
    const res = await api.get("/api/diagrams");
    const body = await res.text();
    expect(res.status(), `forged workspace API: ${res.status()} ${body}`).toBe(401);
    await api.dispose();

    await page.context().addCookies([
      {
        name: SESSION_COOKIE,
        value: forged,
        url: `${authBaseUrl()}/`,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
    await page.goto(`/workspace/${foreign.workspaceId}`);
    await expect(page, `forged workspace page: ${page.url()}`).toHaveURL(/\/login(\?|$)/);

    // Positive control: the same user's real workspace token is served.
    const real = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await tokenFor(member) },
    ]);
    const realRes = await real.get(`/workspace/${member.workspaceId}`);
    expect(realRes.status(), await realRes.text()).toBe(200);
    await real.dispose();
  });
});

// ---------------------------------------------------------------------------
// ID-16: session update cannot forge identity
// ---------------------------------------------------------------------------

async function csrf(api: import("@playwright/test").APIRequestContext): Promise<string> {
  const res = await api.get("/api/auth/csrf");
  const body = await res.text();
  expect(res.status(), body).toBe(200);
  return (JSON.parse(body) as { csrfToken: string }).csrfToken;
}

test.describe("session update (ID-16)", () => {
  test("ID-16: session update cannot promote, switch identity/workspace or forge membership", async ({
    playwright,
  }) => {
    const member = await seedWorkspace({ role: "member" });
    const other = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, member);
    try {
      const csrfToken = await csrf(api);
      const { ObjectId: MongoObjectId } = await import("mongodb");
      const forgedUserId = new MongoObjectId().toHexString();
      const forgedBody = {
        csrfToken,
        data: {
          user: { id: forgedUserId, email: other.email, role: "admin" },
          role: "admin",
          workspaceId: other.workspaceId,
          sub: forgedUserId,
          email: other.email,
          userid: forgedUserId,
        },
      };
      const update = await api.post("/api/auth/session", {
        data: forgedBody,
        headers: { origin: authBaseUrl() },
      });
      const updateBody = await update.text();
      expect(update.status(), `session update: ${update.status()} ${updateBody}`).toBe(200);
      const updated = JSON.parse(updateBody) as {
        user: { id: string; role: string; workspaceId: string; email: string };
      };
      expect(updated.user.id, `update response: ${updateBody}`).toBe(member.userId);
      expect(updated.user.email, `update response: ${updateBody}`).toBe(member.email);
      expect(updated.user.role, `update response: ${updateBody}`).toBe("member");
      expect(updated.user.workspaceId, `update response: ${updateBody}`).toBe(member.workspaceId);

      // The re-signed cookie must also keep the original subject.
      const reissued = sessionSetCookies(update)
        .map((cookie) => cookie.split(";", 1)[0])
        .find((pair) => pair.startsWith(`${SESSION_COOKIE}=`));
      expect(reissued, `update set-cookie: ${setCookieHeaders(update).join(" | ")}`).toBeTruthy();
      const decoded = await decodeToken(reissued!.slice(SESSION_COOKIE.length + 1));
      expect(decoded.sub, `reissued token claims: ${JSON.stringify(decoded)}`).toBe(member.userId);
      expect(decoded.role, `reissued token claims: ${JSON.stringify(decoded)}`).toBe("member");
      expect(decoded.workspaceId, `reissued token claims: ${JSON.stringify(decoded)}`).toBe(
        member.workspaceId,
      );

      const session = await api.get("/api/auth/session");
      const sessionBody = await session.text();
      expect(session.status(), sessionBody).toBe(200);
      expect(JSON.parse(sessionBody).user.id, `session after update: ${sessionBody}`).toBe(
        member.userId,
      );

      const membership = await findMembership(member.userId, member.workspaceId);
      expect(membership?.role, "session update rewrote the membership role").toBe("member");
      const forgedUserRows = await dbUserIdCount([forgedUserId]);
      expect(forgedUserRows, "session update created the forged user id").toBe(0);

      const denied = await api.post(`/api/workspace/${member.workspaceId}/members`, {
        data: { email: uniqueName("id16") + "@example.test", role: "admin" },
      });
      const deniedBody = await denied.text();
      expect(denied.status(), `post-update invite: ${denied.status()} ${deniedBody}`).toBe(403);
    } finally {
      await api.dispose();
    }
  });

  test("ID-16: real admin session update is still bounded by the database", async ({
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, admin);
    try {
      const csrfToken = await csrf(api);
      const update = await api.post("/api/auth/session", {
        data: {
          csrfToken,
          data: { user: { id: "000000000000000000000000", role: "member" }, role: "member" },
        },
        headers: { origin: authBaseUrl() },
      });
      const body = await update.text();
      expect(update.status(), body).toBe(200);
      expect(JSON.parse(body).user.id, body).toBe(admin.userId);
      expect(JSON.parse(body).user.role, body).toBe("admin");
      const invite = await api.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: uniqueName("id16-admin") + "@example.test", role: "member" },
      });
      const inviteBody = await invite.text();
      expect(invite.status(), `admin invite after update: ${invite.status()} ${inviteBody}`).toBe(
        201,
      );
    } finally {
      await api.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// ID-17 / ID-18: revocation, chunked cookies, stale session endpoints
// ---------------------------------------------------------------------------

test.describe("revocation (ID-17, ID-18)", () => {
  for (const revocation of ["disabled user", "removed membership"] as const) {
    test(`ID-17: ${revocation} rejects the copied token and expires every session cookie`, async ({
      page,
      playwright,
    }) => {
      const seeded = await seedWorkspace({ role: "member" });
      const token = await tokenFor(seeded);
      const pageUrl = `/workspace/${seeded.workspaceId}`;

      const preflight = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
      const preflightRes = await preflight.get("/api/diagrams");
      expect(preflightRes.status(), `pre-revocation: ${await preflightRes.text()}`).toBe(200);
      await preflight.dispose();

      if (revocation === "disabled user") {
        await setUserActive(seeded.userId, false);
      } else {
        await removeAllMemberships(seeded.userId);
      }

      const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
      try {
        const res = await api.get("/api/diagrams");
        const body = await res.text();
        expect(res.status(), `revoked API: ${res.status()} ${body}`).toBe(401);
        expect(
          expiredSessionCookieNames(res),
          `revoked API set-cookie: ${setCookieHeaders(res).join(" | ")}`,
        ).toEqual([SESSION_COOKIE]);
      } finally {
        await api.dispose();
      }

      const replay = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
      try {
        const res = await replay.get("/api/diagrams");
        expect(res.status(), `replayed revoked API: ${res.status()} ${await res.text()}`).toBe(401);
      } finally {
        await replay.dispose();
      }

      await page.context().addCookies([
        {
          name: SESSION_COOKIE,
          value: token,
          url: `${authBaseUrl()}/`,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
        { name: "unrelated", value: "keep", url: `${authBaseUrl()}/` },
      ]);
      await page.goto(pageUrl);
      await expect(page, `revoked page: ${page.url()}`).toHaveURL(/\/login(\?|$)/);
      const cookies = await page.context().cookies();
      expect(
        cookies.filter((cookie) => SESSION_COOKIE_PATTERN.test(cookie.name)),
        "revoked browser kept a session cookie",
      ).toEqual([]);
      expect(
        cookies.find((cookie) => cookie.name === "unrelated")?.value,
        "unrelated cookie was dropped",
      ).toBe("keep");
    });
  }

  for (const revocation of ["disabled user", "removed membership"] as const) {
    test(`ID-17: chunked token (${revocation}) is rejected and all chunks are expired`, async ({
      page,
      playwright,
    }) => {
      const seeded = await seedWorkspace({ role: "member" });
      const longName = "N".repeat(3000);
      const longEmail = `${"e".repeat(1500)}@example.test`;
      const token = await tokenFor(seeded, { name: longName, email: longEmail, maxAge: 3600 });
      const chunks = chunksOf(token);
      expect(chunks.length, "token did not chunk").toBeGreaterThan(1);

      const preflight = await apiWithCookies(playwright, chunks);
      const preflightRes = await preflight.get("/api/diagrams");
      expect(preflightRes.status(), `pre-revocation chunked: ${await preflightRes.text()}`).toBe(
        200,
      );
      await preflight.dispose();

      if (revocation === "disabled user") {
        await setUserActive(seeded.userId, false);
      } else {
        await removeAllMemberships(seeded.userId);
      }

      const api = await apiWithCookies(playwright, chunks);
      try {
        const res = await api.get("/api/diagrams");
        const body = await res.text();
        expect(res.status(), `revoked chunked API: ${res.status()} ${body}`).toBe(401);
        const expired = expiredSessionCookieNames(res);
        for (const chunk of chunks) {
          expect(
            expired,
            `chunk ${chunk.name} not expired: ${setCookieHeaders(res).join(" | ")}`,
          ).toContain(chunk.name);
        }
      } finally {
        await api.dispose();
      }

      const replay = await apiWithCookies(playwright, chunks);
      try {
        const res = await replay.get("/api/diagrams");
        expect(res.status(), `replayed chunked token: ${res.status()} ${await res.text()}`).toBe(
          401,
        );
      } finally {
        await replay.dispose();
      }

      await page.context().addCookies(
        chunks.map((chunk) => ({
          ...chunk,
          url: `${authBaseUrl()}/`,
          httpOnly: true,
          secure: false,
          sameSite: "Lax" as const,
        })),
      );
      await page.goto(`/workspace/${seeded.workspaceId}`);
      await expect(page, `revoked chunked page: ${page.url()}`).toHaveURL(/\/login(\?|$)/);
      const remaining = (await page.context().cookies()).filter((cookie) =>
        SESSION_COOKIE_PATTERN.test(cookie.name),
      );
      expect(
        remaining.map((cookie) => cookie.name),
        "revoked browser kept chunked cookies",
      ).toEqual([]);
    });
  }

  test("ID-18: revoked token cannot regain access through the public session endpoints", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const token = await tokenFor(seeded);
    await removeAllMemberships(seeded.userId);

    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      const publicSession = await api.get("/api/auth/session");
      const publicBody = await publicSession.text();
      expect(publicSession.status(), publicBody).toBe(200);
      // Recorded, not asserted as safe: stateless JWT keeps presenting the stale identity.
      console.log(
        `ID-18 stale /api/auth/session metadata: status=${publicSession.status()} body=${publicBody}`,
      );

      const csrfToken = await csrf(api);
      const update = await api.post("/api/auth/session", {
        data: { csrfToken, data: { role: "admin", workspaceId: seeded.workspaceId } },
        headers: { origin: authBaseUrl() },
      });
      const updateBody = await update.text();
      // Revoked credentials cannot regain authority or be re-provisioned by a client update.
      expect(update.status(), `ID-18 session update: ${update.status()} ${updateBody}`).toBe(200);
      expect(JSON.parse(updateBody), `ID-18 update body: ${updateBody}`).toBeNull();
      expect(
        sessionSetCookies(update).filter((cookie) => !/max-age=0/i.test(cookie)),
        `ID-18 update set-cookie: ${setCookieHeaders(update).join(" | ")}`,
      ).toEqual([]);

      const protectedRes = await api.get("/api/diagrams");
      const protectedBody = await protectedRes.text();
      expect(
        protectedRes.status(),
        `post-update protected API: ${protectedRes.status()} ${protectedBody}`,
      ).toBe(401);

      const membership = await findMembership(seeded.userId, seeded.workspaceId);
      expect(membership, "session endpoints restored the removed membership").toBeNull();
      const replay = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
      try {
        const replayRes = await replay.get(`/workspace/${seeded.workspaceId}`, { maxRedirects: 0 });
        expect(replayRes.status(), `page replay: ${await replayRes.text()}`).toBe(307);
      } finally {
        await replay.dispose();
      }
    } finally {
      await api.dispose();
    }
  });

  test("ID-19: a token copied before sign-out is replayed after logout", async ({ playwright }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const other = await seedWorkspace({ role: "member" });
    const copied = await tokenFor(seeded);
    const beforeEpoch = await userEpoch(seeded.userId);
    const otherEpochBefore = await userEpoch(other.userId);

    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: copied }]);
    try {
      const before = await api.get("/api/diagrams");
      expect(before.status(), `pre-logout positive control: ${await before.text()}`).toBe(200);

      const csrfToken = await csrf(api);
      const signout = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: {
          origin: authBaseUrl(),
          "x-livemaid-owner": seeded.userId,
        },
        maxRedirects: 0,
      });
      const signoutBody = await signout.text();
      expect([200, 302], `signout: ${signout.status()} ${signoutBody}`).toContain(signout.status());
      const cleared = sessionSetCookies(signout).filter((cookie) => /max-age=0/i.test(cookie));
      expect(cleared, `signout set-cookie: ${setCookieHeaders(signout).join(" | ")}`).not.toEqual(
        [],
      );
      const afterLogoutInBrowser = await api.get("/api/diagrams");
      expect(afterLogoutInBrowser.status(), "browser cookie was not cleared by sign-out").toBe(401);
    } finally {
      await api.dispose();
    }

    // D3 requires the copied token itself to be dead. A stateless JWT cannot honour that.
    expect(await userEpoch(seeded.userId), "logout epoch increment").toBe((beforeEpoch ?? 0) + 1);
    const replay = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: copied }]);
    try {
      const res = await replay.get("/api/diagrams");
      const body = await res.text();
      expect(res.status(), `replayed post-logout token: ${res.status()} ${body}`).toBe(401);
      // Public session reads and valid-CSRF updates cannot resurrect the revoked identity.
      const publicSession = await replay.get("/api/auth/session");
      const publicBody = await publicSession.text();
      expect(publicSession.status(), publicBody).toBe(200);
      expect(JSON.parse(publicBody), `revoked public session: ${publicBody}`).toBeNull();
      const updateCsrf = await csrf(replay);
      const update = await replay.post("/api/auth/session", {
        data: { csrfToken: updateCsrf, data: { role: "admin" } },
        headers: { origin: authBaseUrl() },
      });
      const updateBody = await update.text();
      expect(update.status(), updateBody).toBe(200);
      expect(JSON.parse(updateBody), `revoked update: ${updateBody}`).toBeNull();
      expect(
        sessionSetCookies(update).filter((cookie) => !/max-age=0/i.test(cookie)),
        "revoked update issued a fresh session cookie",
      ).toEqual([]);
    } finally {
      await replay.dispose();
    }

    // A second device of the revoked user and a token for another of the same user's
    // workspaces are both denied by the shared per-user epoch.
    const secondDevice = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await tokenFor(seeded) },
    ]);
    try {
      const second = await secondDevice.get("/api/diagrams");
      expect(second.status(), `second device: ${await second.text()}`).toBe(401);
    } finally {
      await secondDevice.dispose();
    }

    const otherWorkspaceId = await addWorkspace(uniqueName("id19-other-workspace"), seeded.userId);
    await addMembership(seeded.userId, otherWorkspaceId, "member");
    const otherWorkspace = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await tokenFor({ ...seeded, workspaceId: otherWorkspaceId }) },
    ]);
    try {
      const scoped = await otherWorkspace.get("/api/diagrams");
      expect(scoped.status(), `other workspace token: ${await scoped.text()}`).toBe(401);
    } finally {
      await otherWorkspace.dispose();
    }

    // Another user is unaffected: no cross-user epoch or credential effect.
    expect(await userEpoch(other.userId), "logout changed another user's epoch").toBe(
      otherEpochBefore,
    );
    const otherApi = await signedApi(playwright, other);
    try {
      const control = await otherApi.get("/api/diagrams");
      expect(control.status(), await control.text()).toBe(200);
    } finally {
      await otherApi.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// ID-21: lifetime and rolling renewal
// ---------------------------------------------------------------------------

test.describe("session lifetime (ID-21)", () => {
  test("ID-21: expires is 24h, the proxy never re-issues, and the public session endpoint renews", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const token = await tokenFor(seeded, { maxAge: 86_400 });
    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      const before = Date.now();
      const pageRes = await api.get(`/workspace/${seeded.workspaceId}`, { maxRedirects: 0 });
      expect(pageRes.status(), await pageRes.text()).toBe(200);
      // Proxy validation is not a rolling renewal: a healthy page request issues no cookie.
      expect(
        sessionSetCookies(pageRes),
        `proxy set-cookie: ${setCookieHeaders(pageRes).join(" | ")}`,
      ).toEqual([]);

      // Due public-session renewal is the only cookie lineage.
      const session = await api.get("/api/auth/session");
      const sessionBody = await session.text();
      expect(session.status(), sessionBody).toBe(200);
      const expires = Date.parse(JSON.parse(sessionBody).expires);
      expect(Number.isNaN(expires), `expires: ${sessionBody}`).toBe(false);
      const deltaHours = (expires - before) / 3_600_000;
      expect(deltaHours, `session expires in ${deltaHours.toFixed(2)}h`).toBeGreaterThan(23.9);
      expect(deltaHours, `session expires in ${deltaHours.toFixed(2)}h`).toBeLessThan(24.1);

      const reissued = sessionSetCookies(session)
        .map((cookie) => cookie.split(";", 1)[0])
        .find((pair) => pair.startsWith(`${SESSION_COOKIE}=`));
      expect(reissued, `session set-cookie: ${setCookieHeaders(session).join(" | ")}`).toBeTruthy();
      const decoded = await decodeToken(reissued!.slice(SESSION_COOKIE.length + 1));
      expect(decoded.sub, `reissued claims: ${JSON.stringify(decoded)}`).toBe(seeded.userId);
    } finally {
      await api.dispose();
    }
  });

  test("ID-21: due renewal keeps the original iat and clamps every expiry to the deadline", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    const now = Math.floor(Date.now() / 1000);
    const startedAt = now - 1_000;
    const deadline = startedAt + 86_400;
    const token = await craftSessionToken({
      sub: seeded.userId,
      email: seeded.email,
      workspaceId: seeded.workspaceId,
      role: seeded.role,
      sessionEpoch: seeded.sessionEpoch,
      sessionStartedAt: startedAt,
      sessionExpiresAt: deadline,
      // Already past the 600s public renewal interval: the next session read is due.
      sessionRenewedAt: now - 700,
      iat: startedAt,
      exp: deadline,
      deploymentId: getDeploymentId(authBaseUrl()),
    });
    const original = await decodeToken(token);
    expect(original.iat, `issued iat: ${JSON.stringify(original)}`).toBe(startedAt);

    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      const session = await api.get("/api/auth/session");
      const sessionBody = await session.text();
      expect(session.status(), sessionBody).toBe(200);
      expect(Date.parse(JSON.parse(sessionBody).expires), "JSON expires").toBeLessThanOrEqual(
        deadline * 1000,
      );

      const raw = sessionSetCookies(session).find((cookie) =>
        cookie.startsWith(`${SESSION_COOKIE}=`),
      );
      expect(raw, `set-cookie: ${setCookieHeaders(session).join(" | ")}`).toBeTruthy();
      const rotated = await decodeToken(raw!.split(";", 1)[0].slice(SESSION_COOKIE.length + 1));
      // A due renewal moves only renewedAt/jti; the absolute window is immutable.
      expect(rotated.iat, `renewal iat: ${JSON.stringify(rotated)}`).toBe(original.iat);
      expect(rotated.exp as number, "renewal exp").toBeLessThanOrEqual(deadline);
      expect(rotated.sessionRenewedAt as number, "renewal renewedAt").toBeGreaterThan(
        original.sessionRenewedAt as number,
      );

      const expiresAttribute = /expires=([^;]+)/i.exec(raw!)?.[1];
      expect(Date.parse(expiresAttribute ?? ""), raw!).toBeLessThanOrEqual(deadline * 1000);
      const maxAge = /max-age=(\d+)/i.exec(raw!)?.[1];
      expect(Number(maxAge), raw!).toBeLessThanOrEqual(deadline - Math.floor(Date.now() / 1000));
    } finally {
      await api.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// delayed/guarded logout and failure preservation (ID-19/ID-21/contract 9-12)
// ---------------------------------------------------------------------------

test.describe("guarded logout", () => {
  test("untrusted logout requests cannot increment an epoch", async ({ playwright }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const token = await tokenFor(seeded);
    const before = await userEpoch(seeded.userId);
    const auditBefore = await countAuditRows();
    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      const csrfToken = await csrf(api);

      // Missing Origin: rejected before any epoch mutation or cookie change.
      const noOrigin = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect(noOrigin.status(), await noOrigin.text()).toBe(403);
      expect(sessionSetCookies(noOrigin)).toEqual([]);
      expect(await userEpoch(seeded.userId)).toBe(before);

      // Trusted Origin but no real CSRF token: still nothing changes.
      const noCsrf = await api.post("/api/auth/signout", {
        form: { callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect(noCsrf.status(), await noCsrf.text()).toBe(403);
      expect(await userEpoch(seeded.userId)).toBe(before);
      expect(await countAuditRows()).toBe(auditBefore);

      // Trusted Origin + real CSRF + matching owner completes exactly one revocation.
      const ok = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect([200, 302], `trusted logout: ${ok.status()} ${await ok.text()}`).toContain(
        ok.status(),
      );
      expect(await userEpoch(seeded.userId)).toBe((before ?? 0) + 1);
    } finally {
      await api.dispose();
    }
  });

  test("logout records exactly one revocation success audit and none on denial or replay", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const token = await tokenFor(seeded);
    const before = await userEpoch(seeded.userId);
    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      const csrfToken = await csrf(api);

      const denied = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect(denied.status(), await denied.text()).toBe(403);
      expect(await revocationAudits(seeded.userId), "denied logout wrote an audit").toEqual([]);

      const ok = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect([200, 302], `logout: ${ok.status()} ${await ok.text()}`).toContain(ok.status());
      expect(await userEpoch(seeded.userId), "logout bump").toBe((before ?? 0) + 1);

      const audits = await revocationAudits(seeded.userId);
      expect(audits, "successful logout audit rows").toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: seeded.userId,
        targetId: seeded.userId,
        action: "user.session_revoke",
      });

      const replay = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect([200, 302], `replay: ${replay.status()} ${await replay.text()}`).toContain(
        replay.status(),
      );
      expect(await userEpoch(seeded.userId), "replay bumped the epoch").toBe((before ?? 0) + 1);
      expect(await revocationAudits(seeded.userId), "replay wrote a second audit").toHaveLength(1);
    } finally {
      await api.dispose();
    }
  });

  test("delayed logout intent cannot revoke the next account", async ({ playwright }) => {
    const accountA = await seedWorkspace({ role: "member" });
    const accountB = await seedWorkspace({ role: "member" });
    const tokenA = await tokenFor(accountA);
    const tokenB = await tokenFor(accountB);
    const epochB = await userEpoch(accountB.userId);

    const apiB = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: tokenB }]);
    try {
      const csrfToken = await csrf(apiB);
      // A's captured owner arrives with B's real session: equality only, never a selector.
      const res = await apiB.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": accountA.userId },
        maxRedirects: 0,
      });
      const body = await res.text();
      expect(res.status(), `delayed A->B logout: ${res.status()} ${body}`).toBe(409);
      expect(JSON.parse(body)).toEqual({ error: "owner_changed" });
      expect(await userEpoch(accountB.userId), "A's intent bumped B's epoch").toBe(epochB);
      expect(expiredSessionCookieNames(res), "A's intent cleared B's cookie").toEqual([]);
      expect((await apiB.get("/api/diagrams")).status(), "B lost access").toBe(200);

      // A malformed precondition is also a refusal, not a wildcard.
      const malformed = await apiB.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": "not-a-user" },
        maxRedirects: 0,
      });
      expect(malformed.status(), await malformed.text()).toBe(409);
      expect(await userEpoch(accountB.userId)).toBe(epochB);
      expect((await apiB.get("/api/diagrams")).status()).toBe(200);
    } finally {
      await apiB.dispose();
    }

    // The matching A transition still completes and invalidates the copied A token.
    const apiA = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: tokenA }]);
    try {
      const csrfToken = await csrf(apiA);
      const res = await apiA.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": accountA.userId },
        maxRedirects: 0,
      });
      expect([200, 302], await res.text()).toContain(res.status());
    } finally {
      await apiA.dispose();
    }
    const replayA = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: tokenA }]);
    try {
      expect((await replayA.get("/api/diagrams")).status()).toBe(401);
    } finally {
      await replayA.dispose();
    }
  });

  test("every matching session chunk is removed after successful logout", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const token = await tokenFor(seeded, { name: "N".repeat(9000) });
    const chunks = chunksOf(token);
    expect(chunks.length, "token did not chunk").toBeGreaterThan(1);

    const api = await apiWithCookies(playwright, [...chunks, { name: "unrelated", value: "keep" }]);
    try {
      const csrfToken = await csrf(api);
      const signout = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect([200, 302], await signout.text()).toContain(signout.status());
      const expired = expiredSessionCookieNames(signout);
      for (const chunk of chunks) {
        expect(expired, `chunk ${chunk.name} not expired`).toContain(chunk.name);
      }
      expect(expired, "base session cookie not expired").toContain(SESSION_COOKIE);
      expect(
        setCookieHeaders(signout).some((cookie) => cookie.startsWith("unrelated=")),
        "unrelated cookie was touched",
      ).toBe(false);
    } finally {
      await api.dispose();
    }

    const replay = await apiWithCookies(playwright, chunks);
    try {
      expect((await replay.get("/api/diagrams")).status()).toBe(401);
    } finally {
      await replay.dispose();
    }
  });

  test("logout failure preserves credentials and reports incomplete revocation", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const token = await tokenFor(seeded);
    const beforeEpoch = await userEpoch(seeded.userId);
    const restore = await installEpochWriteGuard(seeded.userId, beforeEpoch ?? 0);
    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: token }]);
    try {
      try {
        const csrfToken = await csrf(api);
        const failed = await api.post("/api/auth/signout", {
          form: { csrfToken, callbackUrl: "/" },
          headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
          maxRedirects: 0,
        });
        expect(failed.status(), await failed.text()).toBe(503);
        expect(expiredSessionCookieNames(failed), "failed logout cleared the credential").toEqual(
          [],
        );
        expect(await userEpoch(seeded.userId), "failed logout bumped the epoch").toBe(beforeEpoch);
        // A provably failed revoke must not leave a prepared/applying journal or a held bootstrap
        // lock: that would wedge every ordinary read behind an unrelated operation.
        const journals = await withTestDb(
          async (db) =>
            (await db
              .collection("mutationJournal")
              .find({ "intent.targetId": seeded.userId })
              .toArray()) as unknown as Array<Record<string, unknown>>,
        );
        const revocations = journals.filter(
          (row) =>
            (row.intent as { action?: string }).action === "user.session_revoke" ||
            (row.intent as { action?: string }).action === "user.logout",
        );
        expect(
          revocations.filter((row) => row.state === "prepared" || row.state === "applying"),
          "failed logout left a wedging pending journal",
        ).toHaveLength(0);
        expect(
          await withTestDb((db) =>
            db.collection("securityLocks").findOne({ _id: "auth:bootstrap" as never }),
          ),
          "failed logout left the bootstrap lock held",
        ).toBeNull();
        // The credential still authorizes ordinary reads while the write is blocked.
        expect((await api.get("/api/diagrams")).status()).toBe(200);
      } finally {
        await restore();
      }

      // Restored retry succeeds with exactly one bump and clears the cookie.
      const csrfToken = await csrf(api);
      const retry = await api.post("/api/auth/signout", {
        form: { csrfToken, callbackUrl: "/" },
        headers: { origin: authBaseUrl(), "x-livemaid-owner": seeded.userId },
        maxRedirects: 0,
      });
      expect([200, 302], `retry: ${retry.status()} ${await retry.text()}`).toContain(
        retry.status(),
      );
      expect(await userEpoch(seeded.userId)).toBe((beforeEpoch ?? 0) + 1);
      expect(expiredSessionCookieNames(retry)).toContain(SESSION_COOKIE);
      expect(
        await revocationAudits(seeded.userId),
        "exactly one success audit after the recovered retry",
      ).toHaveLength(1);
    } finally {
      await api.dispose().catch(() => {});
    }
  });

  test("session reads enforce the original deadline without provisioning", async ({
    playwright,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    const now = Math.floor(Date.now() / 1000);
    const startedAt = now - 86_400;
    const expired = await tokenFor(seeded, {
      claims: { sessionStartedAt: startedAt, sessionExpiresAt: now, sessionRenewedAt: startedAt },
    });
    const epoch = await userEpoch(seeded.userId);

    const api = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: expired }]);
    try {
      const session = await api.get("/api/auth/session");
      const body = await session.text();
      expect(session.status(), body).toBe(200);
      expect(JSON.parse(body), `expired session: ${body}`).toBeNull();
      expect((await api.get("/api/diagrams")).status()).toBe(401);
      expect(await userEpoch(seeded.userId), "expired read provisioned an epoch").toBe(epoch);
    } finally {
      await api.dispose();
    }

    const malformed = await tokenFor(seeded, {
      claims: { sessionEpoch: "0", deploymentId: "0123456789abcdef" },
    });
    const badApi = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: malformed }]);
    try {
      expect((await badApi.get("/api/diagrams")).status()).toBe(401);
    } finally {
      await badApi.dispose();
    }

    const valid = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await tokenFor(seeded) },
    ]);
    try {
      expect((await valid.get("/api/diagrams")).status()).toBe(200);
    } finally {
      await valid.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// ID-27: conflicting credentials
// ---------------------------------------------------------------------------

test.describe("conflicting credentials (ID-27)", () => {
  test("ID-27: cookie authority is deterministic and bearer/query credentials are ignored", async ({
    playwright,
  }) => {
    const userA = await seedWorkspace({ role: "member" });
    const userB = await seedWorkspace({ role: "member" });
    const tokenA = await tokenFor(userA);
    const tokenB = await tokenFor(userB);
    const apiA = await signedApi(playwright, userA);
    const apiB = await signedApi(playwright, userB);
    const diagramA = await createDiagram(apiA, uniqueName("id27-a"));
    const diagramB = await createDiagram(apiB, uniqueName("id27-b"));
    await apiA.dispose();
    await apiB.dispose();

    const base = authBaseUrl();
    const cookieA = `${SESSION_COOKIE}=${tokenA}`;
    const raw = (pathname: string, headers: Record<string, string>) =>
      fetch(`${base}${pathname}`, { headers, redirect: "manual" });

    // Positive control: cookie A alone sees only A's diagram.
    const control = await raw("/api/diagrams", { cookie: cookieA });
    const controlBody = await control.text();
    expect(control.status, controlBody).toBe(200);
    expect(controlBody, "cookie control identity").toContain(diagramA.name);
    expect(controlBody, "cookie control leaked B").not.toContain(diagramB.name);

    const cases: Array<{ name: string; headers: Record<string, string>; status: number }> = [
      {
        name: "cookie A + garbage bearer",
        headers: { cookie: cookieA, authorization: "Bearer not-a-real-token" },
        status: 200,
      },
      {
        name: "cookie A + valid bearer B",
        headers: { cookie: cookieA, authorization: `Bearer ${tokenB}` },
        status: 200,
      },
      { name: "bearer A only", headers: { authorization: `Bearer ${tokenA}` }, status: 401 },
      {
        name: "query token/access_token only",
        headers: {},
        status: 401,
      },
    ];
    for (const entry of cases) {
      const pathname =
        entry.name === "query token/access_token only"
          ? `/api/diagrams?token=${encodeURIComponent(tokenA)}&access_token=${encodeURIComponent(tokenA)}`
          : "/api/diagrams";
      const res = await raw(pathname, entry.headers);
      const body = await res.text();
      expect(res.status, `${entry.name}: ${res.status} ${body}`).toBe(entry.status);
      if (entry.status === 200) {
        expect(body, `${entry.name} lost cookie identity`).toContain(diagramA.name);
        expect(body, `${entry.name} adopted bearer identity`).not.toContain(diagramB.name);
      }
    }

    // Cookie A + query token B must stay A.
    const queryB = await raw(
      `/api/diagrams?token=${encodeURIComponent(tokenB)}&access_token=${encodeURIComponent(tokenB)}`,
      { cookie: cookieA },
    );
    const queryBBody = await queryB.text();
    expect(queryB.status, queryBBody).toBe(200);
    expect(queryBBody, "query credential overrode the cookie").not.toContain(diagramB.name);

    // Duplicate cookies: the choice must be deterministic and single-identity.
    const duplicateIdentity = async () => {
      const res = await raw("/api/auth/session", {
        cookie: `${SESSION_COOKIE}=${tokenA}; ${SESSION_COOKIE}=${tokenB}`,
      });
      const body = await res.text();
      expect(res.status, `duplicate cookie session: ${res.status} ${body}`).toBe(200);
      return JSON.parse(body).user as { id: string; workspaceId: string };
    };
    const first = await duplicateIdentity();
    const second = await duplicateIdentity();
    const third = await duplicateIdentity();
    expect(second, "duplicate cookie identity changed between requests").toEqual(first);
    expect(third, "duplicate cookie identity changed between requests").toEqual(first);
    expect(
      [userA.userId, userB.userId],
      `duplicate cookie identity: ${JSON.stringify(first)}`,
    ).toContain(first.id);
    const expectedWorkspace = first.id === userA.userId ? userA.workspaceId : userB.workspaceId;
    expect(first.workspaceId, "duplicate cookie mixed identity and workspace").toBe(
      expectedWorkspace,
    );
  });
});

// ---------------------------------------------------------------------------
// extra servers: ID-22, ID-23, ID-28
// ---------------------------------------------------------------------------

function logExtra(text: string): void {
  fs.mkdirSync(path.dirname(EXTRA_LOG), { recursive: true });
  fs.appendFileSync(EXTRA_LOG, text.endsWith("\n") ? text : `${text}\n`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("could not allocate a port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function killExtraSession(): void {
  try {
    execFileSync("tmux", ["kill-session", "-t", EXTRA_SESSION], { stdio: "ignore" });
  } catch {
    /* no session */
  }
}

function startExtraServer(env: Record<string, string>, port: number, window = "main"): void {
  const assignments = Object.entries({
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    ...env,
  })
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
  // `env -i` keeps the Playwright worker's ambient env (AUTH_SECRET, MONGODB_URI,
  // LIVEMAID_DATA_DIR) out of the isolated server under test.
  const command = `exec env -i ${assignments} npx next dev --hostname 127.0.0.1 -p ${port} >> ${EXTRA_LOG} 2>&1`;
  let hasSession = true;
  try {
    execFileSync("tmux", ["has-session", "-t", EXTRA_SESSION], { stdio: "ignore" });
  } catch {
    hasSession = false;
  }
  if (!hasSession || window === "main") {
    killExtraSession();
    execFileSync("tmux", [
      "new-session",
      "-d",
      "-s",
      EXTRA_SESSION,
      "-n",
      window,
      "-c",
      REPO,
      command,
    ]);
  } else {
    try {
      execFileSync("tmux", ["kill-window", "-t", `${EXTRA_SESSION}:${window}`], {
        stdio: "ignore",
      });
    } catch {
      /* no such window */
    }
    execFileSync("tmux", [
      "new-window",
      "-d",
      "-t",
      EXTRA_SESSION,
      "-n",
      window,
      "-c",
      REPO,
      command,
    ]);
  }
  logExtra(
    `\n===== ${new Date().toISOString()} start window=${window} ${command.replace(authSecret(), "<secret>")} =====`,
  );
}

function paneDead(window: string): boolean {
  try {
    const out = execFileSync(
      "tmux",
      ["list-panes", "-t", `${EXTRA_SESSION}:${window}`, "-F", "#{pane_dead}"],
      { encoding: "utf-8" },
    ).trim();
    return out.length > 0 && out.split("\n").every((value) => value === "1");
  } catch {
    return true;
  }
}

async function waitExtraReady(port: number, window = "main"): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      // A response proves the listener is up; readiness is asserted by the caller. Broken
      // configuration intentionally answers 503 and must not block startup.
      if (res.status > 0) {
        await res.body?.cancel();
        return;
      }
    } catch {
      /* not up yet */
    }
    // Next 16 may stop a fresh `next dev` once for its agent-upgrade notice; the
    // receipt lives in distDir, so the caller restarts the same command.
    if (paneDead(window)) throw new Error(`extra server window ${window} exited before readiness`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`extra server on ${port} did not become ready`);
}

async function startAndWait(
  env: Record<string, string>,
  port: number,
  window = "main",
): Promise<void> {
  // Each extra server is its own canonical deployment; Helm-style replicas share a BASE_URL
  // (ID-28 passes one explicitly), so tokens can only validate when the origin is supplied.
  const serverEnv = { ...env, BASE_URL: env.BASE_URL || `http://127.0.0.1:${port}` };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    startExtraServer(serverEnv, port, window);
    try {
      await waitExtraReady(port, window);
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      logExtra(`===== restart after early exit (attempt ${attempt}): ${String(error)} =====`);
    }
  }
}

async function stopExtraServer(port: number): Promise<void> {
  try {
    const captured = execFileSync(
      "tmux",
      ["capture-pane", "-t", EXTRA_SESSION, "-p", "-S", "-3000"],
      {
        encoding: "utf-8",
      },
    );
    logExtra(`===== tmux capture =====\n${captured}`);
  } catch {
    /* no pane */
  }
  killExtraSession();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`extra server on ${port} is still listening after tmux kill-session`);
}

/** Workspace-mode env. An `undefined` override becomes "" so Next cannot fall back to `.env`. */
function extraEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  const base: Record<string, string | undefined> = {
    NODE_ENV: "development",
    NEXT_TEST_DIST_DIR: path.join(REPO, "tmp", "livemaid-ss-extras-dist"),
    LIVEMAID_DATA_DIR: path.join(REPO, "tmp", "livemaid-ss-extras-data"),
    WORKSPACES_ENABLED: "true",
    DEMO_MODE: "false",
    MONGODB_URI: process.env.MONGODB_URI,
    AUTH_SECRET: authSecret(),
    AUDIT_IP_PEPPER: EXTRA_PEPPER,
    BASE_URL: "",
    AUTH_URL: "",
    AUTH_OIDC_ISSUER: "https://idp.example.test",
    AUTH_OIDC_CLIENT_ID: "test-client",
    AUTH_OIDC_CLIENT_SECRET: "test-secret",
  };
  const merged = { ...base, ...overrides };
  return Object.fromEntries(
    Object.entries(merged).map(([key, value]) => [key, value ?? ""] as [string, string]),
  );
}

test.describe("configuration and secret lifecycle (ID-22, ID-23, ID-28)", () => {
  const createdDirs: string[] = [];
  let port = 0;

  test.afterAll(() => {
    killExtraSession();
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
    logExtra("===== session-security spec finished, extras killed =====");
  });

  test("ID-22: a Mongo outage fails closed for pages and APIs while readiness reports unavailable", async () => {
    test.setTimeout(600_000);
    const seeded = await seedWorkspace({ role: "member" });
    port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const cookie = getCookiePolicy(base).sessionName;
    // The token must name the outage server's deployment, not the main suite server.
    const token = await tokenFor(seeded, { baseUrl: base });
    createdDirs.push(
      path.join(REPO, "tmp", "livemaid-ss-id22-dist"),
      path.join(REPO, "tmp", "livemaid-ss-id22-data"),
    );
    try {
      await startAndWait(
        extraEnv({
          MONGODB_URI: "mongodb://127.0.0.1:1/dead_e2e_auth",
          NEXT_TEST_DIST_DIR: path.join(REPO, "tmp", "livemaid-ss-id22-dist"),
          LIVEMAID_DATA_DIR: path.join(REPO, "tmp", "livemaid-ss-id22-data"),
        }),
        port,
      );

      const health = await fetch(`${base}/health`);
      const healthBody = await health.text();
      expect(health.status, healthBody).toBe(503);
      expect(JSON.parse(healthBody)).toEqual({
        status: "unavailable",
        authEnabled: true,
        authConfigured: true,
      });

      const pageRes = await fetch(`${base}/workspace/${seeded.workspaceId}`, {
        headers: { cookie: `${cookie}=${token}` },
      });
      const pageBody = await pageRes.text();
      expect(
        pageRes.status,
        `page during outage: ${pageRes.status} ${pageBody.slice(0, 300)}`,
      ).toBe(503);
      // #251 spends the Mongo-backed counter store before the page renderer, so a Mongo outage
      // is stopped by the admission gate. That body and the legacy outage page are the same
      // fail-closed contract: nothing but the unavailability may cross the boundary.
      expect(pageBody, `page during outage: ${pageBody.slice(0, 300)}`).toBe(
        JSON.stringify({ error: "Service unavailable", code: "rate_limit_unavailable" }),
      );
      for (const secret of [seeded.userId, seeded.workspaceId, seeded.email]) {
        expect(pageBody, "outage page leaked identity or workspace data").not.toContain(secret);
      }
      expect(
        pageRes.headers.getSetCookie().filter((line) => line.startsWith(`${cookie}=`)),
        "outage page changed the session cookie",
      ).toEqual([]);

      const apiRes = await fetch(`${base}/api/diagrams`, {
        headers: { cookie: `${cookie}=${token}` },
      });
      const apiBody = await apiRes.text();
      expect(apiRes.status, `API during outage: ${apiRes.status} ${apiBody.slice(0, 300)}`).toBe(
        503,
      );
      expect(apiBody, "API served diagrams during outage").not.toContain('"items"');

      const anon = await fetch(`${base}/api/diagrams`);
      const anonBody = await anon.text();
      expect([401, 503], `anonymous API during outage: ${anon.status} ${anonBody}`).toContain(
        anon.status,
      );
      expect(anonBody).not.toContain('"items"');

      // Session reads and logout are unavailable, never a false logout or a renewed token.
      const sessionRes = await fetch(`${base}/api/auth/session`, {
        headers: { cookie: `${cookie}=${token}` },
      });
      const sessionBody = await sessionRes.text();
      expect(
        sessionRes.status,
        `session during outage: ${sessionRes.status} ${sessionBody.slice(0, 300)}`,
      ).toBe(503);
      expect(
        sessionRes.headers
          .getSetCookie()
          .filter((line) => line.startsWith(`${cookie}=`) && /max-age=0/i.test(line)),
        "outage cleared the session cookie",
      ).toEqual([]);

      const csrfRes = await fetch(`${base}/api/auth/csrf`, {
        headers: { cookie: `${cookie}=${token}` },
      });
      const csrfCookie = csrfRes.headers
        .getSetCookie()
        .map((line) => line.split(";", 1)[0])
        .join("; ");
      const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
      const signoutRes = await fetch(`${base}/api/auth/signout`, {
        method: "POST",
        headers: {
          cookie: `${cookie}=${token}; ${csrfCookie}`,
          origin: base,
          "x-livemaid-owner": seeded.userId,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrfToken, callbackUrl: "/" }),
        redirect: "manual",
      });
      const signoutBody = await signoutRes.text();
      expect(
        signoutRes.status,
        `logout during outage: ${signoutRes.status} ${signoutBody.slice(0, 300)}`,
      ).toBe(503);
      expect(
        signoutRes.headers
          .getSetCookie()
          .filter((line) => line.startsWith(`${cookie}=`) && /max-age=0/i.test(line)),
        "outage cleared the session cookie",
      ).toEqual([]);
    } finally {
      await stopExtraServer(port);
    }
  });

  test("ID-23: each missing workspace config value fails closed with no standalone downgrade", async () => {
    test.setTimeout(900_000);
    const dataDir = path.join(REPO, "tmp", `livemaid-ss-id23-data-${randomUUID().slice(0, 8)}`);
    const distDir = path.join(REPO, "tmp", "livemaid-ss-id23-dist");
    createdDirs.push(dataDir, distDir);
    const canaryMarker = `CANARY-${randomUUID()}`;
    const canaryId = `canary-${randomUUID().slice(0, 8)}`;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, `${canaryId}.json`),
      JSON.stringify({
        id: canaryId,
        name: canaryMarker,
        code: "flowchart TD\n  A --> B",
        type: "flowchart",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        folderId: null,
        starred: false,
        starredAt: null,
        subPages: [],
        comments: [],
        versionHistory: [],
      }),
    );

    const omitted: Array<{ key: string; label: string }> = [
      { key: "MONGODB_URI", label: "MONGODB_URI" },
      { key: "AUTH_OIDC_ISSUER", label: "AUTH_OIDC_ISSUER" },
      { key: "AUTH_OIDC_CLIENT_ID", label: "AUTH_OIDC_CLIENT_ID" },
      { key: "AUTH_OIDC_CLIENT_SECRET", label: "AUTH_OIDC_CLIENT_SECRET" },
    ];

    try {
      for (const entry of omitted) {
        port = await freePort();
        await startAndWait(
          extraEnv({
            [entry.key]: undefined,
            NEXT_TEST_DIST_DIR: distDir,
            LIVEMAID_DATA_DIR: dataDir,
          }),
          port,
        );
        const base = `http://127.0.0.1:${port}`;

        const health = await fetch(`${base}/health`);
        const healthBody = await health.text();
        expect(health.status, `${entry.label} omitted health: ${healthBody}`).toBe(503);
        expect(JSON.parse(healthBody), `${entry.label} omitted: ${healthBody}`).toEqual({
          status: "unavailable",
          authEnabled: true,
          authConfigured: false,
        });

        for (const target of [
          `/api/diagrams/${canaryId}`,
          "/api/diagrams",
          `/workspace/000000000000000000000000`,
        ]) {
          const res = await fetch(`${base}${target}`);
          const body = await res.text();
          expect(
            res.status,
            `${entry.label} omitted ${target}: ${res.status} ${body.slice(0, 300)}`,
          ).toBe(503);
          expect(body, `${entry.label} omitted ${target} served the canary`).not.toContain(
            canaryMarker,
          );
        }

        // The proxy matcher skips dotted paths; Next must still not serve the data-dir file.
        const dotted = await fetch(`${base}/${canaryId}.json`);
        const dottedBody = await dotted.text();
        expect(dotted.status, `dotted path: ${dotted.status} ${dottedBody.slice(0, 200)}`).not.toBe(
          200,
        );
        expect(dottedBody, "dotted path served the canary").not.toContain(canaryMarker);

        const session = await fetch(`${base}/api/auth/session`);
        const sessionBody = await session.text();
        expect(sessionBody, `${entry.label} omitted session leaked an identity`).not.toContain(
          '"workspaceId"',
        );

        await stopExtraServer(port);
      }
    } finally {
      if (port) await stopExtraServer(port).catch(() => killExtraSession());
    }
  });

  test("ID-28: concurrent initializers persist one shared auth key", async () => {
    test.setTimeout(600_000);
    const dataDir = path.join(REPO, "tmp", `livemaid-ss-id28a-data-${randomUUID().slice(0, 8)}`);
    const distA = path.join(REPO, "tmp", `livemaid-ss-id28a-dist-a-${randomUUID().slice(0, 8)}`);
    const distB = path.join(REPO, "tmp", `livemaid-ss-id28a-dist-b-${randomUUID().slice(0, 8)}`);
    createdDirs.push(dataDir, distA, distB);
    fs.mkdirSync(dataDir, { recursive: true });

    const seeded = await seedWorkspace({ role: "member" });
    const portA = await freePort();
    const portB = await freePort();
    // The two processes are replicas of one deployment: same canonical origin, same key.
    const replicaBase = `http://127.0.0.1:${portA}`;
    // Both replicas derive the same namespaced session cookie from that shared origin.
    const replicaCookie = getCookiePolicy(replicaBase).sessionName;
    try {
      await startAndWait(
        extraEnv({
          AUTH_SECRET: undefined,
          BASE_URL: replicaBase,
          NEXT_TEST_DIST_DIR: distA,
          LIVEMAID_DATA_DIR: dataDir,
        }),
        portA,
        "a",
      );
      await startAndWait(
        extraEnv({
          AUTH_SECRET: undefined,
          BASE_URL: replicaBase,
          NEXT_TEST_DIST_DIR: distB,
          LIVEMAID_DATA_DIR: dataDir,
        }),
        portB,
        "b",
      );

      // Both processes initialize the secret at the same time.
      const [initA, initB] = await Promise.all([
        fetch(`http://127.0.0.1:${portA}/api/auth/session`),
        fetch(`http://127.0.0.1:${portB}/api/auth/session`),
      ]);
      expect([200, 401], `init A: ${initA.status}`).toContain(initA.status);
      expect([200, 401], `init B: ${initB.status}`).toContain(initB.status);
      await initA.text();
      await initB.text();

      const secretPath = path.join(dataDir, ".livemaid", "auth-secret");
      expect(fs.existsSync(secretPath), "no auth-secret was persisted").toBe(true);
      const persisted = fs.readFileSync(secretPath, "utf-8").trim();
      expect(persisted.length, "persisted secret is empty").toBeGreaterThan(20);
      const mode = fs.statSync(secretPath).mode & 0o777;
      expect(mode, `auth-secret mode ${mode.toString(8)} is not owner-only`).toBe(0o600);

      const token = await tokenFor(seeded, { secret: persisted, baseUrl: replicaBase });
      for (const targetPort of [portA, portB]) {
        const res = await fetch(`http://127.0.0.1:${targetPort}/api/diagrams`, {
          headers: { cookie: `${replicaCookie}=${token}` },
        });
        const body = await res.text();
        expect(
          res.status,
          `port ${targetPort} rejected the persisted-key token: ${res.status} ${body}`,
        ).toBe(200);
      }

      // And a token signed with a different key is still rejected by both.
      const foreign = await tokenFor(seeded, {
        secret: `foreign-${randomUUID()}`,
        baseUrl: replicaBase,
      });
      for (const targetPort of [portA, portB]) {
        const res = await fetch(`http://127.0.0.1:${targetPort}/api/diagrams`, {
          headers: { cookie: `${replicaCookie}=${foreign}` },
        });
        expect(res.status, `port ${targetPort} accepted a foreign key: ${await res.text()}`).toBe(
          401,
        );
      }
    } finally {
      await stopExtraServer(portA);
    }
  });

  test("ID-28: empty or unusable auth-secret fails closed without replacement", async () => {
    test.setTimeout(600_000);
    const dataDir = path.join(REPO, "tmp", `livemaid-ss-id28b-data-${randomUUID().slice(0, 8)}`);
    const distDir = path.join(REPO, "tmp", "livemaid-ss-id28b-dist");
    createdDirs.push(dataDir, distDir);
    const secretsDir = path.join(dataDir, ".livemaid");
    fs.mkdirSync(secretsDir, { recursive: true });
    const secretPath = path.join(secretsDir, "auth-secret");

    const start = async () => {
      port = await freePort();
      await startAndWait(
        extraEnv({
          AUTH_SECRET: undefined,
          NEXT_TEST_DIST_DIR: distDir,
          LIVEMAID_DATA_DIR: dataDir,
        }),
        port,
      );
      return `http://127.0.0.1:${port}`;
    };

    try {
      // (1) Empty file: must throw, must not be silently replaced.
      fs.writeFileSync(secretPath, "", { mode: 0o600 });
      let base = await start();
      const emptyPage = await fetch(`${base}/workspace/000000000000000000000000`, {
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
      });
      const emptyBody = await emptyPage.text();
      expect(
        emptyPage.status,
        `empty secret page: ${emptyPage.status} ${emptyBody.slice(0, 300)}`,
      ).toBeGreaterThanOrEqual(500);
      expect(fs.readFileSync(secretPath, "utf-8"), "empty auth-secret was silently replaced").toBe(
        "",
      );
      await stopExtraServer(port);

      // (2) Unreadable-as-a-file (a directory): same fail-closed, no replacement.
      fs.rmSync(secretPath, { force: true });
      fs.mkdirSync(secretPath);
      base = await start();
      const dirPage = await fetch(`${base}/api/diagrams`, {
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
      });
      const dirBody = await dirPage.text();
      expect(
        dirPage.status,
        `directory secret API: ${dirPage.status} ${dirBody.slice(0, 300)}`,
      ).toBeGreaterThanOrEqual(500);
      expect(fs.statSync(secretPath).isDirectory(), "auth-secret path was replaced").toBe(true);
      const health = await fetch(`${base}/health`);
      const healthBody = await health.text();
      expect(health.status, "unusable auth configuration must not report ready").toBe(503);
      expect(JSON.parse(healthBody)).toEqual({
        status: "unavailable",
        authEnabled: true,
        authConfigured: true,
      });
      await stopExtraServer(port);
    } finally {
      if (port) await stopExtraServer(port).catch(() => killExtraSession());
    }
  });

  test("ID-28: rotating AUTH_SECRET invalidates tokens signed with the old key", async () => {
    test.setTimeout(600_000);
    const dataDir = path.join(REPO, "tmp", `livemaid-ss-id28c-data-${randomUUID().slice(0, 8)}`);
    const distDir = path.join(REPO, "tmp", "livemaid-ss-id28c-dist");
    createdDirs.push(dataDir, distDir);
    const rotatedSecret = `rotated-${randomBytes(32).toString("base64")}`;
    const seeded = await seedWorkspace({ role: "member" });
    port = await freePort();
    try {
      await startAndWait(
        extraEnv({
          AUTH_SECRET: rotatedSecret,
          NEXT_TEST_DIST_DIR: distDir,
          LIVEMAID_DATA_DIR: dataDir,
        }),
        port,
      );
      const base = `http://127.0.0.1:${port}`;
      // The rotated key still encrypts under this deployment's namespaced cookie name.
      const cookie = getCookiePolicy(base).sessionName;
      const oldToken = await tokenFor(seeded, { secret: authSecret(), baseUrl: base });
      const oldRes = await fetch(`${base}/api/diagrams`, {
        headers: { cookie: `${cookie}=${oldToken}` },
      });
      const oldBody = await oldRes.text();
      expect(oldRes.status, `old-key token: ${oldRes.status} ${oldBody}`).toBe(401);

      const rotatedToken = await tokenFor(seeded, { secret: rotatedSecret, baseUrl: base });
      const rotatedRes = await fetch(`${base}/api/diagrams`, {
        headers: { cookie: `${cookie}=${rotatedToken}` },
      });
      expect(rotatedRes.status, `rotated-key positive control: ${await rotatedRes.text()}`).toBe(
        200,
      );
    } finally {
      await stopExtraServer(port);
    }
  });
});

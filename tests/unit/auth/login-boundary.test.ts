import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MissingCSRF } from "@auth/core/errors";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => {
  const rawSymbol = Symbol.for("test-auth-raw");
  const auth = vi.fn(async (_request: Request, _config: unknown): Promise<unknown> => null);
  const getToken = vi.fn(async (_params: unknown): Promise<unknown> => null);
  const validateSessionIdentity = vi.fn(async (_claims: unknown): Promise<unknown> => null);
  const prepareSessionRevocation = vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
  const runPreparedSessionRevocation = vi.fn(async (_prepared: unknown): Promise<void> => {});
  const revokeUserSessions = vi.fn(async (_userId: string): Promise<void> => {});
  const createAuthConfig = vi.fn(async (_boundary?: unknown): Promise<unknown> => null);
  return {
    rawSymbol,
    auth,
    getToken,
    validateSessionIdentity,
    prepareSessionRevocation,
    runPreparedSessionRevocation,
    revokeUserSessions,
    createAuthConfig,
  };
});

vi.mock("@auth/core", () => ({ Auth: mocks.auth, raw: mocks.rawSymbol }));
vi.mock("next-auth/jwt", () => ({ getToken: mocks.getToken }));
vi.mock("@/lib/auth/config", () => ({ createAuthConfig: mocks.createAuthConfig }));
vi.mock("@/lib/auth/sessionState", () => ({
  validateSessionIdentity: mocks.validateSessionIdentity,
  prepareSessionRevocation: mocks.prepareSessionRevocation,
  runPreparedSessionRevocation: mocks.runPreparedSessionRevocation,
  revokeUserSessions: mocks.revokeUserSessions,
}));

import {
  handleLoginRequest,
  getIdentityWriteBoundary,
  getLoginRequestContext,
} from "@/lib/auth/loginBoundary";
import type { IdentityWriteBoundary, PreparedSessionRevocation } from "@/lib/auth/mutationTypes";

const APP = "http://app.test";
const USER_ID = "a".repeat(24);
const SESSION_NAME = "next-auth.session-token";
const RAW_TOKEN = "raw-prelogin-token-value";

const SESSION_OPTIONS = { httpOnly: true, secure: false, sameSite: "lax", path: "/" };

function authConfig() {
  return {
    basePath: "/api/auth",
    secret: "test-secret",
    cookies: {
      sessionToken: { name: SESSION_NAME, options: { ...SESSION_OPTIONS } },
      state: { name: "authjs.state" },
      pkceCodeVerifier: { name: "authjs.pkce.code_verifier" },
      nonce: { name: "authjs.nonce" },
    },
  };
}

function protocolCookies() {
  return [
    {
      name: "authjs.state",
      value: "state-value",
      options: { httpOnly: true, path: "/", secure: false, sameSite: "lax" },
    },
    {
      name: "authjs.pkce.code_verifier",
      value: "verifier-value",
      options: { httpOnly: true, path: "/", secure: false, sameSite: "lax" },
    },
  ];
}

function identity() {
  return {
    userId: USER_ID,
    workspaceId: "b".repeat(24),
    role: "admin" as const,
    sessionEpoch: 0,
    sessionStartedAt: 1_700_000_000,
    sessionExpiresAt: 1_700_086_400,
    deploymentId: "c".repeat(16),
  };
}

function preparedRevocation(): PreparedSessionRevocation {
  return {
    intent: {
      operationId: "child-op",
      actorId: USER_ID,
      action: "user.session_revoke",
      targetId: USER_ID,
      expectedRevision: 3,
      createdAt: new Date(0),
    },
    plan: {
      v: 1,
      rootOperationId: "child-op",
      lockRefs: [],
      sink: "mongo",
      deploymentId: "c".repeat(16),
      storeId: "",
      kind: "session",
      audit: { id: "audit", ipHash: null, metadata: {}, planDigest: "digest" },
      backend: "mongo",
      steps: [],
    },
  };
}

function signInRequest(options: { origin?: string | null; cookies?: string } = {}): NextRequest {
  const headers = new Headers({
    "content-type": "application/x-www-form-urlencoded",
    "x-auth-return-redirect": "1",
  });
  if (options.origin !== null) headers.set("origin", options.origin ?? APP);
  if (options.cookies) headers.set("cookie", options.cookies);
  return new NextRequest(`${APP}/api/auth/signin/oidc`, {
    method: "POST",
    headers,
    body: "csrfToken=csrf-token&callbackUrl=%2F",
  });
}

function callbackRequest(options: { method?: "GET" | "POST"; cookies?: string } = {}): NextRequest {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.cookies) headers.set("cookie", options.cookies);
  return new NextRequest(`${APP}/api/auth/callback/oidc?code=code&state=state`, {
    method,
    headers,
    body: method === "POST" ? "code=code&state=state" : undefined,
  });
}

function streamingRequest(
  path: string,
  stream: ReadableStream<Uint8Array>,
  extraHeaders: Record<string, string> = {},
): NextRequest {
  return new NextRequest(`${APP}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...extraHeaders },
    body: stream,
    duplex: "half",
  } as unknown as ConstructorParameters<typeof NextRequest>[1]);
}

function requireBoundary(value: IdentityWriteBoundary | null): IdentityWriteBoundary {
  if (!value) throw new Error("identity-write boundary was not installed");
  return value;
}

function setCookieNames(response: Response): string[] {
  return response.headers.getSetCookie().map((line) => line.slice(0, line.indexOf("=")));
}

function forwardedRequest(call = 0): { request: Request; config: unknown } {
  const entry = mocks.auth.mock.calls[call];
  if (!entry) throw new Error(`Auth was not called ${call + 1} time(s)`);
  return { request: entry[0], config: entry[1] };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The repo .env sets BASE_URL; the origin guard must be exercised explicitly per test.
  delete process.env.BASE_URL;
  delete process.env.AUTH_URL;
  mocks.createAuthConfig.mockResolvedValue(authConfig());
  mocks.auth.mockResolvedValue({
    redirect: "https://idp.test/authorize",
    cookies: protocolCookies(),
  });
  mocks.getToken.mockResolvedValue(null);
  mocks.validateSessionIdentity.mockResolvedValue(null);
  mocks.prepareSessionRevocation.mockResolvedValue(preparedRevocation());
  mocks.runPreparedSessionRevocation.mockResolvedValue(undefined);
  mocks.revokeUserSessions.mockResolvedValue(undefined);
});

afterEach(() => {
  delete process.env.BASE_URL;
  delete process.env.AUTH_URL;
});

describe("login boundary cookie handling", () => {
  it("strips every session prefix while preserving protocol cookies, body and the original cookie", async () => {
    const cookieHeader = [
      `${SESSION_NAME}=${RAW_TOKEN}`,
      `${SESSION_NAME}.0=chunk-zero`,
      `${SESSION_NAME}.1=chunk-one`,
      `${SESSION_NAME}-extra=prefix-lookalike`,
      `${SESSION_NAME}=duplicate`,
      "authjs.csrf-token=csrf-cookie",
      "authjs.callback-url=%2F",
      "authjs.state=state-cookie",
      "authjs.pkce.code_verifier=verifier-cookie",
      "authjs.nonce=nonce-cookie",
      "unrelated=keep",
    ].join("; ");

    let forwardedCookie: string | null = null;
    let forwardedBody = "";
    let forwardedRedirectHeader: string | null = null;
    let context: ReturnType<typeof getLoginRequestContext> = null;
    let boundary: IdentityWriteBoundary | null = null;
    mocks.auth.mockImplementation(async (request: Request) => {
      forwardedCookie = request.headers.get("cookie");
      forwardedBody = await request.text();
      forwardedRedirectHeader = request.headers.get("x-auth-return-redirect");
      context = getLoginRequestContext();
      boundary = getIdentityWriteBoundary();
      return { redirect: "https://idp.test/authorize", cookies: protocolCookies() };
    });

    const response = await handleLoginRequest(signInRequest({ cookies: cookieHeader }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: "https://idp.test/authorize" });

    const forwarded = forwardedCookie ?? "";
    const names = forwarded.split(";").map((fragment) => fragment.trim().split("=")[0]);
    expect(names.filter((name) => name.startsWith(SESSION_NAME))).toEqual([]);
    expect(names).toEqual(
      expect.arrayContaining([
        "authjs.csrf-token",
        "authjs.callback-url",
        "authjs.state",
        "authjs.pkce.code_verifier",
        "authjs.nonce",
        "unrelated",
      ]),
    );
    expect(forwardedBody).toBe("csrfToken=csrf-token&callbackUrl=%2F");
    expect(forwardedRedirectHeader).toBeNull();
    expect(context).toEqual({ originalCookies: cookieHeader, initiationRevoked: false });
    expect(boundary).not.toBeNull();
    expect(mocks.createAuthConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        preparePreLoginRevocation: expect.any(Function),
        beforeIdentityWrite: expect.any(Function),
      }),
    );
    expect((forwardedRequest().config as { raw?: symbol }).raw).toBe(mocks.rawSymbol);
  });

  it("is null outside a login request", () => {
    expect(getLoginRequestContext()).toBeNull();
    expect(getIdentityWriteBoundary()).toBeNull();
  });

  it("delegates non-login actions with the untouched request", async () => {
    const cookieHeader = `${SESSION_NAME}=keep-for-session-reads; unrelated=keep`;
    const request = new NextRequest(`${APP}/api/auth/session`, {
      headers: { cookie: cookieHeader },
    });
    mocks.auth.mockResolvedValue(new Response("ok"));

    const response = await handleLoginRequest(request);

    expect(await response.text()).toBe("ok");
    expect(mocks.auth).toHaveBeenCalledTimes(1);
    const [delegated, delegatedConfig] = mocks.auth.mock.calls[0];
    expect(delegated.headers.get("cookie")).toBe(cookieHeader);
    expect((delegatedConfig as { raw?: symbol }).raw).toBeUndefined();
  });
});

describe("login boundary origin guard", () => {
  it.each([
    ["missing", null],
    ["foreign", "https://evil.test"],
    ["null", "null"],
  ])("rejects a %s Origin before Auth, configuration or revocation", async (_label, origin) => {
    const response = await handleLoginRequest(
      signInRequest({ origin, cookies: `${SESSION_NAME}=${RAW_TOKEN}` }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
    expect(mocks.createAuthConfig).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.prepareSessionRevocation).not.toHaveBeenCalled();
    expect(mocks.runPreparedSessionRevocation).not.toHaveBeenCalled();
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
  });

  it("uses BASE_URL's canonical origin when configured", async () => {
    process.env.BASE_URL = "https://livemaid.example.com/app";
    const accepted = await handleLoginRequest(
      signInRequest({ origin: "https://livemaid.example.com" }),
    );
    expect(accepted.status).toBe(200);

    mocks.auth.mockClear();
    const rejected = await handleLoginRequest(signInRequest({ origin: "http://app.test" }));
    expect(rejected.status).toBe(403);
    expect(mocks.auth).not.toHaveBeenCalled();
  });
});

describe("login boundary prelogin revocation", () => {
  it("revokes the authentic prelogin session exactly once after a successful initiation", async () => {
    const events: string[] = [];
    mocks.auth.mockImplementation(async () => {
      events.push("protocol");
      return { redirect: "https://idp.test/authorize", cookies: protocolCookies() };
    });
    mocks.getToken.mockResolvedValue({ sub: USER_ID });
    mocks.validateSessionIdentity.mockResolvedValue(identity());
    mocks.revokeUserSessions.mockImplementation(async () => {
      events.push("revoke");
    });

    const response = await handleLoginRequest(
      signInRequest({
        cookies: `${SESSION_NAME}=${RAW_TOKEN}; ${SESSION_NAME}.0=old-chunk; unrelated=keep`,
      }),
    );

    expect(response.status).toBe(200);
    expect(events).toEqual(["protocol", "revoke"]);
    expect(mocks.revokeUserSessions).toHaveBeenCalledTimes(1);
    expect(mocks.revokeUserSessions).toHaveBeenCalledWith(USER_ID);
    expect(mocks.validateSessionIdentity).toHaveBeenCalledWith({ sub: USER_ID });

    const setCookies = response.headers.getSetCookie();
    const names = setCookieNames(response);
    expect(names.slice(0, 2)).toEqual([SESSION_NAME, `${SESSION_NAME}.0`]);
    expect(setCookies[0]).toContain("Expires=Thu, 01 Jan 1970");
    expect(setCookies[0]).toContain("Path=/");
    expect(names).toEqual(expect.arrayContaining(["authjs.state", "authjs.pkce.code_verifier"]));
  });

  it.each<[string, () => unknown, number]>([
    ["a runtime early failure", () => new Response("bad request", { status: 400 }), 503],
    [
      "a CSRF rejection",
      () => {
        throw new MissingCSRF("CSRF token was missing");
      },
      403,
    ],
    [
      "a dependency failure",
      () => {
        throw new Error("discovery failed");
      },
      503,
    ],
  ])("does not revoke on %s", async (_label, outcome, expectedStatus) => {
    mocks.auth.mockImplementation(async () => outcome());
    mocks.getToken.mockResolvedValue({ sub: USER_ID });
    mocks.validateSessionIdentity.mockResolvedValue(identity());

    const response = await handleLoginRequest(
      signInRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }),
    );

    expect(response.status).toBe(expectedStatus);
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
    expect(mocks.runPreparedSessionRevocation).not.toHaveBeenCalled();
  });

  it("does not revoke when the initiated login has no valid prelogin session", async () => {
    mocks.getToken.mockResolvedValue(null);

    const response = await handleLoginRequest(
      signInRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
  });

  it("does not revoke when the prelogin token fails validation", async () => {
    mocks.getToken.mockResolvedValue({ sub: USER_ID });
    mocks.validateSessionIdentity.mockResolvedValue(null);

    const response = await handleLoginRequest(
      signInRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }),
    );

    expect(response.status).toBe(200);
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
  });
});

describe("login boundary callback", () => {
  it("expires every captured old session cookie before the fresh session", async () => {
    mocks.auth.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: [
          ["location", `${APP}/`],
          ["set-cookie", `${SESSION_NAME}=fresh-token; Path=/; HttpOnly; SameSite=Lax`],
          ["set-cookie", "authjs.callback-url=%2F; Path=/; HttpOnly; SameSite=Lax"],
        ],
      }),
    );

    const response = await handleLoginRequest(
      callbackRequest({
        cookies: `${SESSION_NAME}=old-token; ${SESSION_NAME}.0=old-chunk; ${SESSION_NAME}.1=old-chunk-2; unrelated=keep`,
      }),
    );

    expect(response.status).toBe(302);
    const names = setCookieNames(response);
    expect(names).toEqual([
      SESSION_NAME,
      `${SESSION_NAME}.0`,
      `${SESSION_NAME}.1`,
      SESSION_NAME,
      "authjs.callback-url",
    ]);
    const setCookies = response.headers.getSetCookie();
    expect(setCookies[0]).toContain("Expires=Thu, 01 Jan 1970");
    expect(setCookies[3]).toContain("fresh-token");
    // No prelogin revocation happens on the callback path.
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
  });

  it("leaves a denied callback response and the current session untouched", async () => {
    mocks.auth.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: [
          ["location", `${APP}/login?error=InvalidCheck`],
          ["set-cookie", "authjs.callback-url=%2F; Path=/; HttpOnly; SameSite=Lax"],
        ],
      }),
    );

    const response = await handleLoginRequest(
      callbackRequest({ cookies: `${SESSION_NAME}=current-token` }),
    );

    expect(response.status).toBe(302);
    expect(setCookieNames(response)).toEqual(["authjs.callback-url"]);
    expect(mocks.revokeUserSessions).not.toHaveBeenCalled();
    expect(mocks.runPreparedSessionRevocation).not.toHaveBeenCalled();
    expect(mocks.prepareSessionRevocation).not.toHaveBeenCalled();
  });

  it("does not apply the Origin guard to callbacks and strips the session cookie", async () => {
    let forwardedCookie: string | null = null;
    mocks.auth.mockImplementation(async (request: Request) => {
      forwardedCookie = request.headers.get("cookie");
      return new Response(null, { status: 302, headers: { location: `${APP}/` } });
    });

    const response = await handleLoginRequest(
      callbackRequest({
        method: "POST",
        cookies: `${SESSION_NAME}=planted; authjs.state=state-cookie`,
      }),
    );

    expect(response.status).toBe(302);
    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(forwardedCookie ?? "").not.toContain(`${SESSION_NAME}=`);
    expect(forwardedCookie ?? "").toContain("authjs.state=state-cookie");
  });
});

describe("login boundary body bounds", () => {
  const MAX_AUTH_BODY_BYTES = 64 * 1024;

  it.each([
    ["sign-in", "/api/auth/signin/oidc", { origin: APP, "x-auth-return-redirect": "1" }],
    ["callback", "/api/auth/callback/oidc", {}],
  ])(
    "rejects an oversized streamed %s body and cancels without consuming all chunks",
    async (_label, path, headers) => {
      const state = { produced: 0, cancelled: false };
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          state.produced += 1;
          controller.enqueue(new Uint8Array(16 * 1024));
        },
        cancel() {
          state.cancelled = true;
        },
      });

      const response = await handleLoginRequest(streamingRequest(path, stream, headers));

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "Request body too large" });
      expect(mocks.auth).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.cancelled).toBe(true);
      expect(state.produced).toBeLessThanOrEqual(6);
    },
  );

  it("counts multibyte body content in bytes at the exact cap", async () => {
    const body = `x=${"é".repeat((MAX_AUTH_BODY_BYTES - 2) / 2)}`;
    expect(Buffer.byteLength(body, "utf8")).toBe(MAX_AUTH_BODY_BYTES);
    expect(body.length).toBeLessThan(MAX_AUTH_BODY_BYTES);
    let forwardedBody = "";
    mocks.auth.mockImplementation(async (request: Request) => {
      forwardedBody = await request.text();
      return { redirect: "https://idp.test/authorize", cookies: protocolCookies() };
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });

    const response = await handleLoginRequest(
      streamingRequest("/api/auth/signin/oidc", stream, {
        origin: APP,
        "x-auth-return-redirect": "1",
      }),
    );

    expect(response.status).toBe(200);
    expect(forwardedBody).toBe(body);
  });

  it("rejects a multibyte body one byte over the cap even when UTF-16 length is under it", async () => {
    const body = `x=${"é".repeat((MAX_AUTH_BODY_BYTES - 2) / 2)}a`;
    expect(Buffer.byteLength(body, "utf8")).toBe(MAX_AUTH_BODY_BYTES + 1);
    expect(body.length).toBeLessThan(MAX_AUTH_BODY_BYTES);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });

    const response = await handleLoginRequest(
      streamingRequest("/api/auth/signin/oidc", stream, {
        origin: APP,
        "x-auth-return-redirect": "1",
      }),
    );

    expect(response.status).toBe(413);
    expect(mocks.auth).not.toHaveBeenCalled();
  });
});

describe("login identity-write boundary", () => {
  it("prepares read-only once and applies the stored descriptor exactly once", async () => {
    const descriptor = preparedRevocation();
    mocks.prepareSessionRevocation.mockResolvedValue(descriptor);
    mocks.getToken.mockResolvedValue({ sub: USER_ID });
    mocks.validateSessionIdentity.mockResolvedValue(identity());

    let boundary: IdentityWriteBoundary | null = null;
    mocks.auth.mockImplementation(async () => {
      boundary = getIdentityWriteBoundary();
      return new Response(null, { status: 302, headers: { location: `${APP}/login` } });
    });

    // The callback is where the OIDC resolver prepares the child revocation.
    await handleLoginRequest(callbackRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }));

    const activeBoundary = requireBoundary(boundary);

    const first = await activeBoundary.preparePreLoginRevocation("parent-op");
    const second = await activeBoundary.preparePreLoginRevocation("parent-op");

    const expectedOperationId = crypto
      .createHash("sha256")
      .update("parent-op\0prelogin-revoke")
      .digest("hex");
    expect(first).toBe(descriptor);
    expect(second).toBe(descriptor);
    expect(mocks.prepareSessionRevocation).toHaveBeenCalledTimes(1);
    expect(mocks.prepareSessionRevocation).toHaveBeenCalledWith(
      USER_ID,
      expectedOperationId,
      "user.session_revoke",
    );

    await activeBoundary.beforeIdentityWrite();
    await activeBoundary.beforeIdentityWrite();

    expect(mocks.runPreparedSessionRevocation).toHaveBeenCalledTimes(1);
    expect(mocks.runPreparedSessionRevocation).toHaveBeenCalledWith(descriptor);
    // The descriptor never carries a raw token.
    expect(JSON.stringify(first)).not.toContain(RAW_TOKEN);
  });

  it("returns null without a valid prelogin session and never prepares a child", async () => {
    mocks.getToken.mockResolvedValue(null);
    let boundary: IdentityWriteBoundary | null = null;
    mocks.auth.mockImplementation(async () => {
      boundary = getIdentityWriteBoundary();
      return { redirect: "https://idp.test/authorize", cookies: protocolCookies() };
    });

    await handleLoginRequest(signInRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }));

    const activeBoundary = requireBoundary(boundary);
    expect(await activeBoundary.preparePreLoginRevocation("parent-op")).toBeNull();
    expect(mocks.prepareSessionRevocation).not.toHaveBeenCalled();
    await activeBoundary.beforeIdentityWrite();
    expect(mocks.runPreparedSessionRevocation).not.toHaveBeenCalled();
  });

  it("returns null after the initiation already revoked the prelogin session", async () => {
    mocks.getToken.mockResolvedValue({ sub: USER_ID });
    mocks.validateSessionIdentity.mockResolvedValue(identity());
    let boundary: IdentityWriteBoundary | null = null;
    mocks.auth.mockImplementation(async () => {
      boundary = getIdentityWriteBoundary();
      return { redirect: "https://idp.test/authorize", cookies: protocolCookies() };
    });

    await handleLoginRequest(signInRequest({ cookies: `${SESSION_NAME}=${RAW_TOKEN}` }));
    expect(mocks.revokeUserSessions).toHaveBeenCalledTimes(1);

    const activeBoundary = requireBoundary(boundary);
    expect(await activeBoundary.preparePreLoginRevocation("parent-op")).toBeNull();
    expect(mocks.prepareSessionRevocation).not.toHaveBeenCalled();
  });
});

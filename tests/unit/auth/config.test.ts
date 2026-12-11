import { describe, it, expect, beforeEach, vi } from "vitest";
import { customFetch } from "@auth/core";
import { ObjectId } from "mongodb";
import type { NextAuthConfig } from "next-auth";
import type { OIDCConfig, Provider } from "@auth/core/providers";
import type { Profile } from "@auth/core/types";
import { createAuthConfig } from "@/lib/auth/config";
import * as authConfig from "@/lib/auth/config";
import type { IdentityWriteBoundary } from "@/lib/auth/mutationTypes";
import { canonicalDiscoveryUrl } from "@/lib/auth/oidcDiscovery";
import { verifyOidcIdToken, OidcProtocolUnavailableError } from "@/lib/auth/oidcIdToken";
import { resolveVerifiedOidcIdentity } from "@/lib/auth/oidcIdentity";

vi.mock("@/lib/auth/oidcIdentity", () => ({ resolveVerifiedOidcIdentity: vi.fn() }));
vi.mock("@/lib/auth/oidcIdToken", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/oidcIdToken")>();
  return { ...actual, verifyOidcIdToken: vi.fn() };
});
vi.mock("@/lib/auth/secrets", () => ({ ensureAuthSecret: vi.fn(() => "test-generated-secret") }));
vi.mock("@/lib/auth/sessionState", () => ({
  mintSessionIdentity: vi.fn(),
  validateSessionIdentity: vi.fn(),
  SESSION_RENEW_INTERVAL_SECONDS: 600,
  SessionStateUnavailableError: class SessionStateUnavailableError extends Error {
    readonly status = 503;
    readonly code = "session_state_unavailable";
    constructor(message = "Session state is unavailable") {
      super(message);
      this.name = "SessionStateUnavailableError";
    }
  },
}));

import { ensureAuthSecret } from "@/lib/auth/secrets";
import {
  mintSessionIdentity,
  SessionStateUnavailableError,
  validateSessionIdentity,
  type SessionIdentity,
} from "@/lib/auth/sessionState";

type AuthCallbacks = NonNullable<NextAuthConfig["callbacks"]>;
type JwtCallbackArgs = Parameters<NonNullable<AuthCallbacks["jwt"]>>[0];
type SessionCallbackArgs = Parameters<NonNullable<AuthCallbacks["session"]>>[0];

const USER_ID = "a".repeat(24);
const WORKSPACE_ID = "b".repeat(24);
const DEPLOYMENT_ID = "c".repeat(16);

function sessionIdentity(overrides: Partial<SessionIdentity> = {}): SessionIdentity {
  return {
    userId: USER_ID,
    workspaceId: WORKSPACE_ID,
    role: "admin",
    sessionEpoch: 4,
    sessionStartedAt: 1_700_000_000,
    sessionExpiresAt: 1_700_086_400,
    sessionRenewedAt: 1_700_000_000,
    deploymentId: DEPLOYMENT_ID,
    ...overrides,
  };
}

function tokenClaims() {
  return {
    sub: USER_ID,
    workspaceId: WORKSPACE_ID,
    role: "admin" as const,
    sessionEpoch: 3,
    sessionStartedAt: 1_700_000_000,
    sessionExpiresAt: 1_700_086_400,
    sessionRenewedAt: 1_700_000_000,
    deploymentId: DEPLOYMENT_ID,
  };
}

async function runJwt(args: Record<string, unknown>) {
  const config = await createAuthConfig();
  return config.callbacks!.jwt!(args as unknown as JwtCallbackArgs);
}

/** The explicit request-local boundary an auth-mode sign-in now requires. */
function testBoundary(): IdentityWriteBoundary {
  return {
    preparePreLoginRevocation: vi.fn(async () => null),
    beforeIdentityWrite: vi.fn(async () => {}),
  };
}

function resolveProvider(provider: Provider): OIDCConfig<Profile> {
  return (typeof provider === "function" ? provider() : provider) as OIDCConfig<Profile>;
}

describe("auth config", () => {
  beforeEach(() => {
    delete process.env.AUTH_SECRET;
    delete process.env.AUTH_OIDC_ISSUER;
    delete process.env.AUTH_OIDC_CLIENT_ID;
    delete process.env.AUTH_OIDC_CLIENT_SECRET;
    delete process.env.AUTH_URL;
    delete process.env.BASE_URL;
    delete process.env.MONGODB_URI;
    delete process.env.WORKSPACES_ENABLED;
    delete process.env.DEMO_MODE;
    vi.mocked(ensureAuthSecret).mockClear();
  });

  it("exports only the auth configuration factory and request-local failure capture", () => {
    expect(Object.keys(authConfig).sort()).toEqual([
      "createAuthConfig",
      "reportAuthFailure",
      "runWithAuthFailureCapture",
    ]);
  });

  it("is importable without environment variables", async () => {
    const config = await createAuthConfig();
    expect(config).toBeDefined();
    expect(config.providers).toHaveLength(1);
  });

  it("never touches the auth secret in standalone mode", async () => {
    const config = await createAuthConfig();
    expect(ensureAuthSecret).not.toHaveBeenCalled();
    expect(config.secret).toBe("standalone-unused-secret");

    process.env.AUTH_SECRET = "env-secret";
    expect((await createAuthConfig()).secret).toBe("env-secret");
    expect(ensureAuthSecret).not.toHaveBeenCalled();
  });

  it("ensures the persisted auth secret in workspace mode", async () => {
    process.env.WORKSPACES_ENABLED = "true";
    const config = await createAuthConfig();
    expect(ensureAuthSecret).toHaveBeenCalled();
    expect(config.secret).toBe("test-generated-secret");
  });

  it("configures a generic OIDC provider", async () => {
    const config = await createAuthConfig();
    const provider = resolveProvider(config.providers[0]);
    expect(provider.type).toBe("oidc");
    expect(provider.id).toBe("oidc");
  });

  it("reads OIDC credentials at request time", async () => {
    process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";

    const config = await createAuthConfig();
    const provider = resolveProvider(config.providers[0]);
    expect(provider.issuer).toBe("https://idp.example.com");
    expect(provider.clientId).toBe("client-id");
    expect(provider.clientSecret).toBe("client-secret");
  });

  it("uses JWT sessions with a 24-hour sliding maxAge", async () => {
    const config = await createAuthConfig();
    expect(config.session?.strategy).toBe("jwt");
    expect(config.session?.maxAge).toBe(24 * 60 * 60);
  });

  it("uses the canonical namespaced policy for all Auth.js cookies", async () => {
    process.env.BASE_URL = "https://example.com/livemaid";
    const config = await createAuthConfig();
    const names = Object.fromEntries(
      Object.entries(config.cookies ?? {}).map(([key, cookie]) => [key, cookie?.name]),
    );
    expect(names).toMatchObject({
      sessionToken: expect.stringMatching(/^__Secure-livemaid\.[0-9a-f]{16}\.session-token$/),
      callbackUrl: expect.stringMatching(/\.callback-url$/),
      csrfToken: expect.stringMatching(/\.csrf-token$/),
      pkceCodeVerifier: expect.stringMatching(/\.pkce\.code_verifier$/),
      state: expect.stringMatching(/\.state$/),
      nonce: expect.stringMatching(/\.nonce$/),
      webauthnChallenge: expect.stringMatching(/\.challenge$/),
    });
    for (const cookie of Object.values(config.cookies ?? {})) {
      expect(cookie?.options).toMatchObject({ path: "/livemaid", secure: true, sameSite: "lax" });
      expect(cookie?.options?.domain).toBeUndefined();
    }
    expect(config.cookies?.pkceCodeVerifier?.options?.maxAge).toBe(900);
    expect(config.cookies?.state?.options?.maxAge).toBe(900);
    expect(config.cookies?.nonce?.options?.maxAge).toBe(900);
    expect(config.cookies?.webauthnChallenge?.options?.maxAge).toBe(900);
  });

  it("is Secure on HTTPS in dev and non-Secure on an isolated HTTP dev origin", async () => {
    process.env.BASE_URL = "https://localhost:3443";
    expect((await createAuthConfig()).cookies?.sessionToken?.options?.secure).toBe(true);

    process.env.BASE_URL = "http://localhost:23001";
    expect((await createAuthConfig()).cookies?.sessionToken?.options?.secure).toBe(false);
    expect((await createAuthConfig()).cookies?.sessionToken?.name).not.toContain("__Secure-");
  });

  it("rejects a production HTTP deployment", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.WORKSPACES_ENABLED = "true";
    process.env.BASE_URL = "http://example.com";
    await expect(createAuthConfig()).rejects.toThrow(/https/i);
    vi.unstubAllEnvs();
  });

  it("disables dangerous email account linking for OIDC", async () => {
    const config = await createAuthConfig();
    const provider = resolveProvider(config.providers[0]);
    expect(provider.allowDangerousEmailAccountLinking).toBe(false);
  });

  it("enables pkce, state and nonce checks for OIDC", async () => {
    const config = await createAuthConfig();
    const provider = resolveProvider(config.providers[0]);
    expect(provider.checks).toEqual(["pkce", "state", "nonce"]);
  });

  it("routes provider requests through the cached discovery fetch", async () => {
    const issuer = "https://config-cache.example.test";
    process.env.AUTH_OIDC_ISSUER = issuer;
    const config = await createAuthConfig();
    const provider = resolveProvider(config.providers[0]);
    const fetcher = (provider as unknown as Record<symbol, typeof fetch>)[customFetch];
    expect(typeof fetcher).toBe("function");

    const fetchMock = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            userinfo_endpoint: `${issuer}/userinfo`,
            jwks_uri: `${issuer}/jwks`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const url = canonicalDiscoveryUrl(issuer);
      await fetcher(url);
      await fetcher(url);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("defaults Auth.js basePath to /api/auth", async () => {
    expect((await createAuthConfig()).basePath).toBe("/api/auth");
  });

  it("routes Auth.js errors to our login page, keeping the reverse-proxy prefix", async () => {
    expect((await createAuthConfig()).pages).toMatchObject({ signIn: "/login", error: "/login" });

    process.env.BASE_URL = "https://example.com/livemaid";
    expect((await createAuthConfig()).pages?.error).toBe("/livemaid/login");
  });

  it("derives AUTH_URL and Auth basePath from BASE_URL, keeping the proxy prefix", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    process.env.BASE_URL = "https://example.com/livemaid";

    const config = await createAuthConfig();

    expect(process.env.AUTH_URL).toBe("https://example.com/livemaid/api/auth");
    expect(config.basePath).toBe("/livemaid/api/auth");
    expect(config.cookies?.sessionToken?.options?.path).toBe("/livemaid");
    vi.unstubAllEnvs();
  });

  it("scopes every Auth.js cookie to the application prefix, never the endpoint prefix", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    for (const [baseUrl, path] of [
      ["https://example.com", "/"],
      ["https://example.com/livemaid", "/livemaid"],
      ["https://example.com/nested/livemaid", "/nested/livemaid"],
    ] as const) {
      delete process.env.AUTH_URL;
      process.env.BASE_URL = baseUrl;
      const config = await createAuthConfig();
      expect(config.basePath).toBe(path === "/" ? "/api/auth" : `${path}/api/auth`);
      expect(config.cookies?.sessionToken?.options?.path).toBe(path);
      for (const cookie of Object.values(config.cookies ?? {})) {
        expect(cookie?.options?.path, baseUrl).toBe(path);
        expect(cookie?.options?.path, baseUrl).not.toContain("/api/auth");
      }
    }
    vi.unstubAllEnvs();
  });

  it("strips a trailing slash from BASE_URL", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    process.env.BASE_URL = "https://example.com/livemaid/";

    const config = await createAuthConfig();

    expect(process.env.AUTH_URL).toBe("https://example.com/livemaid/api/auth");
    expect(config.basePath).toBe("/livemaid/api/auth");
    vi.unstubAllEnvs();
  });

  it("leaves AUTH_URL unset when BASE_URL is unset", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await createAuthConfig();

    expect(process.env.AUTH_URL).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("uses AUTH_URL pathname as Auth basePath when AUTH_URL is set", async () => {
    process.env.AUTH_URL = "https://example.com/3434/api/auth";

    expect((await createAuthConfig()).basePath).toBe("/3434/api/auth");
  });

  describe("sign-in admission gate", () => {
    beforeEach(() => {
      vi.resetAllMocks();
      delete process.env.DEMO_MODE;
      process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
      process.env.AUTH_OIDC_CLIENT_ID = "client-id";
      process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";
      vi.mocked(resolveVerifiedOidcIdentity).mockResolvedValue({
        _id: new ObjectId(),
        email: "member@example.test",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      vi.mocked(verifyOidcIdToken).mockImplementation(
        async (token) => JSON.parse(token) as Awaited<ReturnType<typeof verifyOidcIdToken>>,
      );
    });

    it.each([undefined, { sub: "subject" }, { email: "" }, { email: " \t\n" }])(
      "rejects a missing or blank profile email before any admission: %j",
      async (profile) => {
        const config = await createAuthConfig(testBoundary());
        expect(await config.callbacks!.signIn!({ user: { id: "subject" }, profile })).toBe(false);
        expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
      },
    );

    it("admits a valid invited profile through the subject-first resolver", async () => {
      const boundary = testBoundary();
      const profile = {
        sub: "subject",
        email: "invited@example.test",
        email_verified: true,
        iss: "https://idp.example.com",
      };
      const config = await createAuthConfig(boundary);
      expect(
        await config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: {
            provider: "oidc",
            type: "oidc",
            providerAccountId: profile.sub,
            id_token: JSON.stringify(profile),
          },
        }),
      ).toBe(true);
      expect(verifyOidcIdToken).toHaveBeenCalledWith(
        JSON.stringify(profile),
        "https://idp.example.com",
        "client-id",
      );
      expect(resolveVerifiedOidcIdentity).toHaveBeenCalledOnce();
      expect(resolveVerifiedOidcIdentity).toHaveBeenCalledWith(
        profile,
        { provider: "oidc", type: "oidc", providerAccountId: profile.sub },
        boundary,
      );
    });

    it("denies a verified subject or issuer that differs from the native profile", async () => {
      const profile = {
        sub: "subject",
        email: "invited@example.test",
        email_verified: true,
        iss: "https://idp.example.com",
      };
      const config = await createAuthConfig(testBoundary());
      vi.mocked(verifyOidcIdToken).mockResolvedValueOnce({
        ...profile,
        sub: "other-subject",
      });

      expect(
        await config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: {
            provider: "oidc",
            type: "oidc",
            providerAccountId: profile.sub,
            id_token: "signed",
          },
        }),
      ).toBe(false);
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("surfaces an unreachable JWKS as a request-local unavailable", async () => {
      const profile = {
        sub: "subject",
        email: "invited@example.test",
        email_verified: true,
        iss: "https://idp.example.com",
      };
      vi.mocked(verifyOidcIdToken).mockRejectedValueOnce(
        new OidcProtocolUnavailableError("JWKS unreachable"),
      );
      const config = await createAuthConfig(testBoundary());

      await expect(
        config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: {
            provider: "oidc",
            type: "oidc",
            providerAccountId: profile.sub,
            id_token: "signed",
          },
        }),
      ).rejects.toMatchObject({ code: "OIDC_PROTOCOL_UNAVAILABLE" });
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("denies a missing ID token before any resolver admission", async () => {
      const profile = {
        sub: "subject",
        email: "invited@example.test",
        email_verified: true,
        iss: "https://idp.example.com",
      };
      const config = await createAuthConfig(testBoundary());

      expect(
        await config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: {
            provider: "oidc",
            type: "oidc",
            providerAccountId: profile.sub,
          },
        }),
      ).toBe(false);
      expect(verifyOidcIdToken).not.toHaveBeenCalled();
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("denies sign-in when the request-local boundary is missing", async () => {
      const profile = { sub: "subject", email: "invited@example.test" };
      const config = await createAuthConfig();
      expect(
        await config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: { provider: "oidc", type: "oidc", providerAccountId: profile.sub },
        }),
      ).toBe(false);
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("fails closed when the identity-write hook rejects", async () => {
      vi.mocked(resolveVerifiedOidcIdentity).mockRejectedValue(
        new Error("identity write hook rejected"),
      );
      const profile = {
        sub: "subject",
        email: "invited@example.test",
        email_verified: true,
        iss: "https://idp.example.com",
      };
      const config = await createAuthConfig(testBoundary());
      expect(
        await config.callbacks!.signIn!({
          user: { id: "subject" },
          profile,
          account: {
            provider: "oidc",
            type: "oidc",
            providerAccountId: profile.sub,
            id_token: JSON.stringify(profile),
          },
        }),
      ).toBe(false);
    });

    it("keeps demo sign-in independent of profile email", async () => {
      process.env.DEMO_MODE = "true";
      try {
        const config = await createAuthConfig();
        expect(await config.callbacks!.signIn!({ user: { id: "subject" } })).toBe(true);
        expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
      } finally {
        delete process.env.DEMO_MODE;
      }
    });
  });

  describe("validated session identity", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(mintSessionIdentity).mockReset();
      vi.mocked(validateSessionIdentity).mockReset();
    });

    it("mints claims on sign-in without provisioning a workspace", async () => {
      const identity = sessionIdentity({ role: "member", sessionEpoch: 2 });
      vi.mocked(mintSessionIdentity).mockResolvedValue(identity);

      const token = await runJwt({
        token: { sub: USER_ID },
        trigger: "signIn",
        user: { id: USER_ID },
      });

      expect(token).toMatchObject({
        sub: USER_ID,
        workspaceId: WORKSPACE_ID,
        role: "member",
        sessionEpoch: 2,
        sessionStartedAt: identity.sessionStartedAt,
        sessionExpiresAt: identity.sessionExpiresAt,
        deploymentId: DEPLOYMENT_ID,
      });
      expect(mintSessionIdentity).toHaveBeenCalledWith(USER_ID);
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("denies the identity when minting fails and never provisions", async () => {
      vi.mocked(mintSessionIdentity).mockRejectedValue(new Error("mint failed"));

      const token = await runJwt({ token: { sub: USER_ID }, trigger: "update" });

      expect(token).toBeNull();
      expect(resolveVerifiedOidcIdentity).not.toHaveBeenCalled();
    });

    it("projects no user identity when the token epoch no longer matches the database", async () => {
      vi.mocked(validateSessionIdentity).mockResolvedValue(null);
      const claims = {
        sub: USER_ID,
        workspaceId: WORKSPACE_ID,
        role: "admin",
        sessionEpoch: 3,
        sessionStartedAt: 1_700_000_000,
        sessionExpiresAt: 1_700_086_400,
        deploymentId: DEPLOYMENT_ID,
      };

      const token = await runJwt({ token: claims });

      expect(token).toBeNull();
      expect(validateSessionIdentity).toHaveBeenCalledWith(claims);
    });

    it("does not swallow infrastructure failures into an anonymous session", async () => {
      const unavailable = Object.assign(new Error("session state unavailable"), {
        status: 503,
        code: "session_state_unavailable",
      });
      vi.mocked(validateSessionIdentity).mockRejectedValue(unavailable);

      await expect(runJwt({ token: { sub: USER_ID } })).rejects.toBe(unavailable);
    });

    it("marks the token unavailable and projects no identity on a typed infrastructure failure", async () => {
      const config = await createAuthConfig();
      vi.mocked(validateSessionIdentity).mockRejectedValue(
        new SessionStateUnavailableError("Mongo unreachable"),
      );

      const token = await config.callbacks!.jwt!({
        token: tokenClaims(),
      } as unknown as JwtCallbackArgs);

      expect(token).toMatchObject({ sessionUnavailable: true });

      type UnavailableSession = {
        user: Record<string, unknown>;
        sessionUnavailable?: boolean;
      };
      const projected = (await config.callbacks!.session!({
        session: {
          user: { name: "Stale", email: "stale@example.test" },
          expires: "2099-01-01T00:00:00.000Z",
        },
        token,
      } as unknown as SessionCallbackArgs)) as unknown as UnavailableSession;

      expect(projected.sessionUnavailable).toBe(true);
      expect(projected.user).toEqual({});
    });

    it("defers unavailable sessions to the proxy instead of answering 401", async () => {
      const config = await createAuthConfig();
      const result = await config.callbacks!.authorized!({
        request: { nextUrl: { pathname: "/api/diagrams" } },
        auth: { user: {}, sessionUnavailable: true },
      } as unknown as Parameters<NonNullable<AuthCallbacks["authorized"]>>[0]);
      expect(result).toBe(true);
    });

    it("clears the unavailable marker and restores identity once state reads succeed", async () => {
      const config = await createAuthConfig();
      vi.mocked(validateSessionIdentity)
        .mockRejectedValueOnce(new SessionStateUnavailableError("Mongo unreachable"))
        .mockResolvedValueOnce(sessionIdentity());

      const unavailable = await config.callbacks!.jwt!({
        token: tokenClaims(),
      } as unknown as JwtCallbackArgs);
      expect(unavailable).toMatchObject({ sessionUnavailable: true });

      const recovered = await config.callbacks!.jwt!({
        token: unavailable,
      } as unknown as JwtCallbackArgs);

      expect(recovered).toMatchObject({
        sub: USER_ID,
        workspaceId: WORKSPACE_ID,
        role: "admin",
      });
      expect(recovered?.sessionUnavailable).toBeUndefined();
    });

    it("projects only the validated token identity into the session", async () => {
      const config = await createAuthConfig();
      type ProjectedSession = {
        user: { id?: string; workspaceId?: string; role?: "admin" | "member" };
      };
      const projected = (await config.callbacks!.session!({
        session: { user: {}, expires: "2099-01-01T00:00:00.000Z" },
        token: { sub: USER_ID, workspaceId: WORKSPACE_ID, role: "member" },
      } as unknown as SessionCallbackArgs)) as ProjectedSession;

      expect(projected.user).toMatchObject({
        id: USER_ID,
        workspaceId: WORKSPACE_ID,
        role: "member",
      });

      const anonymous = (await config.callbacks!.session!({
        session: { user: {} },
        token: {},
      } as unknown as SessionCallbackArgs)) as ProjectedSession;
      expect(anonymous.user.id).toBeUndefined();
      expect(anonymous.user.workspaceId).toBeUndefined();
      expect(anonymous.user.role).toBeUndefined();
    });
  });
});

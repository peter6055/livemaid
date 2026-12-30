import type { DefaultSession, NextAuthConfig } from "next-auth";
import type { Adapter } from "next-auth/adapters";
import { NextResponse } from "next/server";
import { AsyncLocalStorage } from "node:async_hooks";
// next-auth re-exports this, but its entrypoint pulls in next/server; @auth/core
// is the dependency-free source of the same symbol.
import { customFetch } from "@auth/core";
import { MongoDBAdapter } from "@auth/mongodb-adapter";
import { ObjectId } from "mongodb";
import { getMongoClient } from "@/lib/db/client";
import { getAccountsCollection, getUsersCollection } from "@/lib/db/collections";
import { isDemoMode } from "@/lib/env";
import { resolveVerifiedOidcIdentity, type OidcProfile } from "./oidcIdentity";
import { createDiscoveryFetch } from "./oidcDiscovery";
import { OidcProtocolUnavailableError, verifyOidcIdToken } from "./oidcIdToken";
import { ensureAuthSecret } from "./secrets";
import { areOidcCredentialsConfigured, workspacesRequested } from "./appConfig";
import {
  SESSION_RENEW_INTERVAL_SECONDS,
  mintSessionIdentity,
  SessionStateUnavailableError,
  validateSessionIdentity,
} from "./sessionState";
import { getAuthCookieNames, getCookiePolicy } from "./cookiePolicy";
import { decodeSessionToken, encodeSessionToken } from "./sessionToken";
import { getIdentityWriteBoundary } from "./loginBoundary";
import { markLoginDenied } from "./loginBoundary";
import type { IdentityWriteBoundary } from "./mutationTypes";

declare module "next-auth" {
  interface User {
    id?: string;
    email?: string | null;
    name?: string | null;
    image?: string | null;
  }

  interface Session {
    user: {
      id?: string;
      email?: string | null;
      name?: string | null;
      image?: string | null;
      workspaceId?: string;
      role?: "owner" | "admin" | "member";
    } & DefaultSession["user"];
    // Set when session state cannot be read. The proxy and route accessor fail closed
    // (503) instead of treating the caller as signed out.
    sessionUnavailable?: boolean;
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    workspaceId?: string;
    role?: "owner" | "admin" | "member";
    sessionEpoch?: number;
    sessionStartedAt?: number;
    sessionExpiresAt?: number;
    sessionRenewedAt?: number;
    deploymentId?: string;
    // Request-local marker: the token was validly signed but its state could not be read.
    sessionUnavailable?: boolean;
  }
}

export type { Session } from "next-auth";

const DAY_IN_SECONDS = 24 * 60 * 60;

type AuthFailureStore = { error: unknown };

// Request-local only: Auth.js swallows callback errors and may keep a previously assigned
// body, so the HTTP boundary inspects this after Auth returns. Never a global flag.
const authFailureStorage = new AsyncLocalStorage<AuthFailureStore>();

export function reportAuthFailure(error: unknown): void {
  const store = authFailureStorage.getStore();
  if (store && store.error === null) store.error = error;
}

export async function runWithAuthFailureCapture<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; failure: unknown }> {
  const store: AuthFailureStore = { error: null };
  const value = await authFailureStorage.run(store, fn);
  return { value, failure: store.error };
}

function authBasePathFromEnv(): string {
  const authUrl = process.env.AUTH_URL;
  if (!authUrl) return "/api/auth";
  try {
    const pathname = new URL(authUrl).pathname.replace(/\/$/, "");
    if (pathname && pathname !== "/") return pathname;
  } catch {
    // Keep the default when AUTH_URL is not a valid absolute URL.
  }
  return "/api/auth";
}

// Auth.js emits page redirects as bare relative URLs, which drop the
// reverse-proxy prefix. Keep the prefix from BASE_URL (public site URL).
function appPagePath(page: string): string {
  if (!process.env.BASE_URL) return page;
  try {
    const prefix = new URL(process.env.BASE_URL).pathname.replace(/\/$/, "");
    return `${prefix}${page}`;
  } catch {
    return page;
  }
}

/**
 * The MongoDB adapter is only a reader for the admitted linkage. `getUserByAccount` returns the
 * exact committed provider+subject row; `linkAccount`/`createUser` can only confirm rows the
 * admission resolver already wrote, so Auth.js never performs a second raw identity write.
 */
function createOidcAdapter(): Adapter {
  const adapter = MongoDBAdapter(() => getMongoClient());
  return {
    ...adapter,
    async getUserByAccount({ provider, providerAccountId }) {
      if (provider !== "oidc" || !providerAccountId) return null;
      const accounts = await getAccountsCollection();
      const account = await accounts.findOne({ provider, providerAccountId });
      if (!account || account.type !== "oidc") return null;
      if (!(account.userId instanceof ObjectId)) return null;
      const users = await getUsersCollection();
      const user = await users.findOne({ _id: account.userId });
      if (!user || user.active === false) return null;
      return {
        id: user._id.toHexString(),
        email: user.email,
        name: user.name ?? null,
        image: user.image ?? null,
        emailVerified: null,
      };
    },
    async linkAccount(account) {
      const accounts = await getAccountsCollection();
      const existing = await accounts.findOne({
        provider: account.provider,
        providerAccountId: account.providerAccountId,
      });
      if (!existing) {
        throw new Error("OIDC linkage must be committed by the admission resolver");
      }
      if (existing.userId.toHexString() !== account.userId) {
        throw new Error("OIDC linkage conflicts with the admitted subject");
      }
    },
    async createUser() {
      throw new Error("OIDC user creation is owned by the admission resolver");
    },
  };
}

export async function createAuthConfig(boundary?: IdentityWriteBoundary): Promise<NextAuthConfig> {
  // The identity-write boundary is installed per login request; the explicit argument wins,
  // otherwise it comes from the request-local context. Absent = deny in auth mode.
  const identityBoundary = boundary ?? getIdentityWriteBoundary();
  // Instrumentation should set AUTH_URL at startup, but in long-running dev
  // servers (or any environment where the instrumentation hook did not run)
  // we populate it here so Auth.js redirect URLs keep the proxy prefix.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // BASE_URL is the full public site URL including any proxy prefix.
    const baseUrl = (process.env.BASE_URL ?? "").replace(/\/$/, "");
    if (baseUrl && !process.env.AUTH_URL) {
      process.env.AUTH_URL = `${baseUrl}/api/auth`;
    }
  }

  // Auth.js createActionURL keeps AUTH_URL's path only when basePath matches
  // that pathname exactly; otherwise the proxy prefix is wiped from redirect_uri.
  const oidcIssuer = process.env.AUTH_OIDC_ISSUER?.trim();
  const oidcClientId = process.env.AUTH_OIDC_CLIENT_ID?.trim();
  const discoveryFetch = oidcIssuer ? createDiscoveryFetch(oidcIssuer) : undefined;
  return {
    basePath: authBasePathFromEnv(),
    adapter: createOidcAdapter(),
    providers: [
      () => ({
        id: "oidc",
        name: "OIDC",
        type: "oidc",
        issuer: oidcIssuer,
        clientId: oidcClientId,
        clientSecret: process.env.AUTH_OIDC_CLIENT_SECRET,
        // Discovery is fetched on every sign-in and callback; cache only the exact discovery URL.
        ...(discoveryFetch ? { [customFetch]: discoveryFetch } : {}),
        // OIDC must bind the browser nonce, state and S256 PKCE; the nonce cookie is validated
        // by native Auth.js and the ID token signature is checked before admission.
        checks: ["pkce", "state", "nonce"],
        // Identity is provider+subject only. Linking by email would let an unverified or
        // attacker-controlled email adopt an existing account, so it stays disabled.
        allowDangerousEmailAccountLinking: false,
        profile(profile) {
          return {
            id: profile.sub,
            name: profile.name,
            email: profile.email,
            image: profile.picture,
          };
        },
      }),
    ],
    session: {
      strategy: "jwt",
      maxAge: DAY_IN_SECONDS,
      // Auth.js always re-encodes a JWT session; the real 600s renewal gate is enforced by
      // encodeSessionToken through the signed sessionRenewedAt claim, not by updateAge.
      updateAge: SESSION_RENEW_INTERVAL_SECONDS,
    },
    jwt: {
      encode: encodeSessionToken,
      decode: decodeSessionToken,
    },
    cookies: (() => {
      const policy = getCookiePolicy();
      const names = getAuthCookieNames(policy);
      // Host-only (no Domain) and namespaced by deployment id. The __Secure- prefix requires
      // Secure, which the policy only omits for plain-HTTP dev.
      const options = {
        httpOnly: true,
        sameSite: "lax" as const,
        path: policy.path,
        secure: policy.secure,
      };
      const protocolTtl = 60 * 15;
      return {
        sessionToken: { name: names.sessionToken, options },
        callbackUrl: { name: names.callbackUrl, options },
        csrfToken: { name: names.csrfToken, options },
        pkceCodeVerifier: {
          name: names.pkceCodeVerifier,
          options: { ...options, maxAge: protocolTtl },
        },
        state: { name: names.state, options: { ...options, maxAge: protocolTtl } },
        nonce: { name: names.nonce, options: { ...options, maxAge: protocolTtl } },
        webauthnChallenge: {
          name: names.webauthnChallenge,
          options: { ...options, maxAge: protocolTtl },
        },
      };
    })(),
    pages: {
      signIn: "/login",
      // Without this, Auth.js lands on /api/auth/error?error=AccessDenied.
      error: appPagePath("/login"),
    },
    trustHost: true,
    // Only workspace mode needs a real signing secret (generated and persisted
    // under data/.livemaid/ when AUTH_SECRET is unset). Standalone keeps the
    // unused /api/auth handlers constructible without touching the data dir.
    secret: workspacesRequested()
      ? ensureAuthSecret()
      : process.env.AUTH_SECRET || "standalone-unused-secret",
    callbacks: {
      async authorized({ request, auth }) {
        const pathname = request.nextUrl.pathname;
        if (pathname === "/login" || pathname.startsWith("/api/auth/")) return true;
        // Unavailable session state is not "signed out": defer to the proxy so it can
        // answer 503 instead of a 401/login redirect (returning false or a Response here
        // would short-circuit the marker check in proxy.ts).
        if (auth?.sessionUnavailable) return true;
        if (auth?.user?.id) return true;
        // API consumers get a machine-readable 401; browsers get the sign-in page.
        if (pathname.startsWith("/api/")) {
          return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        return false;
      },
      async signIn({ profile, account }) {
        if (!(await areOidcCredentialsConfigured())) {
          throw new Error("Authentication is not configured.");
        }

        if (isDemoMode()) {
          return true;
        }

        // No request-local boundary means no admitted login: never default to a no-op or
        // provision from an uncontextualized call.
        if (!identityBoundary) {
          markLoginDenied();
          return false;
        }

        const oidcProfile = profile as OidcProfile | undefined;
        if (
          !oidcProfile ||
          !account ||
          typeof oidcProfile.email !== "string" ||
          !oidcProfile.email.trim()
        ) {
          markLoginDenied();
          return false;
        }

        if (
          account.provider !== "oidc" ||
          account.type !== "oidc" ||
          !oidcProfile.sub ||
          account.providerAccountId !== oidcProfile.sub
        ) {
          return false;
        }

        // Auth.js validates state/PKCE/nonce/claims but not the ID-token signature. Verify it
        // against the configured issuer's published RS256 keys before any admission, and use
        // only the signature-verified claims from here on. A native/verified subject or issuer
        // mismatch is a denial; an unreachable JWKS is a request-local unavailable (503).
        let verified: OidcProfile & { iss: string };
        try {
          const idToken = (account as { id_token?: unknown }).id_token;
          if (typeof idToken !== "string" || idToken.length === 0) {
            markLoginDenied();
            return false;
          }
          if (!oidcIssuer || !oidcClientId) {
            throw new OidcProtocolUnavailableError("OIDC issuer/client is not configured");
          }
          verified = await verifyOidcIdToken(idToken, oidcIssuer, oidcClientId);
        } catch (error) {
          if (error instanceof OidcProtocolUnavailableError) {
            reportAuthFailure(error);
            throw error;
          }
          markLoginDenied();
          return false;
        }

        if (oidcProfile.sub !== verified.sub || oidcProfile.iss !== verified.iss) {
          markLoginDenied();
          return false;
        }

        // The resolver validates the literal email_verified/issuer claims before any read-only
        // admission, then seals the single journaled identity write. Any failure is a denial;
        // an uncertain post-write outcome retains the locks for reconciliation.
        try {
          await resolveVerifiedOidcIdentity(
            verified,
            {
              provider: account.provider,
              type: account.type,
              providerAccountId: account.providerAccountId,
            },
            identityBoundary,
          );
        } catch {
          markLoginDenied();
          return false;
        }

        return true;
      },
      async jwt({ token, user, trigger }) {
        // Only a freshly admitted login mints identity. `update` is untrusted client input
        // and falls through to the same current-authority validation as every other read.
        if (trigger === "signIn" || trigger === "signUp") {
          const userId = user?.id ?? token.sub;
          if (!userId) return null;
          try {
            const identity = await mintSessionIdentity(userId);
            token.sub = identity.userId;
            token.workspaceId = identity.workspaceId;
            token.role = identity.role;
            token.sessionEpoch = identity.sessionEpoch;
            token.sessionStartedAt = identity.sessionStartedAt;
            token.sessionExpiresAt = identity.sessionExpiresAt;
            token.sessionRenewedAt = identity.sessionStartedAt;
            token.deploymentId = identity.deploymentId;
            delete token.sessionUnavailable;
          } catch (error) {
            // A failed mint denies the identity; it never provisions a workspace.
            reportAuthFailure(error);
            return null;
          }
          return token;
        }

        // Every read is re-validated against current Mongo authority, epoch and deadline.
        // Invalid claims become no session (Auth.js then clears the cookie); only a typed
        // infrastructure failure becomes an unavailable marker. The signed claims stay on the
        // token so a recovered database can re-establish the session, but the marker prevents
        // any identity projection in the meantime. Other errors propagate instead of degrading
        // to an anonymous session.
        try {
          const identity = await validateSessionIdentity(token);
          if (!identity) return null;
          token.sub = identity.userId;
          token.workspaceId = identity.workspaceId;
          token.role = identity.role;
          token.sessionEpoch = identity.sessionEpoch;
          token.sessionStartedAt = identity.sessionStartedAt;
          token.sessionExpiresAt = identity.sessionExpiresAt;
          token.deploymentId = identity.deploymentId;
          delete token.sessionUnavailable;
        } catch (error) {
          reportAuthFailure(error);
          if (!(error instanceof SessionStateUnavailableError)) throw error;
          token.sessionUnavailable = true;
        }
        return token;
      },
      async session({ session, token }) {
        // A token that failed validation resolves to null before this callback is reached.
        if (token.sessionUnavailable) {
          // Blank every identity field so a dependency failure never looks like a user.
          session.user = {} as typeof session.user;
          session.sessionUnavailable = true;
          return session;
        }
        if (token.sub) session.user.id = token.sub;
        session.user.workspaceId = token.workspaceId;
        session.user.role = token.role;
        // Clamp the JSON expiry to the immutable absolute deadline, never a fresh 24h window.
        if (typeof token.sessionExpiresAt === "number") {
          session.expires = new Date(
            token.sessionExpiresAt * 1000,
          ).toISOString() as unknown as typeof session.expires;
        }
        return session;
      },
    },
  };
}

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_COOKIE_SUFFIXES,
  getAuthCookieNames,
  getCookiePolicy,
  SESSION_COOKIE_SUFFIX,
} from "@/lib/auth/cookiePolicy";
import { DeploymentIdentityError } from "@/lib/auth/deploymentIdentity";

const ENV_KEYS = ["BASE_URL", "WORKSPACES_ENABLED", "DEMO_MODE", "NODE_ENV"] as const;
const saved = new Map<string, string | undefined>();

function id(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  delete process.env.BASE_URL;
  delete process.env.WORKSPACES_ENABLED;
  delete process.env.DEMO_MODE;
  vi.stubEnv("NODE_ENV", "development");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else (process.env as Record<string, string | undefined>)[key] = value;
  }
  saved.clear();
  vi.unstubAllEnvs();
});

describe("deployment cookie policy", () => {
  it("namespaces every Auth.js cookie by the first 16 hex of the canonical deployment", () => {
    process.env.BASE_URL = "https://example.com/livemaid";
    const policy = getCookiePolicy();
    const deploymentId = id("https://example.com/livemaid");

    expect(policy).toEqual({
      deploymentId,
      sessionName: `__Secure-livemaid.${deploymentId}.session-token`,
      path: "/livemaid",
      secure: true,
    });
    expect(getAuthCookieNames(policy)).toEqual({
      sessionToken: `__Secure-livemaid.${deploymentId}.${AUTH_COOKIE_SUFFIXES.sessionToken}`,
      callbackUrl: `__Secure-livemaid.${deploymentId}.callback-url`,
      csrfToken: `__Secure-livemaid.${deploymentId}.csrf-token`,
      pkceCodeVerifier: `__Secure-livemaid.${deploymentId}.pkce.code_verifier`,
      state: `__Secure-livemaid.${deploymentId}.state`,
      nonce: `__Secure-livemaid.${deploymentId}.nonce`,
      webauthnChallenge: `__Secure-livemaid.${deploymentId}.challenge`,
    });
  });

  it("uses the normalized application path for every auth cookie", () => {
    const vectors: Array<[string, string]> = [
      ["https://example.com", "/"],
      ["https://example.com/", "/"],
      ["https://example.com/livemaid", "/livemaid"],
      ["https://example.com/livemaid///", "/livemaid"],
      ["https://example.com/nested/livemaid", "/nested/livemaid"],
      ["http://localhost:23001/prefix", "/prefix"],
    ];
    for (const [baseUrl, path] of vectors) {
      const policy = getCookiePolicy(baseUrl);
      expect(policy.path, baseUrl).toBe(path);
      expect(policy.path, `${baseUrl} must never use the Auth.js endpoint prefix`).not.toContain(
        "/api/auth",
      );
      const names = Object.values(getAuthCookieNames(policy));
      expect(names).toHaveLength(7);
      for (const name of names) {
        // One namespace, so every chunk/protocol descriptor shares the application scope.
        expect(name.startsWith(policy.sessionName.slice(0, -SESSION_COOKIE_SUFFIX.length))).toBe(
          true,
        );
      }
    }
  });

  it("never emits a Domain, __Host- prefix or legacy name", () => {
    process.env.BASE_URL = "https://example.com";
    const names = Object.values(getAuthCookieNames(getCookiePolicy()));
    for (const name of names) {
      expect(name).not.toContain("Domain");
      expect(name).not.toContain("__Host-");
      expect(name).not.toContain("authjs.");
      expect(name).not.toBe("next-auth.session-token");
    }
  });

  it("uses an explicit base URL instead of the environment", () => {
    process.env.BASE_URL = "https://env.example/other";
    const policy = getCookiePolicy("https://explicit.example/livemaid");
    expect(policy.deploymentId).toBe(id("https://explicit.example/livemaid"));
  });

  it("treats trailing-slash spellings as the same deployment", () => {
    const a = getCookiePolicy("https://example.com/livemaid");
    const b = getCookiePolicy("https://example.com/livemaid///");
    expect(b).toEqual(a);
  });

  it("distinguishes host, port and path deployments", () => {
    const root = getCookiePolicy("https://example.com");
    const prefixed = getCookiePolicy("https://example.com/livemaid");
    const otherHost = getCookiePolicy("https://other.example");
    const otherPort = getCookiePolicy("https://example.com:8443");
    expect(
      new Set([
        root.deploymentId,
        prefixed.deploymentId,
        otherHost.deploymentId,
        otherPort.deploymentId,
      ]).size,
    ).toBe(4);
    expect(
      new Set([
        root.sessionName,
        prefixed.sessionName,
        otherHost.sessionName,
        otherPort.sessionName,
      ]).size,
    ).toBe(4);
  });

  it("marks HTTPS secure even in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    const policy = getCookiePolicy("https://localhost:3443");
    expect(policy.secure).toBe(true);
    expect(policy.sessionName.startsWith("__Secure-")).toBe(true);
  });

  it("leaves an isolated HTTP dev deployment non-secure", () => {
    vi.stubEnv("NODE_ENV", "development");
    const policy = getCookiePolicy("http://localhost:23001");
    expect(policy.secure).toBe(false);
    expect(policy.sessionName.startsWith("__Secure-")).toBe(false);
    expect(policy.sessionName).toContain(
      `livemaid.${policy.deploymentId}.${SESSION_COOKIE_SUFFIX}`,
    );
  });

  it("rejects a production deployment over plain HTTP", () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.WORKSPACES_ENABLED = "true";
    expect(() => getCookiePolicy("http://example.com")).toThrow(DeploymentIdentityError);
  });

  it("rejects a missing or malformed production deployment URL", () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.WORKSPACES_ENABLED = "true";
    expect(() => getCookiePolicy(undefined)).toThrow(DeploymentIdentityError);
    expect(() => getCookiePolicy("not a url")).toThrow(DeploymentIdentityError);
    expect(() => getCookiePolicy("https://user:secret@example.com")).toThrow(
      DeploymentIdentityError,
    );
  });

  it("keeps the unused standalone/demo factory constructible", () => {
    vi.stubEnv("NODE_ENV", "production");
    const standalone = getCookiePolicy(undefined);
    expect(standalone).toEqual({
      deploymentId: "standalone",
      sessionName: "livemaid.standalone.session-token",
      path: "/",
      secure: false,
    });

    process.env.DEMO_MODE = "true";
    process.env.WORKSPACES_ENABLED = "true";
    expect(getCookiePolicy(undefined)).toEqual(standalone);
  });
});

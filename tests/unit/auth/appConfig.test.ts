import { describe, it, expect, beforeEach } from "vitest";
import { isDemoMode } from "@/lib/env";
import {
  mongoUriConfigured,
  areOidcCredentialsConfigured,
  isAuthConfigurationComplete,
  isAuthEnabled,
  workspacesRequested,
} from "@/lib/auth/appConfig";

describe("appConfig", () => {
  beforeEach(() => {
    delete process.env.MONGODB_URI;
    delete process.env.MODE;
    delete process.env.AUTH_OIDC_ISSUER;
    delete process.env.AUTH_OIDC_CLIENT_ID;
    delete process.env.AUTH_OIDC_CLIENT_SECRET;
  });

  it("reports mongoUriConfigured from process.env", () => {
    expect(mongoUriConfigured()).toBe(false);
    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    expect(mongoUriConfigured()).toBe(true);
  });

  it("reports OIDC credentials as unconfigured when unset", () => {
    expect(areOidcCredentialsConfigured()).toBe(false);
  });

  it("reports OIDC credentials when all AUTH_OIDC_* vars are set", () => {
    process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";
    expect(areOidcCredentialsConfigured()).toBe(true);
  });

  it("requests workspaces only for MODE=WORKSPACE", () => {
    expect(workspacesRequested()).toBe(false);

    for (const value of ["STANDALONE", "DEMO", "false", "true", "1", ""]) {
      process.env.MODE = value;
      expect(workspacesRequested(), value).toBe(false);
    }

    process.env.MODE = "WORKSPACE";
    expect(workspacesRequested()).toBe(true);
  });

  it("defaults to STANDALONE when MODE is unset", () => {
    delete process.env.MODE;
    expect(isDemoMode()).toBe(false);
    expect(workspacesRequested()).toBe(false);
    expect(isAuthEnabled()).toBe(false);
  });

  it("tolerates case and surrounding whitespace in MODE", () => {
    process.env.MODE = " workspace ";
    expect(workspacesRequested()).toBe(true);
    expect(isDemoMode()).toBe(false);

    process.env.MODE = "Demo";
    expect(isDemoMode()).toBe(true);
    expect(workspacesRequested()).toBe(false);
  });

  it("reports the configuration as complete only with Mongo and OIDC", () => {
    expect(isAuthConfigurationComplete()).toBe(false);

    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    expect(isAuthConfigurationComplete()).toBe(false);

    process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";
    expect(isAuthConfigurationComplete()).toBe(true);
  });

  it("enables auth whenever workspaces are requested", () => {
    expect(isAuthEnabled()).toBe(false);
    process.env.MODE = "WORKSPACE";
    expect(isAuthEnabled()).toBe(true);
  });

  it("incomplete workspace configuration enables auth mode (fail closed)", () => {
    process.env.MODE = "WORKSPACE";
    expect(isAuthConfigurationComplete()).toBe(false);
    expect(isAuthEnabled()).toBe(true);

    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    expect(isAuthConfigurationComplete()).toBe(false);
    expect(isAuthEnabled()).toBe(true);
  });

  it("reports auth as disabled in demo mode even when workspace env is set", () => {
    process.env.MODE = "DEMO";
    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";

    expect(isDemoMode()).toBe(true);
    expect(workspacesRequested()).toBe(false);
    expect(isAuthEnabled()).toBe(false);
  });
});

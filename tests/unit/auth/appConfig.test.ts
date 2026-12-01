import { describe, it, expect, beforeEach } from "vitest";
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
    delete process.env.DEMO_MODE;
    delete process.env.WORKSPACES_ENABLED;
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

  it("requests workspaces only when WORKSPACES_ENABLED is truthy", () => {
    expect(workspacesRequested()).toBe(false);

    for (const value of ["1", "true", "yes", "TRUE", " Yes "]) {
      process.env.WORKSPACES_ENABLED = value;
      expect(workspacesRequested()).toBe(true);
    }

    process.env.WORKSPACES_ENABLED = "false";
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
    process.env.WORKSPACES_ENABLED = "true";
    expect(isAuthEnabled()).toBe(true);
  });

  it("incomplete workspace configuration enables auth mode (fail closed)", () => {
    process.env.WORKSPACES_ENABLED = "true";
    expect(isAuthConfigurationComplete()).toBe(false);
    expect(isAuthEnabled()).toBe(true);

    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    expect(isAuthConfigurationComplete()).toBe(false);
    expect(isAuthEnabled()).toBe(true);
  });

  it("reports auth as disabled in demo mode even when workspace env is set", () => {
    process.env.DEMO_MODE = "true";
    process.env.WORKSPACES_ENABLED = "true";
    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
    process.env.AUTH_OIDC_CLIENT_ID = "client-id";
    process.env.AUTH_OIDC_CLIENT_SECRET = "client-secret";

    expect(workspacesRequested()).toBe(false);
    expect(isAuthEnabled()).toBe(false);
  });
});

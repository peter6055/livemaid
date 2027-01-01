vi.mock("@/lib/security/rateLimitRequest", () => ({
  // Route-authorization suites do not exercise the rate limiter; isolate them from its backend.
  assertActorRateLimit: vi.fn(async () => {}),
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
}));

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

vi.mock("@/lib/env", () => ({ isDemoMode: vi.fn(() => false) }));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
  isAuthEnabled: vi.fn(() => false),
  AuthorizationError: class AuthorizationError extends Error {
    constructor(message = "Forbidden") {
      super(message);
      this.name = "AuthorizationError";
    }
  },
}));

// Keep the real owner-precondition helpers; only stub the server-derived owner/session lookup.
vi.mock("@/lib/auth/clientOwner", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/auth/clientOwner")>("@/lib/auth/clientOwner");
  return { ...actual, getClientOwner: vi.fn() };
});
// Telemetry durability is exercised by the real security-event suite; route/proxy suites must
// not create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));

vi.mock("@/lib/preferences/store", () => ({
  LOCAL_PREFERENCE_OWNER: "local",
  preferencesStorageConfigured: vi.fn(() => true),
  readPreferences: vi.fn(async () => ({ preferences: {}, stored: false })),
  resolvePreferenceOwner: (userId?: string | null) => userId ?? "local",
  writePreferences: vi.fn(async () => ({})),
}));

import * as clientOwner from "@/lib/auth/clientOwner";
import * as env from "@/lib/env";
import * as store from "@/lib/preferences/store";
import { GET, PATCH } from "@/app/api/preferences/route";
import { PREFERENCE_DEFAULTS } from "@/lib/preferences/core";
import type { ClientOwner } from "@/lib/clientIdentity";

const STANDALONE: ClientOwner = {
  deploymentId: "local-deployment",
  userId: "local",
  workspaceId: null,
};
const WORKSPACE: ClientOwner = {
  deploymentId: "local-deployment",
  userId: "user-42",
  workspaceId: "workspace-1",
};

const OWNER_HEADER = "x-livemaid-owner";

function ownerKey(userId: string, deploymentId = STANDALONE.deploymentId): string {
  return JSON.stringify([deploymentId, userId, null]);
}

function patchRequest(
  body: unknown,
  headers: Record<string, string> = { [OWNER_HEADER]: ownerKey("local") },
) {
  return new Request("http://localhost/api/preferences", {
    method: "PATCH",
    headers: { "content-type": "application/json", origin: "http://localhost", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function getRequest(headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/preferences", { headers });
}

beforeEach(() => {
  vi.stubEnv("BASE_URL", "http://localhost");
  vi.clearAllMocks();
  vi.mocked(env.isDemoMode).mockReturnValue(false);
  vi.mocked(clientOwner.getClientOwner).mockResolvedValue(STANDALONE);
  vi.mocked(store.preferencesStorageConfigured).mockReturnValue(true);
  vi.mocked(store.readPreferences).mockResolvedValue({
    preferences: PREFERENCE_DEFAULTS,
    stored: false,
  });
  vi.mocked(store.writePreferences).mockResolvedValue(PREFERENCE_DEFAULTS);
});

describe("GET /api/preferences", () => {
  it("reads the standalone owner when auth is disabled", async () => {
    const response = await GET(getRequest());
    expect(response.status).toBe(200);
    expect(store.readPreferences).toHaveBeenCalledWith("local");
  });

  it("reads the signed-in user's document in workspace mode", async () => {
    vi.mocked(clientOwner.getClientOwner).mockResolvedValue(WORKSPACE);

    const response = await GET(getRequest());
    expect(response.status).toBe(200);
    expect(store.readPreferences).toHaveBeenCalledWith("user-42");
  });

  it("rejects an unauthenticated request in workspace mode", async () => {
    vi.mocked(clientOwner.getClientOwner).mockResolvedValue(null);

    const response = await GET(getRequest());
    expect(response.status).toBe(401);
    expect(store.readPreferences).not.toHaveBeenCalled();
  });

  it("returns 503 when MongoDB is not configured", async () => {
    vi.mocked(store.preferencesStorageConfigured).mockReturnValue(false);

    const response = await GET(getRequest());
    expect(response.status).toBe(503);
    expect(store.readPreferences).not.toHaveBeenCalled();
  });

  it("serves defaults in demo mode without touching storage", async () => {
    vi.mocked(env.isDemoMode).mockReturnValue(true);

    const response = await GET(getRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ preferences: PREFERENCE_DEFAULTS, stored: false });
    expect(store.readPreferences).not.toHaveBeenCalled();
  });

  it("fences a supplied GET owner without changing ordinary headerless reads", async () => {
    vi.mocked(clientOwner.getClientOwner).mockResolvedValue(WORKSPACE);

    const captured = await GET(getRequest({ [OWNER_HEADER]: ownerKey("user-42") }));
    expect(captured.status).toBe(200);
    expect(store.readPreferences).toHaveBeenCalledWith("user-42");

    vi.mocked(store.readPreferences).mockClear();
    for (const forged of [
      ownerKey("user-99"),
      ownerKey("user-42", "other-deployment"),
      // Preference reads are user-scoped: the selected-workspace key is not the precondition.
      JSON.stringify([WORKSPACE.deploymentId, WORKSPACE.userId, WORKSPACE.workspaceId]),
      "not-json",
      `${ownerKey("user-42")},${ownerKey("user-42")}`,
    ]) {
      const response = await GET(getRequest({ [OWNER_HEADER]: forged }));
      expect(response.status, forged).toBe(409);
      expect(await response.json()).toEqual({ error: "owner_changed" });
    }
    expect(store.readPreferences).not.toHaveBeenCalled();

    const ordinary = await GET(getRequest());
    expect(ordinary.status).toBe(200);
    expect(store.readPreferences).toHaveBeenCalledWith("user-42");
  });
});

describe("PATCH /api/preferences", () => {
  it("writes only validated fields for the standalone owner", async () => {
    vi.mocked(store.writePreferences).mockResolvedValue({
      ...PREFERENCE_DEFAULTS,
      theme: "dark",
    });

    const response = await PATCH(
      patchRequest({ theme: "dark", bogus: "x", usageAnalytics: "yes" }),
    );

    expect(response.status).toBe(200);
    expect(store.writePreferences).toHaveBeenCalledWith("local", { theme: "dark" });
  });

  it("requires the captured user owner for every PATCH", async () => {
    vi.mocked(clientOwner.getClientOwner).mockResolvedValue(WORKSPACE);
    const captured = { [OWNER_HEADER]: ownerKey("user-42") };

    const accepted = await PATCH(patchRequest({ theme: "dark" }, captured));
    expect(accepted.status).toBe(200);
    expect(store.writePreferences).toHaveBeenCalledWith("user-42", { theme: "dark" });

    vi.mocked(store.writePreferences).mockClear();
    for (const forged of [
      {},
      { [OWNER_HEADER]: "" },
      { [OWNER_HEADER]: ownerKey("user-99") },
      { [OWNER_HEADER]: ownerKey("user-42", "other-deployment") },
      { [OWNER_HEADER]: JSON.stringify([WORKSPACE.deploymentId, WORKSPACE.userId, "ws-2"]) },
      { [OWNER_HEADER]: JSON.stringify([WORKSPACE.deploymentId, WORKSPACE.userId]) },
      { [OWNER_HEADER]: "not-json" },
      { [OWNER_HEADER]: `${ownerKey("user-42")},${ownerKey("user-42")}` },
    ]) {
      const response = await PATCH(
        patchRequest({ theme: "dark" }, forged as Record<string, string>),
      );
      expect(response.status, JSON.stringify(forged)).toBe(409);
      expect(await response.json()).toEqual({ error: "owner_changed" });
    }
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects a body with no valid fields", async () => {
    const response = await PATCH(patchRequest({ theme: "sepia", nothing: true }));
    expect(response.status).toBe(400);
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects an oversized metadata body with 413 before writing", async () => {
    const response = await PATCH(
      patchRequest({ theme: "dark", pad: "x".repeat(70_000) } as Record<string, unknown>),
    );
    expect(response.status).toBe(413);
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects unsupported media types with 415", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/preferences", {
        method: "PATCH",
        headers: {
          "content-type": "text/plain",
          origin: "http://localhost",
          [OWNER_HEADER]: ownerKey("local"),
        },
        body: JSON.stringify({ theme: "dark" }),
      }),
    );
    expect(response.status).toBe(415);
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects an unparsable body", async () => {
    const response = await PATCH(patchRequest("{not json"));
    expect(response.status).toBe(400);
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects writes in demo mode", async () => {
    vi.mocked(env.isDemoMode).mockReturnValue(true);

    const response = await PATCH(patchRequest({ theme: "dark" }));
    expect(response.status).toBe(403);
    expect(store.writePreferences).not.toHaveBeenCalled();
  });

  it("rejects an untrusted origin before reading the body or preferences", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/preferences", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "http://evil.example",
          [OWNER_HEADER]: ownerKey("local"),
        },
        body: JSON.stringify({ theme: "dark" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Untrusted mutation origin" });
    expect(store.writePreferences).not.toHaveBeenCalled();
  });
});

afterAll(() => {
  vi.unstubAllEnvs();
});

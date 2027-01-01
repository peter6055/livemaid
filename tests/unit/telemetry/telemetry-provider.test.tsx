// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, StrictMode, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClientLifetime, ClientOwner } from "@/lib/clientIdentity";

const h = vi.hoisted(() => {
  const ownerA = { deploymentId: "dep", userId: "user-a", workspaceId: "ws" };
  const ownerB = { deploymentId: "dep", userId: "user-b", workspaceId: "ws" };
  const controller = new AbortController();
  const lifetime: ClientLifetime = {
    owner: ownerA,
    ownerKey: '["dep","user-a","ws"]',
    generation: 1,
    signal: controller.signal,
  };
  const update = vi.fn();
  const revoke = vi.fn();
  const setConsent = vi.fn();
  const initTelemetry = vi.fn();
  return {
    ownerA,
    ownerB,
    lifetime,
    status: "ready" as "ready" | "checking",
    current: true,
    update,
    revoke,
    setConsent,
    initTelemetry,
    cleanup: null as null | (() => void),
  };
});

vi.mock("@/lib/clientIdentity", () => ({
  ownerKey: (owner: ClientOwner) =>
    JSON.stringify([owner.deploymentId, owner.userId, owner.workspaceId]),
  captureClientLifetime: () => (h.status === "ready" ? h.lifetime : null),
  getClientIdentitySnapshot: () => ({
    owner: h.status === "ready" ? h.lifetime.owner : null,
    generation: h.current ? h.lifetime.generation : h.lifetime.generation + 1,
    status: h.status,
  }),
  isCurrentClientLifetime: () => h.current && h.status === "ready",
}));

vi.mock("@/lib/clientIdentityProvider", () => ({
  useClientIdentity: () => ({
    owner: h.status === "ready" ? h.lifetime.owner : null,
    generation: h.current ? h.lifetime.generation : h.lifetime.generation + 1,
    status: h.status,
    captureClientLifetime: () => (h.status === "ready" ? h.lifetime : null),
    isCurrentClientLifetime: () => h.current && h.status === "ready",
    registerClientCleanup: (cleanup: () => void) => {
      h.cleanup = cleanup;
      return () => {
        h.cleanup = null;
      };
    },
  }),
}));

vi.mock("@/lib/preferences/provider", () => ({
  usePreferences: () => ({
    prefs: { usageAnalytics: true, debugReporting: true },
    hydrated: true,
    update: h.update,
    reset: vi.fn(),
  }),
}));

vi.mock("@/lib/telemetry/index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/telemetry/index")>();
  return {
    ...actual,
    initTelemetry: h.initTelemetry,
    setConsent: h.setConsent,
    revokeTelemetry: h.revoke,
  };
});

const { TelemetryProvider, useTelemetry } = await import("@/lib/telemetry/telemetryProvider");

let context: ReturnType<typeof useTelemetry> | null = null;
function Probe() {
  const value = useTelemetry();
  useEffect(() => {
    context = value;
  }, [value]);
  return null;
}

function render(node: ReactNode, root: Root) {
  return act(async () => {
    root.render(node);
  });
}

describe("TelemetryProvider", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.status = "ready";
    h.current = true;
    h.update.mockReset();
    h.revoke.mockReset();
    h.setConsent.mockReset();
    h.initTelemetry.mockReset();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("revokes synchronously before preference persistence", async () => {
    const order: string[] = [];
    h.revoke.mockImplementation(() => order.push("revoke"));
    h.update.mockImplementation(() => order.push("persist"));

    await render(
      <TelemetryProvider config={{ dsn: "" }}>
        <Probe />
      </TelemetryProvider>,
      root,
    );

    await act(async () => context?.setUsageAnalytics(false));
    expect(order[0]).toBe("revoke");
    expect(order[1]).toBe("persist");
    expect(h.update).toHaveBeenCalledWith("usageAnalytics", false);
  });

  it("ignores delayed activation after the owner changes", async () => {
    h.status = "checking";
    await render(
      <TelemetryProvider config={{ dsn: "" }}>
        <Probe />
      </TelemetryProvider>,
      root,
    );
    expect(h.setConsent.mock.calls.at(-1)?.[0]).toMatchObject({
      ownerKey: null,
      usageAnalytics: false,
      debugReporting: false,
    });
    expect(context?.usageAnalytics).toBe(false);

    // A late import/activation while the old lifetime is still around must not opt anyone in.
    h.status = "ready";
    h.current = false;
    await render(
      <TelemetryProvider config={{ dsn: "" }}>
        <Probe />
      </TelemetryProvider>,
      root,
    );
    expect(h.setConsent.mock.calls.at(-1)?.[0]).toMatchObject({
      ownerKey: null,
      usageAnalytics: false,
      debugReporting: false,
    });
  });

  it("console toggles use owner-bound preferences", async () => {
    await render(
      <TelemetryProvider config={{ dsn: "" }}>
        <Probe />
      </TelemetryProvider>,
      root,
    );

    act(() => {
      (
        window as unknown as {
          LiveMaidDiagnostics: { setDebugReporting: (value: boolean) => void };
        }
      ).LiveMaidDiagnostics.setDebugReporting(false);
    });

    expect(h.revoke).toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledWith("debugReporting", false);
  });

  it("StrictMode cannot duplicate or revive a client", async () => {
    await render(
      <StrictMode>
        <TelemetryProvider config={{ dsn: "" }}>
          <Probe />
        </TelemetryProvider>
      </StrictMode>,
      root,
    );
    const calls = h.setConsent.mock.calls.map((call) => call[0]);
    expect(calls.length).toBeGreaterThan(0);
    for (const consent of calls) {
      expect(consent).toMatchObject({
        usageAnalytics: true,
        debugReporting: true,
      });
    }
    expect(h.setConsent.mock.calls.at(-1)?.[0]).toEqual({
      ownerKey: '["dep","user-a",null]',
      usageAnalytics: true,
      debugReporting: true,
    });
  });
});

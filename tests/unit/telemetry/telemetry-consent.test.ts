// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import type { ClientOwner } from "@/lib/clientIdentity";
import type { TelemetryBreadcrumb, TelemetryEvent } from "@/lib/telemetry/types";
import { normalizeBrowserDsn } from "@/lib/telemetry/config";

const OWNER_A: ClientOwner = { deploymentId: "dep", userId: "user-a", workspaceId: "ws-a" };
const OWNER_B: ClientOwner = { deploymentId: "dep", userId: "user-b", workspaceId: "ws-b" };

function recordingAdapter() {
  const events: TelemetryEvent[] = [];
  let disposed = 0;
  return {
    events,
    get disposed() {
      return disposed;
    },
    adapter: {
      kind: "sentry" as const,
      send(event: TelemetryEvent) {
        events.push(event);
        return "event-1";
      },
      async flush() {},
      dispose() {
        disposed += 1;
      },
    },
  };
}

async function fresh() {
  vi.resetModules();
  const identity = await import("@/lib/clientIdentity");
  const mod = await import("@/lib/telemetry/index");
  identity.installClientIdentity(OWNER_A, "workspace");
  mod.initTelemetry({ dsn: "" });
  return { identity, mod };
}

function projection(identity: typeof import("@/lib/clientIdentity"), owner: ClientOwner) {
  return identity.ownerKey({ ...owner, workspaceId: null });
}

describe("telemetry consent", () => {
  it("applies the stored consent flags passed by the preferences provider", async () => {
    const { identity, mod } = await fresh();
    mod.setConsent({
      ownerKey: projection(identity, OWNER_A),
      usageAnalytics: true,
      debugReporting: true,
    });
    expect(mod.getTelemetry()?.usageAnalytics).toBe(true);
    expect(mod.getTelemetry()?.debugReporting).toBe(true);

    const off = await fresh();
    off.mod.setConsent({
      ownerKey: projection(off.identity, OWNER_A),
      usageAnalytics: false,
      debugReporting: false,
    });
    expect(off.mod.getTelemetry()?.usageAnalytics).toBe(false);
    expect(off.mod.getTelemetry()?.debugReporting).toBe(false);
  });

  it("treats a non-boolean consent value as opted out", async () => {
    const { identity, mod } = await fresh();
    mod.setConsent({
      ownerKey: projection(identity, OWNER_A),
      usageAnalytics: "true",
      debugReporting: 1,
    } as never);
    expect(mod.getTelemetry()?.usageAnalytics).toBe(false);
    expect(mod.getTelemetry()?.debugReporting).toBe(false);
  });

  it("gates messages and errors on the consent flags", async () => {
    const { mod } = await fresh();
    const rec = recordingAdapter();
    const telemetry = new mod.Telemetry(
      rec.adapter,
      { usageAnalytics: true, debugReporting: false },
      "test-session",
    );

    telemetry.addBreadcrumb({ category: "editor", message: "Undo" });
    telemetry.captureError(new Error("boom"));
    expect(rec.events.map((event) => event.name)).toEqual(["undo"]);
  });

  it("stops capturing when the user revokes consent", async () => {
    const { mod } = await fresh();
    const rec = recordingAdapter();
    const telemetry = new mod.Telemetry(
      rec.adapter,
      { usageAnalytics: true, debugReporting: true },
      "test-session",
    );

    telemetry.setUsageAnalytics(false);
    telemetry.setDebugReporting(false);

    telemetry.addBreadcrumb({ category: "editor", message: "Undo" });
    telemetry.captureError(new Error("boom"));
    expect(rec.events).toEqual([]);
    expect(rec.disposed).toBe(1);
  });

  it("support reports require current-owner debug consent", async () => {
    const { mod } = await fresh();
    const usageOnly = recordingAdapter();
    const usageReport = new mod.Telemetry(
      usageOnly.adapter,
      { usageAnalytics: true, debugReporting: false },
      "session",
    );
    expect(usageReport.reportIssue("render")).toBeUndefined();
    expect(usageOnly.events).toEqual([]);
    expect(usageReport.getStatus().reportCount).toBe(0);

    const debug = recordingAdapter();
    const debugReport = new mod.Telemetry(
      debug.adapter,
      { usageAnalytics: false, debugReporting: true },
      "session",
    );
    expect(debugReport.reportIssue("my private reason")).toBe("event-1");
    expect(debug.events[0]).toMatchObject({
      eventClass: "support",
      name: "support_report",
      properties: { reason: "other" },
    });
    expect(debugReport.getStatus().reportCount).toBe(1);

    const stale = recordingAdapter();
    const staleReport = new mod.Telemetry(
      stale.adapter,
      { usageAnalytics: false, debugReporting: true },
      "session",
      () => false,
    );
    expect(staleReport.reportIssue("render")).toBeUndefined();
    expect(stale.events).toEqual([]);
  });

  it("a previous generation cannot opt the next owner in", async () => {
    const { identity, mod } = await fresh();
    const keyA = projection(identity, OWNER_A);
    mod.setConsent({ ownerKey: keyA, usageAnalytics: true, debugReporting: true });
    expect(mod.getTelemetry()?.usageAnalytics).toBe(true);

    identity.installClientIdentity(OWNER_B, "workspace");
    mod.setConsent({ ownerKey: keyA, usageAnalytics: true, debugReporting: true });
    expect(mod.getTelemetry()?.usageAnalytics).toBe(false);
    expect(mod.getTelemetry()?.debugReporting).toBe(false);
  });

  it("anonymous and demo browsers stay closed", async () => {
    vi.resetModules();
    const identity = await import("@/lib/clientIdentity");
    const mod = await import("@/lib/telemetry/index");
    identity.installClientIdentity(null, "workspace");
    mod.initTelemetry({ dsn: "https://public@example.com/1" });
    mod.setConsent({
      ownerKey: projection(identity, OWNER_A),
      usageAnalytics: true,
      debugReporting: true,
    });
    expect(mod.getTelemetry()?.usageAnalytics).toBe(false);
    expect(mod.getTelemetry()?.getStatus().adapter).toBe("noop");
  });

  it("reconsent never drains retired events", async () => {
    const { mod } = await fresh();
    const first = recordingAdapter();
    const epoch = new mod.Telemetry(
      first.adapter,
      { usageAnalytics: true, debugReporting: true },
      "session",
    );
    epoch.addBreadcrumb({ category: "editor", message: "Undo" });
    expect(first.events).toHaveLength(1);

    epoch.dispose();
    epoch.addBreadcrumb({ category: "editor", message: "Redo" });
    expect(first.events).toHaveLength(1);

    const second = recordingAdapter();
    const reconsent = new mod.Telemetry(
      second.adapter,
      { usageAnalytics: true, debugReporting: true },
      "fresh-session",
    );
    reconsent.addBreadcrumb({ category: "editor", message: "Redo" });
    expect(first.events).toHaveLength(1);
    expect(second.events.map((event) => event.name)).toEqual(["redo"]);
  });

  it("both tiers off emit zero requests even with a valid DSN", async () => {
    vi.resetModules();
    const identity = await import("@/lib/clientIdentity");
    const mod = await import("@/lib/telemetry/index");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    identity.installClientIdentity(OWNER_A, "workspace");
    mod.initTelemetry({ dsn: "https://public@example.com/1" });
    mod.setConsent({
      ownerKey: projection(identity, OWNER_A),
      usageAnalytics: false,
      debugReporting: false,
    });

    const telemetry = mod.getTelemetry();
    telemetry?.addBreadcrumb({ category: "editor", message: "Undo" });
    telemetry?.captureError(new Error("boom"));
    expect(telemetry?.reportIssue("render")).toBeUndefined();
    await telemetry?.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(telemetry?.getStatus().adapter).toBe("noop");
  });

  it("usage-only and debug-only tiers stay independent", async () => {
    const { mod } = await fresh();
    const usage = recordingAdapter();
    const usageOnly = new mod.Telemetry(
      usage.adapter,
      { usageAnalytics: true, debugReporting: false },
      "session",
    );
    usageOnly.addBreadcrumb({ category: "editor", message: "Undo" });
    usageOnly.captureError(new Error("boom"));
    expect(usage.events.map((event) => event.name)).toEqual(["undo"]);

    const debug = recordingAdapter();
    const debugOnly = new mod.Telemetry(
      debug.adapter,
      { usageAnalytics: false, debugReporting: true },
      "session",
    );
    debugOnly.addBreadcrumb({ category: "editor", message: "Undo" });
    debugOnly.captureError(new Error("boom"));
    expect(debug.events.map((event) => event.name)).toEqual(["unhandled_failure"]);
  });

  it("rejects malformed, non-HTTPS and password-bearing browser DSNs", () => {
    expect(normalizeBrowserDsn(undefined)).toBeUndefined();
    expect(normalizeBrowserDsn("")).toBeUndefined();
    expect(normalizeBrowserDsn("http://public@example.com/1")).toBeUndefined();
    expect(normalizeBrowserDsn("https://public:secret@example.com/1")).toBeUndefined();
    expect(normalizeBrowserDsn("not a dsn")).toBeUndefined();
    expect(normalizeBrowserDsn("https://public@example.com/not-a-project")).toBeUndefined();
    expect(normalizeBrowserDsn("https://public@example.com/1")).toBe(
      "https://public@example.com/1",
    );
  });

  it("dropping the DSN keeps browsers closed even with consent flags on", async () => {
    const { identity, mod } = await fresh();
    mod.initTelemetry({ dsn: undefined });
    mod.setConsent({
      ownerKey: projection(identity, OWNER_A),
      usageAnalytics: true,
      debugReporting: true,
    });
    expect(mod.getTelemetry()?.getStatus().adapter).toBe("noop");
    expect(mod.getTelemetry()?.addBreadcrumb({ category: "editor", message: "Undo" })).toBe(
      undefined,
    );
  });

  it("drops unknown usage breadcrumbs instead of forwarding arbitrary text", async () => {
    const { mod } = await fresh();
    const rec = recordingAdapter();
    const telemetry = new mod.Telemetry(
      rec.adapter,
      { usageAnalytics: true, debugReporting: true },
      "session",
    );
    const canary = "sk_live_secret_user@example.com https://private.example/x";
    telemetry.addBreadcrumb({ category: "editor", message: canary });
    telemetry.addBreadcrumb({
      category: "interaction",
      message: "Diagram type changed",
      data: { from: canary, to: "flowchart" },
    } as TelemetryBreadcrumb);
    expect(rec.events).toHaveLength(1);
    expect(JSON.stringify(rec.events)).not.toContain(canary);
  });
});

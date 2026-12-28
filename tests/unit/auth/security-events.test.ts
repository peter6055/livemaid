import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyObservation,
  ackSecurityAlert,
  buildSecurityObservation,
  claimNextSecurityAlert,
  emptySecurityState,
  getSecurityEventReadiness,
  markSecurityPipelineFailure,
  markPipelineAvailable,
  markSecuritySinkConfigured,
  markSecuritySinkFailure,
  markSecuritySinkHealthy,
  probeSecurityPipeline,
  reconcileCollectorReceipts,
  recordSecurityEvent,
  readSecurityEventState,
  resetSecurityPipelineStatusForTests,
  SECURITY_REASONS,
  type CollectorReceipt,
  type SecurityEventState,
  type SecurityObservationPayload,
} from "@/lib/security/securityEvents";
import {
  SecurityObservationCapacityError,
  securityStoreDirectory,
  submitObservationToCollector,
} from "@/lib/security/securityObservationTransport";
import {
  beginSecurityEventContext,
  finalizeAuthResponse,
} from "@/lib/security/securityEventContext";
import { runSecurityAlertTick } from "@/lib/security/securityAlertDispatcher";

const NOW = 1_700_000_000_000;
const DEPLOYMENT = "0123456789abcdef";

function observation(
  overrides: Partial<SecurityObservationPayload> = {},
): SecurityObservationPayload {
  return {
    schemaVersion: 1,
    eventId: "a".repeat(31) + "1",
    reason: "role_denied",
    status: 403,
    targetType: "membership",
    requestId: "b".repeat(32),
    deploymentId: DEPLOYMENT,
    actorKind: "authenticated",
    actorId: "1".repeat(24),
    workspaceId: "2".repeat(24),
    observedAt: new Date(NOW).toISOString(),
    outcome: "denied",
    ...overrides,
  };
}

function withEvent(id: number): SecurityObservationPayload {
  return observation({ eventId: id.toString(16).padStart(32, "0") });
}

function applyMany(state: SecurityEventState, count: number, start = 0): SecurityEventState {
  let next = state;
  for (let index = 0; index < count; index += 1) {
    next = applyObservation(next, withEvent(start + index), NOW + index);
  }
  return next;
}

describe("security event aggregation", () => {
  it("counts only terminal attempts and triggers one episode at the fifth denial in 60s", () => {
    let state = emptySecurityState(DEPLOYMENT, NOW);
    for (let index = 0; index < 4; index += 1) {
      state = applyObservation(state, withEvent(index), NOW + index);
    }
    expect(state.alerts).toHaveLength(0);
    state = applyObservation(state, withEvent(4), NOW + 4);
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0]).toMatchObject({
      type: "security.denial_threshold",
      subject: `actor:${"1".repeat(24)}`,
      total: 5,
      state: "pending",
    });
    for (let index = 5; index < 10; index += 1) {
      state = applyObservation(state, withEvent(index), NOW + index);
    }
    // One episode for ten denials within the window, but every terminal count is retained.
    expect(state.alerts).toHaveLength(1);
    expect(state.counters.role_denied).toBe(10);
    expect(state.slots[0].lifetime).toBe(10);
  });

  it("starts a new episode only after the 60s suppression window", () => {
    let state = applyMany(emptySecurityState(DEPLOYMENT, NOW), 5);
    expect(state.alerts).toHaveLength(1);
    state = applyObservation(state, withEvent(9), NOW + 60_001);
    expect(state.alerts).toHaveLength(1); // one new denial is below the 5-in-60s threshold
    for (let index = 10; index < 14; index += 1) {
      state = applyObservation(state, withEvent(index), NOW + 60_001 + index);
    }
    expect(state.alerts).toHaveLength(2);
    expect(state.alerts[1].alertId).not.toBe(state.alerts[0].alertId);
  });

  it("folds hostile dimensions into labelled overflow without losing counts", () => {
    let state = emptySecurityState(DEPLOYMENT, NOW);
    for (let index = 0; index < 257; index += 1) {
      state = applyObservation(
        state,
        observation({
          eventId: index.toString(16).padStart(32, "0"),
          actorId: index.toString(16).padStart(24, "0"),
        }),
        NOW + index,
        { skipPending: true },
      );
    }
    expect(state.slots).toHaveLength(256);
    expect(state.slots.some((slot) => slot.subject === "overflow")).toBe(false);
    expect(state.overflow.total).toBe(1);
    for (let index = 1; index < 5; index += 1) {
      state = applyObservation(
        state,
        observation({
          eventId: (300 + index).toString(16).padStart(32, "0"),
          actorId: (1000 + index).toString(16).padStart(24, "0"),
        }),
        NOW + 300 + index,
        { skipPending: true },
      );
    }
    expect(state.overflow.total).toBe(5);
    expect(state.alerts.at(-1)?.subject).toBe("overflow");
    expect(state.alerts.at(-1)?.total).toBe(5);
  });

  it("treats the same eventId as idempotent and never double counts", () => {
    let state = applyObservation(emptySecurityState(DEPLOYMENT, NOW), withEvent(1), NOW);
    state = applyObservation(state, withEvent(1), NOW + 1);
    expect(state.counters.role_denied).toBe(1);
    expect(state.pending).toHaveLength(1);
  });

  it("fails closed at 256 pending observations instead of evicting", () => {
    let state = emptySecurityState(DEPLOYMENT, NOW);
    for (let index = 0; index < 256; index += 1) {
      state = applyObservation(state, withEvent(index), NOW + index);
    }
    expect(state.pending).toHaveLength(256);
    expect(() => applyObservation(state, withEvent(999), NOW + 500)).toThrow(
      SecurityObservationCapacityError,
    );
  });

  it("never promotes an unknown actor, workspace, ip or payload field", () => {
    expect(
      buildSecurityObservation({
        reason: "unauthenticated",
        status: 401,
        targetType: "session",
        actorId: "user-1",
        workspaceId: "not-a-workspace",
        ipHash: "not-an-ip-hash",
        // @ts-expect-error submitted extras must be ignored, never persisted
        email: "victim@example.test",
        code: "secret-code",
        path: "/api/diagrams/private",
      }),
    ).toMatchObject({ actorKind: "anonymous" });
    const built = buildSecurityObservation({
      reason: "unauthenticated",
      status: 401,
      targetType: "session",
      actorId: "user-1",
      workspaceId: "not-a-workspace",
      ipHash: "not-an-ip-hash",
      // @ts-expect-error submitted extras must be ignored, never persisted
      email: "victim@example.test",
      code: "secret-code",
      path: "/api/diagrams/private",
    });
    expect(Object.keys(built).sort()).toEqual(
      [
        "actorKind",
        "deploymentId",
        "eventId",
        "observedAt",
        "outcome",
        "reason",
        "requestId",
        "schemaVersion",
        "status",
        "targetType",
      ].sort(),
    );
    expect(JSON.stringify(built)).not.toMatch(/victim|secret-code|private|user-1/);
  });

  it("preserves the native status and counters while a later increment survives the alert snapshot", () => {
    let state = emptySecurityState(DEPLOYMENT, NOW);
    for (let index = 0; index < 5; index += 1) {
      state = applyObservation(
        state,
        observation({ eventId: (index + 1).toString(16).padStart(32, "0") }),
        NOW + index,
      );
    }
    const snapshot = state.alerts[0];
    expect(snapshot.total).toBe(5);
    for (let index = 0; index < 5; index += 1) {
      state = applyObservation(
        state,
        observation({ eventId: (index + 10).toString(16).padStart(32, "0") }),
        NOW + 10 + index,
      );
    }
    expect(state.slots[0].lifetime).toBe(10);
    expect(state.alerts[0].total).toBe(5);
  });
});

describe("security event durable local feed", () => {
  let root: string;
  let securityRoot: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-sec-content-"));
  });

  beforeEach(() => {
    securityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-sec-state-"));
    process.env.LIVEMAID_DATA_DIR = root;
    process.env.LIVEMAID_SECURITY_DIR = securityRoot;
    process.env.WORKSPACES_ENABLED = "false";
    process.env.DEMO_MODE = "false";
    resetSecurityPipelineStatusForTests();
  });

  afterEach(() => {
    fs.rmSync(securityRoot, { recursive: true, force: true });
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.LIVEMAID_DATA_DIR;
    delete process.env.LIVEMAID_SECURITY_DIR;
  });

  it("keeps the durable feed outside the content data dir", async () => {
    const store = securityStoreDirectory();
    expect(store).toBe(securityRoot);
    const outside = (candidate: string) => {
      const relative = path.relative(path.resolve(root), path.resolve(candidate));
      return relative.startsWith("..") || path.isAbsolute(relative);
    };
    expect(outside(store), "configured feed must not live in the content data dir").toBe(true);

    const saved = process.env.LIVEMAID_SECURITY_DIR;
    delete process.env.LIVEMAID_SECURITY_DIR;
    expect(
      outside(securityStoreDirectory()),
      "default feed must not live in the content data dir",
    ).toBe(true);
    process.env.LIVEMAID_SECURITY_DIR = root;
    expect(
      outside(securityStoreDirectory()),
      "a feed configured at the content data dir must fall back outside it",
    ).toBe(true);
    process.env.LIVEMAID_SECURITY_DIR = saved;

    await recordSecurityEvent({
      eventId: "a".repeat(32),
      requestId: "b".repeat(32),
      reason: "unauthenticated",
      status: 401,
      targetType: "session",
    });
    expect(fs.existsSync(path.join(store, "observations.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".livemaid")), "content data dir was touched").toBe(false);
  });

  it("acknowledges an observation only after the fsynced local feed is durable", async () => {
    await recordSecurityEvent({
      eventId: "c".repeat(32),
      requestId: "d".repeat(32),
      reason: "workspace_denied",
      status: 403,
      actorId: "3".repeat(24),
      workspaceId: "4".repeat(24),
      targetType: "workspace",
    });
    const feed = path.join(securityRoot, "observations.jsonl");
    expect(fs.existsSync(feed)).toBe(true);
    expect(fs.readFileSync(feed, "utf8")).toContain('"workspace_denied"');
    const state = JSON.parse(
      fs.readFileSync(path.join(securityRoot, "aggregate.json"), "utf8"),
    ) as SecurityEventState;
    expect(state.counters.workspace_denied).toBe(1);
    expect(state.pending).toHaveLength(0);
  });

  it("records one observation with a single aggregate write when no collector is bound", async () => {
    delete process.env.ALERT_SECURITY_COLLECTOR_URL;
    delete process.env.ALERT_SECURITY_COLLECTOR_SECRET;
    delete process.env.ALERT_SECURITY_COLLECTOR_STORE;
    await recordSecurityEvent({
      eventId: "a".repeat(31) + "2",
      requestId: "b".repeat(31) + "2",
      reason: "unauthenticated",
      status: 401,
      targetType: "session",
    });
    const state = JSON.parse(
      fs.readFileSync(path.join(securityRoot, "aggregate.json"), "utf8"),
    ) as SecurityEventState;
    // Each aggregate commit bumps revision by one, so a single write means revision 1
    // (the former pending-then-trim pair left revision 2).
    expect(state.revision).toBe(1);
    expect(state.counters.unauthenticated).toBe(1);
    expect(state.global.total).toBe(1);
    expect(state.pending).toHaveLength(0);
  });

  it("claims with an owner token and acknowledges only that sender", async () => {
    for (let index = 0; index < 5; index += 1) {
      await recordSecurityEvent({
        reason: "role_denied",
        status: 403,
        actorId: "5".repeat(24),
        targetType: "membership",
      });
    }
    const claimed = await claimNextSecurityAlert();
    expect(claimed?.ownerToken).toBeTruthy();
    expect(await ackSecurityAlert(claimed!.alertId, "0".repeat(32))).toBe(false);
    expect(await ackSecurityAlert(claimed!.alertId, claimed!.ownerToken!)).toBe(true);
    expect(await ackSecurityAlert(claimed!.alertId, claimed!.ownerToken!)).toBe(false);
  });

  it("reconciles collector receipts by eventId and watermark without counting twice", async () => {
    const first = "e".repeat(32);
    const second = "f".repeat(32);
    await recordSecurityEvent({
      eventId: first,
      reason: "resource_unavailable",
      status: 404,
      actorId: "6".repeat(24),
      targetType: "diagram",
    });
    await recordSecurityEvent({
      eventId: second,
      reason: "resource_unavailable",
      status: 404,
      actorId: "6".repeat(24),
      targetType: "diagram",
    });
    const statePath = path.join(securityRoot, "aggregate.json");
    const before = JSON.parse(fs.readFileSync(statePath, "utf8")) as SecurityEventState;
    expect(before.pending).toHaveLength(0); // no collector bound: primary durability acknowledged

    const external = observation({
      eventId: "9".repeat(32),
      reason: "unauthenticated",
      status: 401,
      targetType: "session",
    });
    const receipt = (
      sequence: number,
      eventId: string,
      payload?: SecurityObservationPayload,
    ): CollectorReceipt =>
      ({
        storeId: "store",
        eventId,
        eventDigest: "0".repeat(64),
        sequence,
        recordedAt: NOW,
        signature: "0".repeat(64),
        payload,
      }) as CollectorReceipt;

    await reconcileCollectorReceipts([receipt(1, first)]);
    let after = JSON.parse(fs.readFileSync(statePath, "utf8")) as SecurityEventState;
    expect(after.watermark).toBe(1);
    expect(after.counters.resource_unavailable).toBe(2);

    // Re-delivery of an already-watermarked receipt is ignored.
    await reconcileCollectorReceipts([receipt(1, first)]);
    after = JSON.parse(fs.readFileSync(statePath, "utf8")) as SecurityEventState;
    expect(after.counters.resource_unavailable).toBe(2);

    // An external observation that the primary never counted is counted exactly once.
    await reconcileCollectorReceipts([receipt(2, external.eventId, external)]);
    after = JSON.parse(fs.readFileSync(statePath, "utf8")) as SecurityEventState;
    expect(after.watermark).toBe(2);
    expect(after.counters.unauthenticated).toBe(1);

    await reconcileCollectorReceipts([receipt(2, external.eventId, external)]);
    after = JSON.parse(fs.readFileSync(statePath, "utf8")) as SecurityEventState;
    expect(after.counters.unauthenticated).toBe(1);
  });

  it("classifies a rejected sign-in 302 as login_denied and a protocol rejection as invalid_callback", async () => {
    const callback = new Request("http://localhost/api/auth/callback/oidc");
    const deniedContext = beginSecurityEventContext(callback, "oidc");
    const denied = new Response(null, {
      status: 302,
      headers: {
        location: "http://localhost/login?error=AccessDenied",
        "x-livemaid-login-denied": "1",
      },
    });
    const visible = await finalizeAuthResponse(callback, denied, deniedContext);
    expect(visible.status).toBe(302);
    expect(visible.headers.get("x-livemaid-login-denied")).toBeNull();

    const protocolContext = beginSecurityEventContext(callback, "oidc");
    const protocol = new Response(null, {
      status: 302,
      headers: { location: "http://localhost/login?error=OAuthCallback" },
    });
    await finalizeAuthResponse(callback, protocol, protocolContext);

    const state = await readSecurityEventState();
    expect(state?.counters.login_denied).toBe(1);
    expect(state?.counters.invalid_callback).toBe(1);
  });

  it("delivers an alert to the supervised local durable feed when no Sentry sink is configured", async () => {
    for (let index = 0; index < 5; index += 1) {
      await recordSecurityEvent({
        reason: "role_denied",
        status: 403,
        actorId: "7".repeat(24),
        targetType: "membership",
      });
    }
    await runSecurityAlertTick();
    const feed = path.join(securityRoot, "alerts.jsonl");
    expect(fs.existsSync(feed)).toBe(true);
    expect(fs.readFileSync(feed, "utf8")).toContain("security.denial_threshold");
    const state = await readSecurityEventState();
    expect(state?.alerts.every((alert) => alert.state === "delivered")).toBe(true);
  });

  it("reports readiness false during a sink outage until an acknowledged recovery", async () => {
    markSecuritySinkConfigured();
    markSecuritySinkFailure();
    // The probe persists through Mongo/files; a loaded full suite can easily take over a second.
    const options = { signal: new AbortController().signal, deadline: Date.now() + 30_000 };
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: false });
    // A healthy flag alone does not reopen: the durable sink fault is cleared by an acknowledged
    // recovery (alert ack / explicit available transition), not by elapsed time.
    markSecuritySinkHealthy();
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: false });
    await markPipelineAvailable(Date.now(), true);
    await probeSecurityPipeline();
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: true });
  });

  it("reports readiness false after a known pipeline failure and recovers on a durable probe", async () => {
    await markSecurityPipelineFailure();
    // The probe persists through Mongo/files; a loaded full suite can easily take over a second.
    const options = { signal: new AbortController().signal, deadline: Date.now() + 30_000 };
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: false });
    resetSecurityPipelineStatusForTests();
    // Even after a process reset, the persisted fault keeps readiness false until recovery.
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: false });
    await probeSecurityPipeline();
    expect(await getSecurityEventReadiness(options)).toEqual({ ready: true });
  });
});

describe("security reason allowlist", () => {
  it("includes every contract reason and no free-text denial", () => {
    expect(SECURITY_REASONS).toEqual([
      "ingress_denied",
      "unauthenticated",
      "session_invalid",
      "user_inactive",
      "membership_inactive",
      "workspace_denied",
      "role_denied",
      "resource_unavailable",
      "invalid_callback",
      "login_denied",
      "origin_denied",
      "owner_changed",
      "rate_limited",
      "security_unavailable",
    ]);
  });
});

describe("collector receipt verification", () => {
  it("does not treat an unsigned or mismatched receipt as acknowledgement", async () => {
    process.env.ALERT_SECURITY_COLLECTOR_URL = "http://127.0.0.1:1";
    process.env.ALERT_SECURITY_COLLECTOR_SECRET = "test-secret";
    process.env.ALERT_SECURITY_COLLECTOR_STORE = "store";
    expect(await submitObservationToCollector(observation(), 50)).toBeNull();
    delete process.env.ALERT_SECURITY_COLLECTOR_URL;
    delete process.env.ALERT_SECURITY_COLLECTOR_SECRET;
    delete process.env.ALERT_SECURITY_COLLECTOR_STORE;
  });
});

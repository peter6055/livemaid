import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const httpsMock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ default: { request: httpsMock.request } }));

import {
  buildSecurityAlertEnvelope,
  createSecurityAlertTransport,
  deliverSecurityAlert,
  isSecurityEnvelope,
  resetSecurityAlertSinkForTests,
  setSecurityAlertSink,
} from "@/lib/security/securityAlertTransport";
import type { SecurityAlert } from "@/lib/security/securityEvents";

function alert(overrides: Partial<SecurityAlert> = {}): SecurityAlert {
  return {
    alertId: "a".repeat(32),
    type: "security.denial_threshold",
    subject: `actor:${"1".repeat(24)}`,
    reason: "role_denied",
    counts: { role_denied: 5 },
    total: 5,
    firstAt: 1_700_000_000_000,
    lastAt: 1_700_000_000_400,
    state: "pending",
    attempts: 1,
    nextAttemptAt: 1_700_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  resetSecurityAlertSinkForTests();
  vi.useRealTimers();
});

describe("security alert transport", () => {
  it("builds exactly one typed, sanitized 4096-byte-bounded event item", () => {
    const [headers, items] = buildSecurityAlertEnvelope(alert());
    expect(items).toHaveLength(1);
    expect(items[0][0]).toMatchObject({ type: "event", content_type: "application/json" });
    expect(items[0][1]).toMatchObject({
      message: "security.denial_threshold",
      tags: {
        "security.event_type": "security.denial_threshold",
        "security.reason": "role_denied",
        "security.subject_kind": "actor",
      },
      extra: { total: 5, counts: { role_denied: 5 } },
    });
    const serialized = JSON.stringify([headers, items]);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(4096);
    // The actor id, workspace, request path and payload never leave the server.
    expect(serialized).not.toContain("1".repeat(24));
    expect(serialized).not.toMatch(/request|path|query|body|email|authorization/i);
  });

  it("refuses a non-security event type", () => {
    expect(() =>
      buildSecurityAlertEnvelope(alert({ type: "error" as unknown as SecurityAlert["type"] })),
    ).toThrow(/non-security/);
  });

  it("rejects an oversized payload instead of sending it", () => {
    expect(() =>
      buildSecurityAlertEnvelope(alert({ reason: "role_denied".repeat(600) })),
    ).toThrow();
  });

  it("acknowledges only an explicit 2xx without a Sentry rate-limit header", async () => {
    const outcomes: Array<Record<string, unknown>> = [
      { statusCode: 200 },
      { statusCode: 204 },
      { statusCode: 200, headers: { "x-sentry-rate-limits": "60:default:org:reason" } },
      { statusCode: 429 },
      { statusCode: 503 },
      { statusCode: 401 },
      { statusCode: 403 },
      { statusCode: 302 },
      {},
    ];
    const results: string[] = [];
    for (const outcome of outcomes) {
      setSecurityAlertSink({ sendEnvelope: async () => outcome as never });
      results.push((await deliverSecurityAlert(alert())).kind);
    }
    expect(results).toEqual([
      "acked",
      "acked",
      "retry",
      "retry",
      "retry",
      "permanent",
      "permanent",
      "permanent",
      "permanent",
    ]);
  });

  it("treats a missing status or a timeout as not acknowledged", async () => {
    vi.useFakeTimers();
    let resolve: ((value: never) => void) | undefined;
    setSecurityAlertSink({
      sendEnvelope: () =>
        new Promise((done) => {
          resolve = done as (value: never) => void;
        }),
    });
    const pending = deliverSecurityAlert(alert());
    await vi.advanceTimersByTimeAsync(3001);
    expect((await pending).kind).toBe("permanent");
    resolve?.({} as never);

    setSecurityAlertSink({ sendEnvelope: async () => ({}) as never });
    expect((await deliverSecurityAlert(alert())).kind).toBe("permanent");
  });

  it("does not acknowledge without a configured sink", async () => {
    expect((await deliverSecurityAlert(alert())).kind).toBe("permanent");
  });
});

describe("dedicated security transport", () => {
  afterEach(() => {
    httpsMock.request.mockReset();
  });

  function fakeRequest() {
    const request = new EventEmitter() as EventEmitter & {
      setTimeout: (ms: number, cb: () => void) => void;
      end: () => void;
      destroy: (error: Error) => void;
      timeout?: { ms: number; cb: () => void };
    };
    request.setTimeout = (ms, cb) => {
      request.timeout = { ms, cb };
    };
    request.end = () => {};
    request.destroy = (error) => request.emit("error", error);
    return request;
  }

  it("accepts exactly one typed security item and rejects extra/unsafe fields", () => {
    const [headers, items] = buildSecurityAlertEnvelope(alert());
    expect(isSecurityEnvelope([headers, items])).toBe(true);
    expect(isSecurityEnvelope([headers, [...items, ...items]])).toBe(false);
    const unsafe = JSON.parse(JSON.stringify([headers, items])) as [
      Record<string, unknown>,
      Array<[Record<string, unknown>, Record<string, unknown>]>,
    ];
    unsafe[1][0][1].request = { url: "https://example.test/private" };
    expect(isSecurityEnvelope(unsafe)).toBe(false);
    const wrongType = JSON.parse(JSON.stringify([headers, items])) as [
      Record<string, unknown>,
      Array<[Record<string, unknown>, Record<string, unknown>]>,
    ];
    wrongType[1][0][1].message = "error";
    expect(isSecurityEnvelope(wrongType)).toBe(false);
  });

  it("rejects a non-security envelope before opening a socket", async () => {
    const transport = createSecurityAlertTransport("https://key@127.0.0.1/42")();
    await expect(
      transport.send([{}, [[{ type: "event" }, { message: "error", event_id: "a".repeat(32) }]]]),
    ).rejects.toThrow(/non-security/);
    expect(httpsMock.request).not.toHaveBeenCalled();
  });

  it("rejects a DSN without an exact numeric project", async () => {
    const transport = createSecurityAlertTransport("https://key@127.0.0.1/not-a-project")();
    const [headers, items] = buildSecurityAlertEnvelope(alert());
    await expect(transport.send([headers, items])).rejects.toThrow(/invalid security alert DSN/);
    expect(httpsMock.request).not.toHaveBeenCalled();
  });

  it("posts to the exact project with Sentry auth and aborts on the 3s timeout", async () => {
    const request = fakeRequest();
    httpsMock.request.mockReturnValue(request);
    const transport = createSecurityAlertTransport("https://k3y@127.0.0.1:3443/42")();
    const [headers, items] = buildSecurityAlertEnvelope(alert());
    const pending = transport.send([headers, items]);
    expect(request.timeout?.ms).toBe(3000);
    const options = httpsMock.request.mock.calls[0][0] as {
      path: string;
      headers: Record<string, string>;
      rejectUnauthorized?: boolean;
    };
    expect(options.path).toContain("/api/42/envelope/");
    expect(options.headers["x-sentry-auth"]).toContain("sentry_key=k3y");
    request.timeout?.cb();
    await expect(pending).rejects.toThrow(/timed out/);
  });
});

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ClientLifetime } from "@/lib/clientIdentity";
import { createSentryAdapter } from "@/lib/telemetry/sentryAdapter";

const DSN = "https://public@example.com/1";

function lifetime(userId = "owner-a"): ClientLifetime {
  return {
    owner: { deploymentId: "dep", userId, workspaceId: null },
    ownerKey: `["dep","${userId}",null]`,
    generation: 1,
    signal: new AbortController().signal,
  };
}

function adapterFor(
  debugReporting: boolean,
  isCurrent: () => boolean = () => true,
  usageAnalytics = true,
) {
  return createSentryAdapter({
    dsn: DSN,
    environment: "test",
    release: "1.0.0",
    lifetime: lifetime(),
    usageAnalytics,
    debugReporting,
    isCurrent,
  });
}

function dispatchError() {
  const event = new Event("error") as Event & { error?: unknown };
  event.error = new Error("boom");
  window.dispatchEvent(event);
}

function dispatchRejection() {
  const event = new Event("unhandledrejection") as Event & { reason?: unknown };
  event.reason = new Error("rejected");
  window.dispatchEvent(event);
}

function okResponse(): Response {
  return new Response(null, { status: 200 });
}

describe("sentry adapter consent", () => {
  // jsdom reports dispatched `error` events as uncaught unless a listener prevents the default;
  // this listener is test scaffolding only and does not capture telemetry.
  const suppressUncaught = (event: Event) => event.preventDefault();

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => okResponse()),
    );
    window.addEventListener("error", suppressUncaught);
  });

  afterEach(() => {
    window.removeEventListener("error", suppressUncaught);
  });

  it("does not transmit uncaught errors or rejections while debug consent is off", async () => {
    const adapter = adapterFor(false);
    dispatchError();
    dispatchRejection();
    await adapter.flush();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("starts transmitting once debug consent is granted and stops again on revoke", async () => {
    const adapter = adapterFor(true);
    dispatchError();
    await adapter.flush();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toContain("example.com");
    expect(init?.keepalive).toBe(false);
    expect(init?.credentials).toBe("omit");
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(init?.redirect).toBe("error");
    expect(JSON.stringify(init?.body)).not.toContain("owner-a");
    expect(JSON.stringify(init?.headers ?? {})).not.toContain("x-livemaid-owner");

    adapter.dispose();
    dispatchError();
    await adapter.flush();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("does not construct or emit from a client whose owner consent is not current", async () => {
    const adapter = adapterFor(true, () => false);
    dispatchError();
    await adapter.flush();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("retires the transport before SDK close can flush a queued send", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init.signal) signals.push(init.signal);
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    const adapter = adapterFor(true);
    adapter.send({ eventClass: "usage", name: "diagram_loaded", properties: {} });
    adapter.dispose();
    await adapter.flush();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const afterDispose = vi.mocked(fetch).mock.calls.length;
    expect(afterDispose).toBeLessThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(afterDispose);
  });

  it("does not duplicate application listeners across generations", async () => {
    const first = adapterFor(true);
    first.dispose();
    const second = adapterFor(true);

    dispatchError();
    await second.flush();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    second.dispose();
  });

  it("never emits usage events to a debug-only client", async () => {
    const adapter = adapterFor(true, () => true, false);
    const result = adapter.send({
      eventClass: "usage",
      name: "diagram_loaded",
      properties: {},
    });
    expect(result).toBeUndefined();
    await adapter.flush();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

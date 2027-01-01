import { describe, it, expect, vi, beforeEach } from "vitest";
import { createConsentTransport } from "@/lib/telemetry/consentTransport";
import type { TelemetryEnvelope } from "@/lib/telemetry/types";

const URL = "https://example.com/api/1/envelope/?sentry_key=public&sentry_version=7";

function headers() {
  return { event_id: "a".repeat(32), sent_at: "2026-01-01T00:00:00.000Z" };
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: "a".repeat(32),
    timestamp: 1,
    platform: "javascript",
    level: "info",
    message: "diagram_loaded",
    tags: { telemetry_class: "usage", event_name: "diagram_loaded" },
    extra: {},
    ...overrides,
  };
}

function envelope(type: string, payload: Record<string, unknown> = event()): TelemetryEnvelope {
  return [headers(), [[{ type }, payload]]] as unknown as TelemetryEnvelope;
}

function mixedEnvelope(): TelemetryEnvelope {
  return [
    headers(),
    [
      [{ type: "event" }, event()],
      [{ type: "session" }, { sid: "private" }],
    ],
  ] as unknown as TelemetryEnvelope;
}

function makeTransport(
  flags: { usageAnalytics: boolean; debugReporting: boolean } = {
    usageAnalytics: true,
    debugReporting: false,
  },
  isCurrent: () => boolean = () => true,
) {
  return createConsentTransport(
    {
      url: URL,
      recordDroppedEvent: vi.fn(),
      usageAnalytics: flags.usageAnalytics,
      debugReporting: flags.debugReporting,
    },
    isCurrent,
  );
}

function okResponse(): Response {
  return new Response(null, { status: 200 });
}

describe("consent transport", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => okResponse()),
    );
  });

  it("filters every envelope class at send and rechecks before fetch", async () => {
    let current = true;
    const { transport } = makeTransport(undefined, () => current);

    const forbidden = [
      "session",
      "sessions",
      "replay_event",
      "replay_recording",
      "log",
      "trace_metric",
      "transaction",
      "span",
      "profile",
      "profile_chunk",
      "attachment",
      "client_report",
      "feedback",
      "user_report",
      "check_in",
      "raw_security",
      "unknown",
    ];
    for (const type of forbidden) {
      await transport.send(envelope(type));
    }
    await transport.send(mixedEnvelope());
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    current = false;
    await transport.send(envelope("event"));
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    current = true;
    await transport.send(envelope("event"));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe(URL);
    expect(init?.keepalive).toBe(false);
    expect(init?.credentials).toBe("omit");
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(init?.redirect).toBe("error");
  });

  it("abort cancels every in-flight request without keepalive or retries", async () => {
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
    const { transport, dispose } = makeTransport();
    const pending = transport.send(envelope("event"));
    dispose();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    await expect(transport.flush()).resolves.toBe(true);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("retired flush never delegates and late sends drop", async () => {
    const { transport, dispose } = makeTransport();
    dispose();
    await expect(transport.flush()).resolves.toBe(true);
    await transport.send(envelope("event"));
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("mixed or malformed envelopes cannot bypass the schema", async () => {
    const { transport } = makeTransport();
    await transport.send([headers(), [[{ type: "event" }, null]]] as unknown as TelemetryEnvelope);
    await transport.send({} as unknown as TelemetryEnvelope);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();

    const canary =
      "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U user@example.com https://private.example/diagram";
    await transport.send(
      envelope(
        "event",
        event({
          message: "code_edits_milestone",
          tags: { telemetry_class: "usage", event_name: "code_edits_milestone" },
          extra: {
            documentId: "private-document-id",
            code: canary,
            nested: { secret: canary },
            arr: [canary],
            totalEdits: 60,
            diagramType: "flowchart",
          },
          user: { id: "owner-a" },
          request: { headers: { cookie: canary } },
          breadcrumbs: [{ message: canary }],
        }),
      ),
    );
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    const body = String(vi.mocked(fetch).mock.calls[0][1]?.body);
    expect(body).toContain("code_edits_milestone");
    expect(body).toContain("totalEdits");
    expect(body).not.toContain("private-document-id");
    expect(body).not.toContain("owner-a");
    expect(body).not.toContain("user@example.com");
    expect(body).not.toContain("private.example");
    expect(body).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(body).not.toContain("cookie");
  });

  it("drops debug events for a usage-only transport", async () => {
    const { transport } = makeTransport({ usageAnalytics: true, debugReporting: false });
    await transport.send(
      envelope(
        "event",
        event({
          message: "unhandled_failure",
          level: "error",
          tags: { telemetry_class: "debug", event_name: "unhandled_failure" },
        }),
      ),
    );
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("bounds the in-flight buffer at forty requests", async () => {
    const releases: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releases.push(() => resolve(okResponse()));
          }),
      ),
    );
    const { transport } = makeTransport();
    const sends = Array.from({ length: 50 }, () => transport.send(envelope("event")));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(40);
    releases.forEach((release) => release());
    await Promise.allSettled(sends);
    await transport.flush();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(40);
  });

  it("honours 429 rate limits without retrying", async () => {
    const dropped = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 429,
            headers: { "x-sentry-rate-limits": "60:error:organization" },
          }),
      ),
    );
    const { transport } = createConsentTransport(
      {
        url: URL,
        recordDroppedEvent: dropped,
        usageAnalytics: true,
        debugReporting: false,
      },
      () => true,
    );
    await transport.send(envelope("event"));
    await transport.send(envelope("event"));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(dropped).toHaveBeenCalledWith("ratelimit_backoff", expect.anything());
  });
});

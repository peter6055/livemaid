// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn(),
  replay: { start: vi.fn(), stop: vi.fn() },
}));

vi.mock("@sentry/nextjs", () => ({
  init: vi.fn(),
  replayIntegration: () => mocks.replay,
  consoleLoggingIntegration: () => ({}),
  captureException: mocks.captureException,
  captureMessage: vi.fn(() => "event-id"),
  addBreadcrumb: vi.fn(),
  setUser: vi.fn(),
  setTags: vi.fn(),
  flush: vi.fn(async () => true),
}));

import { createSentryAdapter } from "@/lib/telemetry/sentryAdapter";

describe("sentry adapter consent", () => {
  beforeEach(() => {
    mocks.captureException.mockReset();
    mocks.replay.start.mockReset();
    mocks.replay.stop.mockReset();
  });

  it("does not transmit uncaught errors or rejections while debug consent is off", () => {
    const adapter = createSentryAdapter({ dsn: "https://key@sentry.example/1" });
    adapter.setDebugReporting(false);

    window.onerror?.("boom", "editor.js", 1, 1, new Error("boom"));
    window.onunhandledrejection?.({ reason: new Error("rejected") } as PromiseRejectionEvent);

    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it("starts transmitting once debug consent is granted and stops again on revoke", () => {
    const adapter = createSentryAdapter({ dsn: "https://key@sentry.example/1" });

    adapter.setDebugReporting(true);
    window.onerror?.("boom", "editor.js", 1, 1, new Error("boom"));
    expect(mocks.captureException).toHaveBeenCalledTimes(1);

    adapter.setDebugReporting(false);
    window.onunhandledrejection?.({ reason: new Error("rejected") } as PromiseRejectionEvent);
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
  });
});

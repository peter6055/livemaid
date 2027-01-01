import { BrowserClient, defaultStackParser, Scope } from "@sentry/browser";
import type { BrowserOptions, Event } from "@sentry/nextjs";
import type { ClientLifetime } from "@/lib/clientIdentity";
import { createConsentTransport } from "./consentTransport";
import { debugEventFromError, sanitizeSentryEvent, withinEnvelopeSize } from "./sanitizer";
import type { TelemetryAdapter, TelemetryEvent } from "./types";

type BrowserClientOptions = ConstructorParameters<typeof BrowserClient>[0];
type TransportOptions = Parameters<NonNullable<BrowserOptions["transport"]>>[0];
type BeforeSendEvent = Parameters<NonNullable<BrowserOptions["beforeSend"]>>[0];

interface SentryAdapterOptions {
  dsn: string;
  environment?: string;
  release?: string;
  lifetime: ClientLifetime;
  usageAnalytics: boolean;
  debugReporting: boolean;
  isCurrent: () => boolean;
}

function randomEventId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toSentryEvent(event: TelemetryEvent): Event {
  const built: Record<string, unknown> = {
    event_id: randomEventId(),
    timestamp: Date.now() / 1000,
    platform: "javascript",
    level: event.level ?? "info",
    message: event.name,
    tags: { telemetry_class: event.eventClass, event_name: event.name },
    extra: event.properties,
  };
  if (event.exceptionType) {
    built.exception = {
      values: [
        {
          type: event.exceptionType,
          value: event.name,
          ...(event.frames?.length ? { stacktrace: { frames: event.frames } } : {}),
        },
      ],
    };
  }
  return built as Event;
}

/**
 * A per-owner, per-generation Sentry client. It is deliberately constructed without the global
 * SDK binding or any default/automatic integration: no sessions, replay, console, HTTP,
 * breadcrumbs, tracing, profiling, feedback or offline queue can exist behind consent.
 */
export function createSentryAdapter(options: SentryAdapterOptions): TelemetryAdapter {
  let disposed = false;
  let consentTransport: ReturnType<typeof createConsentTransport> | null = null;

  const live = () => !disposed && options.isCurrent();

  const client = new BrowserClient({
    dsn: options.dsn,
    environment: options.environment || "development",
    release: options.release,
    defaultIntegrations: false,
    integrations: [],
    // Sentry v11 defaults collect user info, headers, bodies and stack variables; this adapter
    // sends only explicitly sanitized support/usage/debug events, so turn every automatic source off.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      hostName: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    sendClientReports: false,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    tracesSampleRate: undefined,
    tracePropagationTargets: [],
    attachStacktrace: false,
    enabled: true,
    stackParser: defaultStackParser,
    transport: (transportOptions: TransportOptions) => {
      consentTransport = createConsentTransport(
        {
          ...transportOptions,
          usageAnalytics: options.usageAnalytics,
          debugReporting: options.debugReporting,
        },
        live,
      );
      return consentTransport.transport;
    },
    beforeSend(event: BeforeSendEvent) {
      if (!live()) return null;
      return sanitizeSentryEvent(event, options.usageAnalytics, options.debugReporting);
    },
    beforeSendTransaction() {
      return null;
    },
    beforeSendLog() {
      return null;
    },
    beforeSendMetric() {
      return null;
    },
  } as BrowserClientOptions);

  const scope = new Scope();
  scope.setClient(client);
  client.init();

  const emit = (event: TelemetryEvent): string | undefined => {
    if (!live()) return undefined;
    const payload = toSentryEvent(event);
    if (!withinEnvelopeSize(payload)) return undefined;
    return client.captureEvent(payload, {}, scope);
  };

  const onError = (event: ErrorEvent) => {
    if (!live()) return;
    const error = event.error instanceof Error ? event.error : new Error("unhandled");
    emit(debugEventFromError(error, "unhandled_failure"));
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    if (!live()) return;
    emit(debugEventFromError(event.reason, "unhandled_failure"));
  };

  if (options.debugReporting && typeof window !== "undefined") {
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
  }

  return {
    kind: "sentry",

    send(event) {
      if (event.eventClass === "support") {
        // Support is only reachable through reportIssue(), which is debug/epoch gated.
        if (!options.debugReporting) return undefined;
        return emit(event);
      }
      if (event.eventClass === "usage" && !options.usageAnalytics) return undefined;
      if (event.eventClass === "debug" && !options.debugReporting) return undefined;
      return emit(event);
    },

    async flush() {
      if (disposed) return;
      await client.flush(2000);
    },

    dispose() {
      if (disposed) return;
      // Publish the closed state before anything can flush.
      disposed = true;
      consentTransport?.dispose();
      if (typeof window !== "undefined") {
        window.removeEventListener("error", onError);
        window.removeEventListener("unhandledrejection", onRejection);
      }
      // Sentry v11 removed Scope.clear(); this scope only ever held the client binding, and
      // detaching it above stops any further capture or dispatch.
      scope.setClient(undefined);
      const refs = client.getOptions();
      refs.enabled = false;
      // Bounded close behind the sealed transport: its flush can never upload.
      void client.close(1);
    },
  };
}

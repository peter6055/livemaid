// Dedicated server-side security alert sink.
//
// The transport accepts only one typed security event per envelope, bounded to 4096 bytes, with
// allowlisted counters/timestamps/tags. It never sends requests, users, IPs, workspace ids,
// exceptions, breadcrumbs, attachments, logs, transactions, sessions or replays. A missing status,
// a Sentry rate-limit header, 429/5xx, 401/403, redirect, TLS failure or timeout is never an ack.
import type { SecurityAlert } from "./securityEvents";
import {
  alertSubjectKind,
  markSecuritySinkConfigured,
  markSecuritySinkFailure,
} from "./securityEvents";
import { isAuthEnabled } from "@/lib/auth/appConfig";

import https from "node:https";

export const SECURITY_EVENT_TYPES = [
  "security.denial_threshold",
  "security.pipeline_ready",
  "security.pipeline_failure",
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

const EVENT_TYPE_SET = new Set<string>(SECURITY_EVENT_TYPES);
const MAX_ENVELOPE_BYTES = 4096;
const SEND_TIMEOUT_MS = 3000;
const FORBIDDEN_EVENT_FIELDS = [
  "request",
  "user",
  "breadcrumbs",
  "exception",
  "contexts",
  "attachments",
  "transaction",
  "spans",
  "log",
  "metrics",
] as const;

type TransportResult = {
  statusCode?: number;
  headers?: { [key: string]: string | null };
};

function headerValue(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value.join(", ") : value;
}

type EnvelopeShape = [
  Record<string, unknown>,
  Array<[Record<string, unknown>, Record<string, unknown>]>,
];

interface AlertDsn {
  hostname: string;
  port: number | undefined;
  key: string;
  projectId: string;
}

function parseAlertDsn(dsn: string): AlertDsn | null {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.username || url.search || url.hash) return null;
  const projectId = url.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
  if (!/^\d+$/.test(projectId)) return null;
  return {
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    key: decodeURIComponent(url.username),
    projectId,
  };
}

/**
 * Transport-level admission for the dedicated sink: exactly one typed security event item, no
 * request/user/exception/breadcrumb/attachment/log/transaction/session/replay fields, <=4096 bytes.
 * Any other envelope is rejected before a socket is opened.
 */
export function isSecurityEnvelope(envelope: unknown): boolean {
  if (!Array.isArray(envelope) || envelope.length !== 2) return false;
  const [, items] = envelope as EnvelopeShape;
  if (!Array.isArray(items) || items.length !== 1) return false;
  const item = items[0];
  if (!Array.isArray(item) || item.length !== 2) return false;
  const header = item[0];
  const event = item[1];
  if (!header || header.type !== "event") return false;
  if (!event || typeof event !== "object") return false;
  if (typeof event.message !== "string" || !EVENT_TYPE_SET.has(event.message)) return false;
  if (typeof event.event_id !== "string" || !/^[0-9a-f]{32}$/i.test(event.event_id)) return false;
  for (const forbidden of FORBIDDEN_EVENT_FIELDS) {
    if (forbidden in event) return false;
  }
  return Buffer.byteLength(JSON.stringify(envelope), "utf-8") <= MAX_ENVELOPE_BYTES;
}

/**
 * Dedicated Sentry transport with its own HTTPS request. It follows no redirects, verifies TLS
 * (including NODE_EXTRA_CA_CERTS), posts to the exact configured project, and destroys the socket
 * on the fixed 3s timeout so a hung send cannot overlap the next claim.
 */
export function createSecurityAlertTransport(dsn: string): () => {
  send: (envelope: unknown) => Promise<TransportResult>;
  flush: () => Promise<boolean>;
} {
  const parsed = parseAlertDsn(dsn);
  return () => ({
    send(envelope: unknown): Promise<TransportResult> {
      return new Promise<TransportResult>((resolve, reject) => {
        if (!parsed || !isSecurityEnvelope(envelope)) {
          reject(
            new Error(
              parsed
                ? "Refusing to send a non-security envelope"
                : "Refusing an invalid security alert DSN",
            ),
          );
          return;
        }
        const [header, items] = envelope as EnvelopeShape;
        const body = [
          JSON.stringify(header),
          JSON.stringify(items[0][0]),
          JSON.stringify(items[0][1]),
          "",
        ].join("\n");
        const request = https.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            method: "POST",
            path: `/api/${parsed.projectId}/envelope/?sentry_key=${encodeURIComponent(parsed.key)}&sentry_version=7&sentry_client=livemaid-security`,
            headers: {
              "content-type": "application/x-sentry-envelope",
              "content-length": Buffer.byteLength(body),
              "x-sentry-auth": `Sentry sentry_version=7, sentry_client=livemaid-security/1.0, sentry_key=${parsed.key}`,
            },
          },
          (response) => {
            response.resume();
            resolve({
              statusCode: response.statusCode,
              headers: {
                "x-sentry-rate-limits": headerValue(response.headers["x-sentry-rate-limits"]),
                "retry-after": headerValue(response.headers["retry-after"]),
              },
            });
          },
        );
        request.setTimeout(SEND_TIMEOUT_MS, () => {
          request.destroy(new Error("Security alert send timed out"));
        });
        request.on("error", reject);
        request.end(body);
      });
    },
    flush: () => Promise.resolve(true),
  });
}

export interface SecurityAlertSink {
  sendEnvelope(envelope: unknown): PromiseLike<TransportResult>;
}

export type DeliveryOutcome =
  | { kind: "acked" }
  | { kind: "retry"; retryAfterMs: number }
  | { kind: "permanent" };

let sink: SecurityAlertSink | null = null;

export function setSecurityAlertSink(next: SecurityAlertSink | null): void {
  sink = next;
}

export function hasSecurityAlertSink(): boolean {
  return sink !== null;
}

export function resetSecurityAlertSinkForTests(): void {
  sink = null;
  (
    globalThis as typeof globalThis & { __livemaidSecuritySinkInit?: Promise<boolean> }
  ).__livemaidSecuritySinkInit = undefined;
}

/**
 * Initialize the dedicated server-only Sentry sink from `ALERT_SECURITY_SENTRY_DSN`. Called by
 * instrumentation and lazily by the dispatcher, so a skipped instrumentation hook cannot leave
 * workspace alerts without a destination. A missing DSN returns false: the dispatcher then uses
 * the supervised durable local feed.
 */
export async function initializeSecurityAlertSinkFromEnv(): Promise<boolean> {
  const globalForSink = globalThis as typeof globalThis & {
    __livemaidSecuritySinkInit?: Promise<boolean>;
  };
  if (globalForSink.__livemaidSecuritySinkInit) return globalForSink.__livemaidSecuritySinkInit;
  globalForSink.__livemaidSecuritySinkInit = (async () => {
    if (!isAuthEnabled()) return false;
    const dsn = process.env.ALERT_SECURITY_SENTRY_DSN?.trim();
    if (!dsn) return false;
    markSecuritySinkConfigured();
    try {
      const Sentry = await import("@sentry/nextjs");
      const options = {
        dsn,
        defaultIntegrations: false,
        integrations: [],
        sendDefaultPii: false,
        skipOpenTelemetrySetup: true,
        tracesSampleRate: 0,
        enableLogs: false,
        sendClientReports: false,
        maxBreadcrumbs: 0,
        autoSessionTracking: false,
        debug: false,
        transport: createSecurityAlertTransport(dsn),
        beforeSend: () => null,
        beforeSendTransaction: () => null,
      };
      const client = Sentry.init(options as unknown as Parameters<typeof Sentry.init>[0]);
      if (!client) {
        markSecuritySinkFailure();
        return false;
      }
      setSecurityAlertSink({ sendEnvelope: (envelope) => client.sendEnvelope(envelope as never) });
      return true;
    } catch {
      markSecuritySinkFailure();
      return false;
    }
  })();
  return globalForSink.__livemaidSecuritySinkInit;
}

function assertSecurityEventType(type: string): asserts type is SecurityEventType {
  if (!EVENT_TYPE_SET.has(type)) {
    throw new Error("Refusing to send a non-security event type");
  }
}

function sanitizeCounts(counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts)) {
    if (!/^[a-z_]{3,32}$/.test(key)) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Build the single allowed envelope. No request/path/query/header/body/error object can be added:
 * the whole payload is reconstructed from the typed alert snapshot.
 */
export function buildSecurityAlertEnvelope(
  alert: SecurityAlert,
  sentAt = Date.now(),
): [Record<string, unknown>, Array<[Record<string, unknown>, Record<string, unknown>]>] {
  assertSecurityEventType(alert.type);
  const event = {
    event_id: alert.alertId,
    timestamp: sentAt / 1000,
    platform: "node",
    level: "error",
    logger: "livemaid.security",
    message: alert.type,
    tags: {
      "security.event_type": alert.type,
      "security.reason": alert.reason,
      "security.subject_kind": alertSubjectKind(alert),
    },
    extra: {
      alertId: alert.alertId,
      total: alert.total,
      counts: sanitizeCounts(alert.counts),
      firstAt: alert.firstAt,
      lastAt: alert.lastAt,
    },
  };
  const envelope: [
    Record<string, unknown>,
    Array<[Record<string, unknown>, Record<string, unknown>]>,
  ] = [
    { event_id: alert.alertId, sent_at: new Date(sentAt).toISOString() },
    [[{ type: "event", content_type: "application/json" }, event]],
  ];
  const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf-8");
  if (bytes > MAX_ENVELOPE_BYTES) {
    throw new Error("Security alert envelope exceeds the fixed bound");
  }
  if (envelope[1].length !== 1) {
    throw new Error("Security alert envelope must carry exactly one item");
  }
  return envelope;
}

function retryDelayFromHeaders(result: TransportResult): number {
  const rateLimits = result.headers?.["x-sentry-rate-limits"];
  if (rateLimits) {
    // `retry_after:categories:scope:reason`; the first field is the authoritative delay.
    const first = rateLimits.split(",")[0]?.trim();
    const seconds = Number(first?.split(":")[0]);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 60) * 1000;
    return 60_000;
  }
  const retryAfter = result.headers?.["retry-after"];
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 60) * 1000;
  return 0;
}

async function withSendTimeout<T>(value: PromiseLike<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve(value),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SEND_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Deliver one immutable alert snapshot. Only an explicit 2xx without an applicable Sentry
 * rate-limit header acknowledges. Everything else keeps the durable alert pending.
 */
export async function deliverSecurityAlert(
  alert: SecurityAlert,
  sentAt = Date.now(),
): Promise<DeliveryOutcome> {
  if (!sink) return { kind: "permanent" };
  let envelope: ReturnType<typeof buildSecurityAlertEnvelope>;
  try {
    envelope = buildSecurityAlertEnvelope(alert, sentAt);
  } catch {
    return { kind: "permanent" };
  }
  let result: TransportResult | null;
  try {
    result = await withSendTimeout(sink.sendEnvelope(envelope));
  } catch (error) {
    console.error(
      "[security] alert send error:",
      error instanceof Error ? error.message : "unknown transport error",
    );
    return { kind: "retry", retryAfterMs: 0 };
  }
  if (!result) {
    console.error("[security] alert send produced no transport result");
    return { kind: "permanent" };
  }
  const statusCode = result.statusCode;
  if (typeof statusCode !== "number") {
    console.error("[security] alert send response had no status code");
    return { kind: "permanent" };
  }
  const retryDelay = retryDelayFromHeaders(result);
  if (statusCode >= 200 && statusCode < 300 && !result.headers?.["x-sentry-rate-limits"]) {
    return { kind: "acked" };
  }
  console.error(
    `[security] alert sink rejected status=${statusCode} rate=${result.headers?.["x-sentry-rate-limits"] ?? "none"}`,
  );
  if (statusCode === 429 || statusCode >= 500 || statusCode < 200) {
    return { kind: "retry", retryAfterMs: retryDelay };
  }
  if (retryDelay > 0) return { kind: "retry", retryAfterMs: retryDelay };
  // 401/403, redirects and any other terminal response are permanent faults: pending is retained.
  return { kind: "permanent" };
}

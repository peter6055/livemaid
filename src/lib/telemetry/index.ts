import {
  captureClientLifetime,
  getClientIdentitySnapshot,
  isCurrentClientLifetime,
  ownerKey,
} from "@/lib/clientIdentity";
import { createNoopAdapter } from "./noopAdapter";
import { createSentryAdapter } from "./sentryAdapter";
import { normalizeBrowserDsn } from "./config";
import {
  debugEventFromBreadcrumb,
  debugEventFromError,
  debugEventFromMessage,
  supportEventFromReason,
  usageEventFromBreadcrumb,
  usageEventFromMessage,
} from "./sanitizer";
import type {
  TelemetryAdapter,
  TelemetryBreadcrumb,
  TelemetryConfig,
  TelemetryConsent,
  TelemetryEvent,
  TelemetryStatus,
} from "./types";

type ConsentFlags = { usageAnalytics: boolean; debugReporting: boolean };

let telemetryConfig: TelemetryConfig = {};
let current: Telemetry | null = null;
let currentTuple: string | null = null;
let currentClose: (() => void) | null = null;
let epochToken: symbol | null = null;
let preferenceSetters: {
  setUsageAnalytics: (enabled: boolean) => void;
  setDebugReporting: (enabled: boolean) => void;
} | null = null;
let diagnosticsInstalled = false;

function generateSessionId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const arr = new Uint32Array(4);
    crypto.getRandomValues(arr);
    return Array.from(arr, (n) => n.toString(36)).join("");
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

/**
 * One consent epoch. Its flag tuple and lifetime are immutable; a tier or identity change retires
 * the whole object, so no old closure can be relabelled with a newer consent or owner.
 */
export class Telemetry {
  private adapter: TelemetryAdapter;
  usageAnalytics: boolean;
  debugReporting: boolean;
  private diagnosticSessionId: string;
  private reportCount = 0;
  private closed = false;
  private isCurrent: () => boolean;
  private onRetire: () => void;

  constructor(
    adapter: TelemetryAdapter,
    consent: ConsentFlags,
    sessionId: string,
    isCurrent: () => boolean = () => true,
    onRetire: () => void = () => {},
  ) {
    this.adapter = adapter;
    this.usageAnalytics = consent.usageAnalytics === true;
    this.debugReporting = consent.debugReporting === true;
    this.diagnosticSessionId = sessionId;
    this.isCurrent = isCurrent;
    this.onRetire = onRetire;
  }

  private live(): boolean {
    return !this.closed && this.isCurrent();
  }

  private deliver(event: TelemetryEvent): string | undefined {
    if (!this.live()) return undefined;
    return this.adapter.send(event);
  }

  captureError(error: Error, context?: Record<string, unknown>): void {
    if (!this.live() || !this.debugReporting) return;
    const fallback = context?.format ? "export_failure" : "unhandled_failure";
    this.deliver(debugEventFromError(error, fallback));
  }

  captureMessage(
    message: string,
    level: "info" | "warning" | "error" = "info",
    _context?: Record<string, unknown>,
  ): string | undefined {
    void _context;
    if (!this.live()) return undefined;
    if (level === "error" || level === "warning") {
      if (!this.debugReporting) return undefined;
      return this.deliver(debugEventFromMessage(message));
    }
    if (!this.usageAnalytics) return undefined;
    const event = usageEventFromMessage(message);
    return event ? this.deliver(event) : undefined;
  }

  addBreadcrumb(breadcrumb: TelemetryBreadcrumb): void {
    if (!this.live()) return;
    const debug =
      breadcrumb.level === "error" ||
      breadcrumb.category === "render" ||
      breadcrumb.category === "preview";
    if (debug) {
      if (!this.debugReporting) return;
      const event = debugEventFromBreadcrumb(breadcrumb);
      if (event) this.deliver(event);
      return;
    }
    if (!this.usageAnalytics) return;
    const event = usageEventFromBreadcrumb(breadcrumb);
    if (event) this.deliver(event);
  }

  reportIssue(reason: string, _context?: Record<string, unknown>): string | undefined {
    void _context;
    if (!this.live() || !this.debugReporting) return undefined;
    const reportId = this.deliver(supportEventFromReason(reason));
    if (reportId) this.reportCount += 1;
    return reportId;
  }

  getStatus(): TelemetryStatus {
    return {
      usageAnalytics: this.usageAnalytics,
      debugReporting: this.debugReporting,
      adapter: this.adapter.kind,
      sessionId: this.diagnosticSessionId,
      reportCount: this.reportCount,
    };
  }

  setUsageAnalytics(enabled: boolean): void {
    if (enabled === this.usageAnalytics) return;
    this.dispose();
  }

  setDebugReporting(enabled: boolean): void {
    if (enabled === this.debugReporting) return;
    this.dispose();
  }

  isLive(): boolean {
    return this.live();
  }

  dispose(): void {
    if (this.closed) return;
    // Publish off first, then seal the transport/listeners. Never flush before retiring.
    this.closed = true;
    this.usageAnalytics = false;
    this.debugReporting = false;
    this.onRetire();
    this.adapter.dispose();
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    await this.adapter.flush();
  }
}

function closedTelemetry(): Telemetry {
  return new Telemetry(
    createNoopAdapter(),
    { usageAnalytics: false, debugReporting: false },
    generateSessionId(),
    () => false,
  );
}

function retireCurrent(): void {
  const previous = current;
  const close = currentClose;
  current = null;
  currentClose = null;
  currentTuple = null;
  epochToken = null;
  close?.();
  previous?.dispose();
}

function publishCurrent(telemetry: Telemetry, token: symbol): void {
  current = telemetry;
  epochToken = token;
}

function installDiagnostics(): void {
  if (diagnosticsInstalled || typeof window === "undefined") return;
  diagnosticsInstalled = true;
  (window as unknown as Record<string, unknown>).LiveMaidDiagnostics = {
    reportIssue: (reason: string, context?: Record<string, unknown>) =>
      current?.reportIssue(reason, context),
    getStatus: () => current?.getStatus() ?? closedTelemetry().getStatus(),
    setUsageAnalytics: (enabled: boolean) => {
      const setter = preferenceSetters?.setUsageAnalytics;
      if (setter) setter(enabled === true);
      else revokeTelemetry();
    },
    setDebugReporting: (enabled: boolean) => {
      const setter = preferenceSetters?.setDebugReporting;
      if (setter) setter(enabled === true);
      else revokeTelemetry();
    },
  };
}

/** Wire the frozen config once. Client allocation happens only in setConsent(). */
export function initTelemetry(config: TelemetryConfig): void {
  const next = config ?? {};
  const changed =
    next.dsn !== telemetryConfig.dsn ||
    next.environment !== telemetryConfig.environment ||
    next.release !== telemetryConfig.release;
  telemetryConfig = {
    dsn: next.dsn,
    environment: next.environment,
    release: next.release,
  };
  if (changed && current) retireCurrent();
  if (!current) publishCurrent(closedTelemetry(), Symbol("telemetry-closed"));
  installDiagnostics();
}

/** Registered by the provider; console setters must go through the same preference path as the UI. */
export function setDiagnosticsConsentSetters(
  setters: {
    setUsageAnalytics: (enabled: boolean) => void;
    setDebugReporting: (enabled: boolean) => void;
  } | null,
): void {
  preferenceSetters = setters;
  installDiagnostics();
}

function projectedConsentKey(): string | null {
  const lifetime = captureClientLifetime();
  if (!lifetime || getClientIdentitySnapshot().status !== "ready") return null;
  if (!isCurrentClientLifetime(lifetime)) return null;
  return ownerKey({ ...lifetime.owner, workspaceId: null });
}

/**
 * Single consent entry point. The owner key is #243's user projection; the full lifetime and
 * generation stay internal. A stale/mismatched key, a non-ready status, or a non-boolean flag
 * keeps the browser closed.
 */
export function setConsent(consent: TelemetryConsent): void {
  const lifetime = captureClientLifetime();
  const ready =
    getClientIdentitySnapshot().status === "ready" &&
    lifetime !== null &&
    isCurrentClientLifetime(lifetime);
  const expectedKey = ready ? projectedConsentKey() : null;
  const requestedKey = consent && typeof consent.ownerKey === "string" ? consent.ownerKey : null;
  const valid = ready && lifetime !== null && expectedKey !== null && requestedKey === expectedKey;
  const usage = valid && consent.usageAnalytics === true;
  const debug = valid && consent.debugReporting === true;
  const dsn = normalizeBrowserDsn(telemetryConfig.dsn);
  const tuple = valid
    ? [
        ownerKey(lifetime.owner),
        lifetime.generation,
        expectedKey,
        usage ? "1" : "0",
        debug ? "1" : "0",
        dsn ?? "no-dsn",
        telemetryConfig.environment ?? "",
        telemetryConfig.release ?? "",
      ].join("|")
    : "closed";

  if (tuple === currentTuple && current?.isLive()) return;

  retireCurrent();
  currentTuple = tuple;

  if (!valid || lifetime === null) {
    publishCurrent(closedTelemetry(), Symbol("telemetry-closed"));
    return;
  }

  const sessionId = generateSessionId();
  if (!dsn || (!usage && !debug)) {
    // Consent may be on but no browser destination is configured: stay a local no-op.
    publishCurrent(
      new Telemetry(
        createNoopAdapter(),
        { usageAnalytics: usage, debugReporting: debug },
        sessionId,
        () => false,
      ),
      Symbol("telemetry-noop"),
    );
    return;
  }

  const epoch = { closed: false };
  const isCurrent = () =>
    !epoch.closed &&
    isCurrentClientLifetime(lifetime) &&
    getClientIdentitySnapshot().status === "ready";

  const adapter = createSentryAdapter({
    dsn,
    environment: telemetryConfig.environment,
    release: telemetryConfig.release,
    lifetime,
    usageAnalytics: usage,
    debugReporting: debug,
    isCurrent,
  });

  currentClose = () => {
    epoch.closed = true;
  };
  publishCurrent(
    new Telemetry(
      adapter,
      { usageAnalytics: usage, debugReporting: debug },
      sessionId,
      isCurrent,
      () => {
        epoch.closed = true;
      },
    ),
    Symbol("telemetry-client"),
  );
}

/** Capture the current epoch identity so an unmount retires only the client it created. */
export function getTelemetryEpochToken(): symbol | null {
  return epochToken;
}

/** Synchronous revocation used by identity cleanup, UI setters and unmount. */
export function revokeTelemetry(token?: symbol): void {
  if (token !== undefined && token !== epochToken) return;
  retireCurrent();
  publishCurrent(closedTelemetry(), Symbol("telemetry-closed"));
}

export function getTelemetry(): Telemetry | null {
  return current;
}

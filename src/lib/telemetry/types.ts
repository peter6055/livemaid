export interface TelemetryBreadcrumb {
  category: string;
  message: string;
  level?: "info" | "warning" | "error";
  data?: Record<string, unknown>;
}

export interface TelemetryConfig {
  dsn?: string;
  environment?: string;
  release?: string;
}

export interface TelemetryConsent {
  ownerKey: string | null;
  usageAnalytics: boolean;
  debugReporting: boolean;
}

export type TelemetryEventName =
  | "code_edits_milestone"
  | "edge_deleted"
  | "node_deleted"
  | "export_triggered"
  | "undo"
  | "redo"
  | "diagram_type_changed"
  | "export_panel_opened"
  | "version_history_panel_opened"
  | "comments_panel_toggled"
  | "diagram_loaded"
  | "auto_save_succeeded"
  | "render_failure"
  | "preview_failure"
  | "load_failure"
  | "save_failure"
  | "export_failure"
  | "unhandled_failure"
  | "support_report";

export type TelemetryEventClass = "usage" | "debug" | "support";

export type TelemetryProperty = string | number | boolean;

export interface TelemetryStackFrame {
  filename: string;
  lineno: number;
  colno?: number;
}

/** The only shape an adapter may transmit. Everything else is dropped at the boundary. */
export interface TelemetryEvent {
  eventClass: TelemetryEventClass;
  name: TelemetryEventName;
  properties: Record<string, TelemetryProperty>;
  level?: "info" | "error";
  exceptionType?: "Error" | "TypeError" | "RangeError" | "DOMException" | "unknown";
  frames?: TelemetryStackFrame[];
}

export interface TelemetryAdapter {
  readonly kind: "sentry" | "noop";
  send(event: TelemetryEvent): string | undefined;
  flush(): Promise<void>;
  dispose(): void;
}

export interface TelemetryStatus {
  usageAnalytics: boolean;
  debugReporting: boolean;
  adapter: "sentry" | "noop";
  sessionId: string;
  reportCount: number;
}

// Exact transport types derived from the installed SDK's BrowserOptions, so the wrapper follows
// whatever the locked SDK expects rather than a hand-copied shape.
type BrowserTransportFactory = NonNullable<import("@sentry/nextjs").BrowserOptions["transport"]>;
export type TelemetryTransport = ReturnType<BrowserTransportFactory>;
export type TelemetryTransportOptions = Parameters<BrowserTransportFactory>[0];
export type TelemetryEnvelope = Parameters<TelemetryTransport["send"]>[0];
export type TelemetryTransportResponse = Awaited<ReturnType<TelemetryTransport["send"]>>;

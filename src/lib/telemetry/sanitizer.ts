import type { Event } from "@sentry/nextjs";
import type {
  TelemetryBreadcrumb,
  TelemetryEnvelope,
  TelemetryEvent,
  TelemetryEventName,
  TelemetryProperty,
  TelemetryStackFrame,
} from "./types";

// Outbound schema. Values that are not listed here are never serialized, regardless of what an
// event, breadcrumb or error text contains.
const USAGE_NAMES = new Set<TelemetryEventName>([
  "code_edits_milestone",
  "edge_deleted",
  "node_deleted",
  "export_triggered",
  "undo",
  "redo",
  "diagram_type_changed",
  "export_panel_opened",
  "version_history_panel_opened",
  "comments_panel_toggled",
  "diagram_loaded",
  "auto_save_succeeded",
]);

const DEBUG_NAMES = new Set<TelemetryEventName>([
  "render_failure",
  "preview_failure",
  "load_failure",
  "save_failure",
  "export_failure",
  "unhandled_failure",
]);

const SUPPORT_NAMES = new Set<TelemetryEventName>(["support_report"]);

const USAGE_BY_MESSAGE: Record<string, TelemetryEventName> = {
  "Code edits milestone": "code_edits_milestone",
  "Edge deleted": "edge_deleted",
  "Node deleted": "node_deleted",
  "Export triggered": "export_triggered",
  Undo: "undo",
  Redo: "redo",
  "Diagram type changed": "diagram_type_changed",
  "Export panel opened": "export_panel_opened",
  "Version history panel opened": "version_history_panel_opened",
  "Comments panel toggled": "comments_panel_toggled",
  "Diagram loaded": "diagram_loaded",
  "Auto-save succeeded": "auto_save_succeeded",
};

const DEBUG_BY_MESSAGE: Record<string, TelemetryEventName> = {
  "Mermaid render failed": "render_failure",
  "Preview render failed": "preview_failure",
  "Failed to load diagram": "load_failure",
  "Auto-save failed": "save_failure",
  "PNG export failed": "export_failure",
};

const SUPPORT_REASONS = new Set([
  "render",
  "preview",
  "load",
  "save",
  "export",
  "auth",
  "selection",
  "other",
]);

// determineDiagramType() returns the first token of user code, so it must be validated here
// rather than trusted as a finite enum.
const DIAGRAM_TYPES = new Set([
  "flowchart",
  "graph",
  "sequence",
  "sequenceDiagram",
  "classDiagram",
  "erDiagram",
  "stateDiagram",
  "stateDiagram-v2",
  "gantt",
  "pie",
  "journey",
  "mindmap",
  "gitGraph",
  "timeline",
  "quadrantChart",
  "requirementDiagram",
  "sankey",
  "sankey-beta",
  "xychart",
  "xychart-beta",
  "block",
  "block-beta",
  "C4Context",
  "C4Container",
  "C4Component",
  "C4Dynamic",
  "C4Deployment",
  "blank",
]);

const FORMATS = new Set(["SVG", "PNG", "MMD"]);
const BACKGROUNDS = new Set(["transparent", "white", "black"]);
const EXCEPTION_TYPES = new Set(["Error", "TypeError", "RangeError", "DOMException"]);
const STACK_FRAME_LIMIT = 20;
const MAX_ENVELOPE_BYTES = 32 * 1024;

const SENSITIVE_RULES = [
  { pattern: /https?:\/\/[^\s"')\]]{8,}/g, replacement: "[url]" },
  { pattern: /[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, replacement: "[email]" },
  {
    pattern:
      /(?:sk[_-]|pk[_-]|api[_-]?key|token|secret|password|credential|auth)[\s:=]+['"]?[a-zA-Z0-9_\-=/+]{8,}['"]?/gi,
    replacement: "[credential]",
  },
  {
    pattern: /(?:mongodb|postgres|mysql|redis|amqp):\/\/[^\s"')\]]+/g,
    replacement: "[connection-string]",
  },
  { pattern: /(?:bearer|basic|digest)\s+[a-zA-Z0-9_\-=.]{16,}/gi, replacement: "[auth-token]" },
  {
    pattern: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replacement: "[jwt]",
  },
];

const SENSITIVE_KEY_PATTERNS =
  /^(?:code|source|content|diagram|mermaid|text|body|data|svg|html|raw)$/i;

const MAX_STRING_LENGTH = 500;

export function sanitizeString(value: string): string {
  let result = value;
  if (result.length > MAX_STRING_LENGTH) {
    result = result.slice(0, MAX_STRING_LENGTH) + "... [truncated]";
  }
  for (const { pattern, replacement } of SENSITIVE_RULES) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function sanitizeContext(context: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "string") {
      if (SENSITIVE_KEY_PATTERNS.test(key)) {
        sanitized[key] = `[sanitized]`;
      } else {
        sanitized[key] = sanitizeString(value);
      }
    } else if (typeof value === "number" || typeof value === "boolean") {
      sanitized[key] = value;
    } else if (value === null || value === undefined) {
      sanitized[key] = value;
    } else if (Array.isArray(value)) {
      sanitized[key] = value
        .slice(0, 10)
        .map((v) => (typeof v === "string" ? sanitizeString(v) : v));
    } else {
      sanitized[key] = "[complex]";
    }
  }
  return sanitized;
}

function finiteNumber(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max
    ? Math.floor(value)
    : undefined;
}

function diagramType(value: unknown): string | undefined {
  return typeof value === "string" && DIAGRAM_TYPES.has(value) ? value : undefined;
}

function usageProperties(
  name: TelemetryEventName,
  raw: Record<string, unknown>,
): Record<string, TelemetryProperty> {
  const props: Record<string, TelemetryProperty> = {};
  switch (name) {
    case "code_edits_milestone": {
      const totalEdits = finiteNumber(raw.totalEdits, 1_000_000);
      if (totalEdits !== undefined) props.totalEdits = totalEdits;
      const type = diagramType(raw.diagramType);
      if (type) props.diagramType = type;
      break;
    }
    case "edge_deleted":
    case "node_deleted":
    case "export_panel_opened": {
      const type = diagramType(raw.diagramType);
      if (type) props.diagramType = type;
      break;
    }
    case "export_triggered": {
      if (typeof raw.format === "string" && FORMATS.has(raw.format)) props.format = raw.format;
      if (typeof raw.background === "string" && BACKGROUNDS.has(raw.background)) {
        props.background = raw.background;
      }
      break;
    }
    case "diagram_type_changed": {
      const from = diagramType(raw.from);
      const to = diagramType(raw.to);
      if (from) props.from = from;
      if (to) props.to = to;
      break;
    }
    case "comments_panel_toggled": {
      if (typeof raw.open === "boolean") props.open = raw.open;
      break;
    }
    default:
      break;
  }
  return props;
}

export function usageEventFromBreadcrumb(breadcrumb: TelemetryBreadcrumb): TelemetryEvent | null {
  const name = USAGE_BY_MESSAGE[breadcrumb.message];
  if (!name) return null;
  return {
    eventClass: "usage",
    name,
    properties: usageProperties(name, breadcrumb.data ?? {}),
    level: "info",
  };
}

export function debugEventFromBreadcrumb(breadcrumb: TelemetryBreadcrumb): TelemetryEvent | null {
  if (breadcrumb.category === "render") {
    return { eventClass: "debug", name: "render_failure", properties: {}, level: "error" };
  }
  if (breadcrumb.category === "preview") {
    return { eventClass: "debug", name: "preview_failure", properties: {}, level: "error" };
  }
  const name = DEBUG_BY_MESSAGE[breadcrumb.message];
  if (!name) return null;
  return { eventClass: "debug", name, properties: {}, level: "error" };
}

export function usageEventFromMessage(message: string): TelemetryEvent | null {
  const name = USAGE_BY_MESSAGE[message];
  if (!name) return null;
  return { eventClass: "usage", name, properties: {}, level: "info" };
}

export function debugEventFromMessage(message: string): TelemetryEvent {
  const name = DEBUG_BY_MESSAGE[message] ?? "unhandled_failure";
  return { eventClass: "debug", name, properties: {}, level: "error" };
}

function exceptionTypeOf(error: unknown): TelemetryEvent["exceptionType"] {
  const candidate =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";
  return EXCEPTION_TYPES.has(candidate)
    ? (candidate as TelemetryEvent["exceptionType"])
    : "unknown";
}

/** Bundled application frames only; message, locals, source lines and request data never leave. */
export function sanitizeStackFrames(error: unknown): TelemetryStackFrame[] {
  if (!error || typeof error !== "object" || !("stack" in error)) return [];
  const stack = (error as { stack?: unknown }).stack;
  if (typeof stack !== "string") return [];
  const frames: TelemetryStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const match = line.match(/\bat\s+(?:.*?\()?([^()\s]+):(\d+):(\d+)\)?/);
    if (!match) continue;
    const filename = match[1];
    if (!filename.includes("/_next/") && !filename.includes("/static/chunks/")) continue;
    const lineno = Number.parseInt(match[2], 10);
    const colno = Number.parseInt(match[3], 10);
    if (!Number.isFinite(lineno) || !Number.isFinite(colno)) continue;
    frames.push({ filename, lineno, colno });
    if (frames.length >= STACK_FRAME_LIMIT) break;
  }
  return frames;
}

export function debugEventFromError(
  error: unknown,
  fallback: TelemetryEventName = "unhandled_failure",
): TelemetryEvent {
  return {
    eventClass: "debug",
    name: fallback,
    properties: {},
    level: "error",
    exceptionType: exceptionTypeOf(error),
    frames: sanitizeStackFrames(error),
  };
}

export function supportEventFromReason(reason: string): TelemetryEvent {
  const normalized = reason.trim().toLowerCase();
  const code = SUPPORT_REASONS.has(normalized) ? normalized : "other";
  return {
    eventClass: "support",
    name: "support_report",
    properties: { reason: code },
    level: "info",
  };
}

function sanitizeUsageProperties(
  name: TelemetryEventName,
  raw: unknown,
): Record<string, TelemetryProperty> {
  return usageProperties(
    name,
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {},
  );
}

function sanitizeDebugProperties(raw: unknown): Record<string, TelemetryProperty> {
  // Debug events intentionally carry no free-form properties.
  void raw;
  return {};
}

function sanitizeExceptionPayload(raw: unknown): {
  exceptionType?: TelemetryEvent["exceptionType"];
  frames?: TelemetryStackFrame[];
} {
  if (!raw || typeof raw !== "object") return {};
  const exception = raw as { values?: unknown };
  if (!Array.isArray(exception.values) || exception.values.length !== 1) return {};
  const value = exception.values[0];
  if (!value || typeof value !== "object") return {};
  const candidate = value as { type?: unknown; stacktrace?: { frames?: unknown } };
  const type =
    typeof candidate.type === "string" && EXCEPTION_TYPES.has(candidate.type)
      ? (candidate.type as TelemetryEvent["exceptionType"])
      : "unknown";
  const frames: TelemetryStackFrame[] = [];
  const rawFrames = candidate.stacktrace?.frames;
  if (Array.isArray(rawFrames)) {
    for (const frame of rawFrames.slice(0, STACK_FRAME_LIMIT)) {
      if (!frame || typeof frame !== "object") continue;
      const candidateFrame = frame as { filename?: unknown; lineno?: unknown; colno?: unknown };
      const filename = candidateFrame.filename;
      if (typeof filename !== "string") continue;
      if (!filename.includes("/_next/") && !filename.includes("/static/chunks/")) continue;
      const lineno = finiteNumber(candidateFrame.lineno, 10_000_000);
      const colno = finiteNumber(candidateFrame.colno, 10_000_000);
      if (lineno === undefined) continue;
      frames.push({ filename, lineno, ...(colno !== undefined ? { colno } : {}) });
    }
  }
  return { exceptionType: type, ...(frames.length ? { frames } : {}) };
}

/**
 * Rebuilds an SDK event from the allowlisted tag/extra schema. This is the last line of defence:
 * unknown event classes, unknown names and every other field are dropped.
 */
export function sanitizeSentryEvent(
  raw: unknown,
  usageAllowed: boolean,
  debugAllowed: boolean,
): Event | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as Record<string, unknown>;
  const tags =
    event.tags && typeof event.tags === "object" ? (event.tags as Record<string, unknown>) : {};
  const eventClass = tags.telemetry_class;
  const name = tags.event_name;
  if (typeof name !== "string") return null;

  const base: Record<string, unknown> = {
    event_id: typeof event.event_id === "string" ? event.event_id : undefined,
    timestamp: typeof event.timestamp === "number" ? event.timestamp : undefined,
    platform: "javascript",
  };

  if (eventClass === "usage" && usageAllowed && USAGE_NAMES.has(name as TelemetryEventName)) {
    const built = {
      ...base,
      level: "info",
      message: name,
      tags: { telemetry_class: "usage", event_name: name },
      extra: sanitizeUsageProperties(name as TelemetryEventName, event.extra),
    };
    return withinEnvelopeSize(built) ? (built as Event) : null;
  }

  if (eventClass === "debug" && debugAllowed && DEBUG_NAMES.has(name as TelemetryEventName)) {
    const exception = sanitizeExceptionPayload(event.exception);
    const built: Record<string, unknown> = {
      ...base,
      level: "error",
      message: name,
      tags: { telemetry_class: "debug", event_name: name },
      extra: sanitizeDebugProperties(event.extra),
      ...(exception.exceptionType
        ? {
            exception: {
              values: [
                {
                  type: exception.exceptionType,
                  value: name,
                  ...(exception.frames?.length ? { stacktrace: { frames: exception.frames } } : {}),
                },
              ],
            },
          }
        : {}),
    };
    return withinEnvelopeSize(built) ? (built as Event) : null;
  }

  if (eventClass === "support" && debugAllowed && SUPPORT_NAMES.has(name as TelemetryEventName)) {
    const extra =
      event.extra && typeof event.extra === "object"
        ? (event.extra as Record<string, unknown>)
        : {};
    const reason =
      typeof extra.reason === "string" && SUPPORT_REASONS.has(extra.reason)
        ? extra.reason
        : "other";
    const built = {
      ...base,
      level: "info",
      message: "support_report",
      tags: { telemetry_class: "support", event_name: "support_report" },
      extra: { reason },
    };
    return withinEnvelopeSize(built) ? (built as Event) : null;
  }

  return null;
}

export function withinEnvelopeSize(value: unknown): boolean {
  try {
    const json = JSON.stringify(value);
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(json).length <= MAX_ENVELOPE_BYTES;
    }
    return json.length <= MAX_ENVELOPE_BYTES;
  } catch {
    return false;
  }
}

/**
 * Only a single `event` envelope item is accepted. Session, replay, log, metric, transaction/span,
 * profile, attachment, client report, feedback/check-in, unknown and mixed envelopes are rejected
 * whole rather than partially forwarded.
 */
export function sanitizeEnvelope(
  envelope: TelemetryEnvelope,
  usageAllowed: boolean,
  debugAllowed: boolean,
): TelemetryEnvelope | null {
  if (!Array.isArray(envelope) || envelope.length !== 2) return null;
  const [headers, items] = envelope;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return null;
  if (!Array.isArray(items) || items.length !== 1) return null;
  const item = items[0];
  if (!Array.isArray(item) || item.length < 2) return null;
  const [itemHeaders, payload] = item;
  if (!itemHeaders || typeof itemHeaders !== "object") return null;
  if ((itemHeaders as { type?: unknown }).type !== "event") return null;
  const cleanEvent = sanitizeSentryEvent(payload, usageAllowed, debugAllowed);
  if (!cleanEvent) return null;

  const header = headers as Record<string, unknown>;
  const outHeaders: Record<string, unknown> = {};
  if (typeof header.event_id === "string") outHeaders.event_id = header.event_id;
  if (typeof header.sent_at === "string") outHeaders.sent_at = header.sent_at;
  const out = [outHeaders, [[{ type: "event" }, cleanEvent]]] as unknown as TelemetryEnvelope;
  return withinEnvelopeSize(out) ? out : null;
}

import { getTelemetryConfig } from "../telemetry/config";

/**
 * Per-request security header context. `nonce` is the document CSP nonce; it is
 * absent only for the nonce-less ingress/static fallback. `https` is derived from
 * the configured BASE_URL, never from a caller-supplied Host/X-Forwarded-Proto.
 */
export interface SecurityHeaderContext {
  nonce?: string;
  https: boolean;
}

const NONCE_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** 128+ random bits come from the caller; reject anything that is not a CSP nonce. */
function assertNonce(nonce: string): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Invalid document CSP nonce");
  }
  return nonce;
}

/**
 * Exact Sentry envelope endpoint derived from the configured browser DSN:
 * `https://<host>[:port]/api/<project>/envelope/`. The public-key username is
 * stripped; passwords, query, fragment and any non-numeric project path are
 * rejected, so no wildcard/telemetry CDN source is ever authorized.
 */
function sentryEnvelopeSource(): string | null {
  const dsn = getTelemetryConfig().dsn;
  if (!dsn) return null;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  // The username is the public DSN key; it is stripped from the CSP source.
  if (!url.hostname || url.password) return null;
  if (url.search || url.hash) return null;
  const project = url.pathname.split("/").filter(Boolean).pop();
  if (!project || !/^\d+$/.test(project)) return null;
  return `${url.protocol}//${url.host}/api/${project}/envelope/`;
}

/**
 * Build the restrictive shell policy. A nonce is required for real documents;
 * without one (the ingress/static fallback) the nonce token and `strict-dynamic`
 * are omitted so the fallback cannot authorize inline code.
 */
export function buildContentSecurityPolicy(context: SecurityHeaderContext): string {
  const nonce = context.nonce === undefined ? undefined : assertNonce(context.nonce);
  // Development: the Next dev overlay/HMR injects non-nonced scripts and styles, and the
  // local platform may inject a helper script. Keep production nonce-strict, but avoid
  // breaking the dev server. Never relax eval/unsafe-inline in production.
  const dev = process.env.NODE_ENV === "development";
  const scriptSrc = dev ? ["'self'", "'unsafe-inline'", "'unsafe-eval'"] : ["'self'"];
  if (!dev && nonce) {
    scriptSrc.push(`'nonce-${nonce}'`, "'strict-dynamic'");
  }

  const styleSrc = dev ? ["'self'", "'unsafe-inline'"] : ["'self'"];
  if (!dev && nonce) styleSrc.push(`'nonce-${nonce}'`);

  const connectSrc = ["'self'"];
  if (dev) connectSrc.push("ws:", "wss:");
  const sentry = sentryEnvelopeSource();
  if (sentry) connectSrc.push(sentry);

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "script-src-attr 'none'",
    `style-src ${styleSrc.join(" ")}`,
    `style-src-elem ${styleSrc.join(" ")}`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    `connect-src ${connectSrc.join(" ")}`,
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * The complete browser-security header set for one response.
 */
export function buildSecurityHeaders(context: SecurityHeaderContext): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Security-Policy": buildContentSecurityPolicy(context),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  };
  if (context.https) {
    headers["Strict-Transport-Security"] = "max-age=31536000";
  }
  return headers;
}

/**
 * Bind the policy to a response in place. The body, status, individual Set-Cookie
 * lines, Location, Retry-After and Next's request-override metadata are untouched.
 * CSP is replaced, never appended.
 */
export function applySecurityHeaders(response: Response, context: SecurityHeaderContext): Response {
  const headers = buildSecurityHeaders(context);
  try {
    for (const [key, value] of Object.entries(headers)) {
      response.headers.set(key, value);
    }
    return response;
  } catch {
    // Some Fetch implementations hand back an immutable-header Response. Copy it
    // instead of failing the whole request.
    const copy = new Response(response.body, response);
    for (const [key, value] of Object.entries(headers)) {
      copy.headers.set(key, value);
    }
    return copy;
  }
}

/** Canonical scheme comes from the build/runtime BASE_URL, never from a request. */
export function isConfiguredHttps(): boolean {
  const base = (process.env.BASE_URL ?? "").trim();
  if (!base) return false;
  try {
    return new URL(base).protocol === "https:";
  } catch {
    return false;
  }
}

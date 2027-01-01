// The one session-cookie descriptor and the only place Set-Cookie lines for the session are
// rewritten. Every Auth.js session-cookie name (plain, numeric or non-numeric chunks) shares
// the configured namespace, so cleanup uses startsWith exactly like the installed SessionStore.
import { getCookiePolicy } from "./cookiePolicy";

export type SessionCookieDescriptor = { name: string; path: string; secure: boolean };

export type SessionCookieOutcome =
  | { kind: "clear" }
  | { kind: "issue"; expiresAt: number }
  | { kind: "preserve" };

/** Descriptor from the canonical deployment cookie policy. */
export function getSessionCookieDescriptor(): SessionCookieDescriptor {
  const policy = getCookiePolicy();
  return { name: policy.sessionName, path: policy.path, secure: policy.secure };
}

/** Installed Auth.js SessionStore matches chunks by prefix, not by a numeric suffix. */
export function matchesSessionCookie(name: string, sessionName: string): boolean {
  return name.startsWith(sessionName);
}

function cookieName(line: string): string {
  const separator = line.indexOf("=");
  const fragment = separator === -1 ? line : line.slice(0, separator);
  return fragment.trim();
}

function requestCookieNames(request: Request): string[] {
  const header = request.headers.get("cookie");
  if (!header) return [];
  const names: string[] = [];
  for (const fragment of header.split(";")) {
    const trimmed = fragment.trim();
    if (!trimmed) continue;
    names.push(cookieName(trimmed));
  }
  return names;
}

function expiredCookie(name: string, descriptor: SessionCookieDescriptor): string {
  const attributes = [
    `Path=${descriptor.path}`,
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (descriptor.secure) attributes.push("Secure");
  return `${name}=; ${attributes.join("; ")}`;
}

/** Clamp a cookie line to the immutable absolute deadline (both Expires and Max-Age). */
function clampCookie(line: string, expiresAt: number, nowSeconds: number): string {
  const expires = new Date(expiresAt * 1000).toUTCString();
  const maxAge = Math.max(0, expiresAt - nowSeconds);
  const [pair, ...attributes] = line.split(";");
  let hasExpires = false;
  let hasMaxAge = false;
  const rewritten = attributes.map((attribute) => {
    const trimmed = attribute.trim();
    if (/^expires=/i.test(trimmed)) {
      hasExpires = true;
      return `Expires=${expires}`;
    }
    if (/^max-age=/i.test(trimmed)) {
      hasMaxAge = true;
      return `Max-Age=${maxAge}`;
    }
    return trimmed;
  });
  if (!hasExpires) rewritten.push(`Expires=${expires}`);
  if (!hasMaxAge) rewritten.push(`Max-Age=${maxAge}`);
  return `${pair}; ${rewritten.join("; ")}`;
}

/**
 * Publish exactly the session cookies the outcome allows: clear every matching incoming and
 * finished-response name, issue clamped cookies and drop stale tails, or preserve the response
 * untouched while discarding any staged session-cookie change (503).
 */
export function finalizeSessionCookies(
  request: Request,
  response: Response,
  descriptor: SessionCookieDescriptor,
  outcome: SessionCookieOutcome,
): Response {
  const headers = new Headers(response.headers);
  const setCookies = headers.getSetCookie();
  headers.delete("set-cookie");

  const preserved: string[] = [];
  const session: string[] = [];
  for (const line of setCookies) {
    if (matchesSessionCookie(cookieName(line), descriptor.name)) session.push(line);
    else preserved.push(line);
  }

  const finalized: string[] = [];
  if (outcome.kind === "clear") {
    const names = new Set<string>([descriptor.name]);
    for (const name of requestCookieNames(request)) {
      if (matchesSessionCookie(name, descriptor.name)) names.add(name);
    }
    for (const line of session) names.add(cookieName(line));
    for (const name of names) finalized.push(expiredCookie(name, descriptor));
  } else if (outcome.kind === "issue") {
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const line of session) finalized.push(clampCookie(line, outcome.expiresAt, nowSeconds));
    // Fewer chunk names than the incoming request leaves a recomposable stale token; expire
    // every incoming tail the fresh response did not itself replace.
    const issued = new Set(finalized.map(cookieName));
    for (const name of requestCookieNames(request)) {
      if (matchesSessionCookie(name, descriptor.name) && !issued.has(name)) {
        finalized.push(expiredCookie(name, descriptor));
      }
    }
  }

  for (const line of preserved) headers.append("set-cookie", line);
  for (const line of finalized) headers.append("set-cookie", line);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

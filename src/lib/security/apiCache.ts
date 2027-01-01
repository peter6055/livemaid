/**
 * Cache policy for authenticated API responses. Every outcome of every API method
 * is private and non-storable, so a shared HTTP cache can never replay one
 * principal's representation to another. Static assets and documents keep their
 * own policy; this module is applied only to /api responses.
 */
// Relative leaf import: this module is loaded by next.config.ts, whose loader cannot
// resolve the `@/` alias (see the leaf module comment).
import { withSessionValidationMemo } from "../auth/sessionValidationMemo";

export const PRIVATE_API_CACHE_CONTROL = "private, no-store, max-age=0";
export const API_VARY_COOKIE = "Cookie";

/**
 * Merge `Cookie` into a comma-separated Vary value. Tokens keep their original
 * spelling and order; duplicates are removed case-insensitively. A wildcard stays
 * dominant and is never replaced or extended. Idempotent.
 */
export function mergeVaryCookie(headers: Headers): void {
  const existing = headers.get("vary");
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (const raw of (existing ?? "").split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }

  if (tokens.some((token) => token === "*")) {
    headers.set("vary", tokens.join(", "));
    return;
  }
  if (!seen.has("cookie")) tokens.push(API_VARY_COOKIE);
  headers.set("vary", tokens.join(", "));
}

/**
 * Finalize one private API response. The body/stream, status, statusText and every
 * other header (Location, Allow, Retry-After, Set-Cookie, Next protocol metadata,
 * Auth.js Pragma/Expires) are preserved. ETag and Last-Modified are removed so a
 * shared cache has no private validator to revalidate with; the handler still
 * authorizes and reads normally for any conditional request it receives.
 */
export function applyPrivateApiCache(response: Response): Response {
  const finalize = (headers: Headers): void => {
    headers.set("cache-control", PRIVATE_API_CACHE_CONTROL);
    headers.delete("etag");
    headers.delete("last-modified");
    mergeVaryCookie(headers);
  };

  try {
    finalize(response.headers);
    return response;
  } catch {
    // Native redirects and other fetch responses can carry immutable headers. Rebuild
    // around the same unconsumed body and a mutable copy; keep separate Set-Cookie
    // values instead of letting header iteration join them.
    const headers = new Headers();
    response.headers.forEach((value, name) => headers.append(name, value));
    const setCookies = response.headers.getSetCookie?.() ?? [];
    if (setCookies.length > 0) {
      headers.delete("set-cookie");
      for (const cookie of setCookies) headers.append("set-cookie", cookie);
    }
    finalize(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/**
 * Wrap a route method outermost. The handler is invoked exactly once (no request or
 * body reads, authentication, retries or error remapping) and its response is
 * finalized before it leaves the route.
 */
export function withPrivateApiResponse<A extends unknown[]>(
  handler: (...args: A) => Response | Promise<Response>,
): (...args: A) => Promise<Response> {
  return async (...args: A): Promise<Response> =>
    applyPrivateApiCache(await withSessionValidationMemo(async () => handler(...args)));
}

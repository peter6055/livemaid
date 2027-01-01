/**
 * Cached OIDC discovery for exactly one configured issuer (#241).
 *
 * Auth.js fetches the OIDC discovery document on both the sign-in redirect and the callback.
 * This factory caches only the bodyless public GET at the issuer's single canonical discovery
 * URL for five minutes. Every other provider request (token, userinfo, authenticated/bodyful
 * requests, near-miss paths) delegates straight to `fetch` and can neither read nor populate
 * the cache.
 */
const WELL_KNOWN = ".well-known/openid-configuration";
const TTL_MS = 5 * 60 * 1000;

type CachedDiscovery = {
  body: string;
  headers: Array<[string, string]>;
  status: number;
  fetchedAt: number;
};

// Module-level so entries survive config recreation. Keyed by the exact canonical URL.
const cache = new Map<string, CachedDiscovery>();
// Monotonic per-URL request generation: only the latest-started eligible attempt may publish.
const generations = new Map<string, number>();
// One in-flight eligible fetch per cache key: concurrent callers await the owner's published
// entry (or a null failure, then fetch themselves) instead of duplicating the upstream fetch.
const inflight = new Map<string, Promise<CachedDiscovery | null>>();

function replaceDoubleSlash(pathname: string): string {
  return pathname.includes("//") ? pathname.replace("//", "/") : pathname;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * The installed oauth4webapi derivation: copy the issuer URL and append the well-known path,
 * preserving subpaths and removing one leading double slash.
 */
export function canonicalDiscoveryUrl(issuer: string): string {
  const url = new URL(issuer);
  if (url.username || url.password) throw new TypeError("OIDC issuer must not carry credentials");
  if (url.search) throw new TypeError("OIDC issuer must not carry a query");
  if (url.hash) throw new TypeError("OIDC issuer must not carry a fragment");
  if (url.protocol !== "https:") {
    const loopbackDev = process.env.NODE_ENV !== "production" && isLoopback(url.hostname);
    if (url.protocol !== "http:" || !loopbackDev) {
      throw new TypeError("OIDC issuer must use HTTPS");
    }
  }
  url.pathname = replaceDoubleSlash(`${url.pathname}/${WELL_KNOWN}`);
  return url.href;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

type EffectiveRequest = {
  url: string;
  method: string;
  headers: Headers;
  hasBody: boolean;
  signal: AbortSignal | null;
};

/** RequestInit overrides win over the Request; URL/string inputs default to a bodyless GET. */
function effectiveRequest(input: RequestInfo | URL, init?: RequestInit): EffectiveRequest {
  const isRequest = typeof input === "object" && !(input instanceof URL);
  const request = isRequest ? (input as Request) : undefined;
  const method = init?.method ?? request?.method ?? "GET";
  const headers =
    init?.headers !== undefined
      ? new Headers(init.headers)
      : request
        ? new Headers(request.headers)
        : new Headers();
  const hasBody =
    init?.body !== undefined && init.body !== null ? true : request ? request.body !== null : false;
  const signal = init?.signal ?? request?.signal ?? null;
  return { url: requestUrl(input), method, headers, hasBody, signal };
}

function ineligible(request: EffectiveRequest, canonicalUrl: string): boolean {
  if (request.url !== canonicalUrl) return true;
  if (request.method.toUpperCase() !== "GET") return true;
  if (request.hasBody) return true;
  if (request.headers.has("authorization")) return true;
  if (request.headers.has("cookie")) return true;
  return false;
}

function validEndpoint(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" && process.env.NODE_ENV !== "production" && isLoopback(url.hostname)
    );
  } catch {
    return false;
  }
}

function isMetadata(value: unknown, issuer: string): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (body.issuer !== issuer) return false;
  return (
    validEndpoint(body.authorization_endpoint) &&
    validEndpoint(body.token_endpoint) &&
    validEndpoint(body.userinfo_endpoint) &&
    validEndpoint(body.jwks_uri)
  );
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  return value.split(";")[0].trim().toLowerCase() === "application/json";
}

function fromCache(entry: CachedDiscovery): Response {
  return new Response(entry.body, { status: entry.status, headers: entry.headers });
}

function abortReason(signal: AbortSignal): unknown {
  const reason = (signal as { reason?: unknown }).reason;
  if (reason !== undefined) return reason;
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
}

/** Wait for the owner's entry, but stop waiting (with this caller's own abort) if signalled. */
function awaitInflight(
  entry: Promise<CachedDiscovery | null>,
  signal: AbortSignal | null,
): Promise<CachedDiscovery | null> {
  if (!signal) return entry;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    entry.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Create the cache-aware fetch for one immutable configured issuer. The issuer is captured here,
 * never taken from a callback or request.
 */
export function createDiscoveryFetch(issuer: string): typeof fetch {
  const canonicalUrl = canonicalDiscoveryUrl(issuer);
  const configuredIssuer = issuer;
  // Exact issuer+canonical URL: a canonicalization-equivalent issuer string cannot read another
  // binding's entry, so rebinding still fails closed in the identity resolver.
  const cacheKey = `${configuredIssuer}\0${canonicalUrl}`;

  return async (input, init) => {
    const request = effectiveRequest(input, init);
    // Near matches, non-GET, bodyful, authenticated and cookie-bearing requests are not ours:
    // delegate unchanged and never inspect, populate or evict the cache.
    if (ineligible(request, canonicalUrl)) return fetch(input, init);

    // Loop: a coalesced waiter whose owner failed (null entry) retries as the next owner.
    for (;;) {
      const now = Date.now();
      const cached = cache.get(cacheKey);
      if (cached) {
        const age = now - cached.fetchedAt;
        if (age >= 0 && age < TTL_MS) return fromCache(cached);
        // Expired or clock-rewound data must not be served or revived.
        cache.delete(cacheKey);
      }

      const pending = inflight.get(cacheKey);
      if (pending) {
        // Coalesced waiter: never fetch, publish or bump the generation. Its own signal
        // still controls how long it waits. A failed owner (null) falls through to the
        // loop so this caller makes its own fetch with its own signal semantics.
        const entry = await awaitInflight(pending, request.signal);
        if (entry) {
          const age = Date.now() - entry.fetchedAt;
          if (age >= 0 && age < TTL_MS) return fromCache(entry);
        }
        continue;
      }

      // Fetch owner (unchanged semantics): this caller alone fetches, validates and may
      // publish. The newest-started attempt alone may publish, so a late success cannot
      // overwrite a newer refresh or failure.
      const generation = (generations.get(cacheKey) ?? 0) + 1;
      generations.set(cacheKey, generation);

      let settle!: (entry: CachedDiscovery | null) => void;
      const entryPromise = new Promise<CachedDiscovery | null>((resolve) => {
        settle = resolve;
      });
      inflight.set(cacheKey, entryPromise);
      let published: CachedDiscovery | null = null;
      try {
        const response = await fetch(input, init);
        if (response.status !== 200 || response.redirected) return response;
        if (!isJsonContentType(response.headers.get("content-type"))) return response;
        if (response.headers.has("set-cookie")) return response;

        let body: string;
        let parsed: unknown;
        try {
          body = await response.clone().text();
          parsed = JSON.parse(body);
        } catch {
          return response;
        }
        if (!isMetadata(parsed, configuredIssuer)) return response;

        if (generations.get(cacheKey) !== generation) return response;

        // Timestamp only after the whole document validated, so TTL starts at completion.
        published = {
          body,
          headers: [...response.headers],
          status: response.status,
          fetchedAt: Date.now(),
        };
        cache.set(cacheKey, published);
        return response;
      } finally {
        // Waiters get the published entry, or null on any failure/rejection, and fall
        // through to their own fetch. The owner itself still returns/throws as before.
        settle(published);
        if (inflight.get(cacheKey) === entryPromise) inflight.delete(cacheKey);
      }
    }
  };
}

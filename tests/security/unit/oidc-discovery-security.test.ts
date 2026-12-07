// ID-30: the OIDC discovery cache must be scoped to the exact discovery URL,
// respect its TTL, and never let a non-discovery (token/userinfo) response be
// replayed as discovery data.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalDiscoveryUrl, createDiscoveryFetch } from "@/lib/auth/oidcDiscovery";

const discoveryUrl = (issuer: string) => canonicalDiscoveryUrl(issuer);

function metadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    jwks_uri: `${issuer}/jwks`,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createDiscoveryFetch (ID-30)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("caches one discovery document per exact URL for the 5 minute TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const issuer = `https://ttl-${Date.now()}.example.test`;
    const url = discoveryUrl(issuer);
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(metadata(issuer))));

    const first = await createDiscoveryFetch(issuer)(url);
    const second = await createDiscoveryFetch(issuer)(url);
    expect(await first.json()).toEqual(metadata(issuer));
    expect(await second.json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    await createDiscoveryFetch(issuer)(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps two issuers' discovery documents isolated", async () => {
    const issuerA = "https://isolation-a.example.test";
    const issuerB = "https://isolation-b.example.test";
    fetchMock.mockImplementation((input: string) =>
      Promise.resolve(jsonResponse(metadata(input.startsWith(issuerA) ? issuerA : issuerB))),
    );

    const a1 = await createDiscoveryFetch(issuerA)(discoveryUrl(issuerA));
    const b1 = await createDiscoveryFetch(issuerB)(discoveryUrl(issuerB));
    const a2 = await createDiscoveryFetch(issuerA)(discoveryUrl(issuerA));

    expect(await a1.json()).toEqual(metadata(issuerA));
    expect(await b1.json()).toEqual(metadata(issuerB));
    expect(await a2.json()).toEqual(metadata(issuerA));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never caches non-discovery provider requests", async () => {
    const issuer = "https://issuer.example.test";
    const tokenUrl = `${issuer}/token`;
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ access_token: "t" })));

    await createDiscoveryFetch(issuer)(tokenUrl);
    await createDiscoveryFetch(issuer)(tokenUrl);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed discovery response", async () => {
    const issuer = "https://failed-discovery.example.test";
    fetchMock
      .mockImplementationOnce(() => Promise.resolve(jsonResponse({ error: "unavailable" }, 503)))
      .mockImplementationOnce(() => Promise.resolve(jsonResponse(metadata(issuer))));

    const fetchDiscovery = createDiscoveryFetch(issuer);
    const failed = await fetchDiscovery(discoveryUrl(issuer));
    const recovered = await fetchDiscovery(discoveryUrl(issuer));

    expect(failed.status).toBe(503);
    expect(await recovered.json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats only the exact discovery path as cacheable, not a token URL that contains it", async () => {
    // A token endpoint URL can legitimately carry the discovery path as a query
    // value or path segment. Its response shape is not a discovery document, so
    // caching it would serve token data to the next discovery lookup.
    const issuer = "https://issuer.example.test";
    const tokenUrl = `${issuer}/token?next=/.well-known/openid-configuration`;
    fetchMock
      .mockImplementationOnce(() => Promise.resolve(jsonResponse({ access_token: "token-1" })))
      .mockImplementationOnce(() => Promise.resolve(jsonResponse({ access_token: "token-2" })));

    const fetchDiscovery = createDiscoveryFetch(issuer);
    await fetchDiscovery(tokenUrl);
    await fetchDiscovery(tokenUrl);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

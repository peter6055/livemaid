// #241 discovery cache contract: only the exact bodyless public GET for the configured issuer
// is cacheable, only validated 200 JSON metadata is reusable, and the 5 minute TTL is exact.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalDiscoveryUrl, createDiscoveryFetch } from "@/lib/auth/oidcDiscovery";

function metadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    jwks_uri: `${issuer}/jwks`,
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

let counter = 0;
function nextIssuer(label: string): string {
  counter += 1;
  return `https://${label}-${counter}.example.test`;
}

describe("createDiscoveryFetch eligibility", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("caches string, URL and Request GETs at the exact configured URL", async () => {
    const issuer = nextIssuer("eligible");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    await fetchDiscovery(new URL(url));
    await fetchDiscovery(new Request(url));
    await fetchDiscovery(new Request(url), { method: "GET" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["POST", { method: "POST" }],
    ["HEAD", { method: "HEAD" }],
    ["authorization", { headers: { Authorization: "Bearer secret" } }],
    ["empty authorization", { headers: { Authorization: "" } }],
    ["cookie", { headers: { Cookie: "a=b" } }],
    ["body", { method: "GET", body: "" }],
  ])("bypasses a %s request unchanged and never pollutes the cache", async (_name, init) => {
    const issuer = nextIssuer("bypass");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url, init as RequestInit);
    await fetchDiscovery(url, init as RequestInit);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]).toBe(init);

    // A later canonical GET still goes upstream: bypass responses are not cache entries.
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["query", (url: string) => `${url}?x=1`],
    ["fragment", (url: string) => `${url}#x`],
    ["near-match path", (url: string) => `${url}/extra`],
    ["token containing discovery", (issuer: string) => `${issuer}/token?next=/.well-known`],
  ])("bypasses a %s URL", async (_name, build) => {
    const issuer = nextIssuer("near");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const target = build(_name === "token containing discovery" ? issuer : url);
    await fetchDiscovery(target);
    await fetchDiscovery(target);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache a Request carrying a body even when overridden to GET", async () => {
    const issuer = nextIssuer("request-body");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const request = new Request(url, { method: "POST", body: "payload" });
    const fetchDiscovery = createDiscoveryFetch(issuer);

    // Body detection bypasses the cache; the delegate is called (and fails/behaves natively)
    // twice rather than serving one cached entry.
    await fetchDiscovery(request, { method: "GET" });
    await fetchDiscovery(request, { method: "GET" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("createDiscoveryFetch validation and TTL", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("accepts and caches HTTPS endpoints", async () => {
    const issuer = nextIssuer("https-endpoints");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri"])(
    "rejects a plain-HTTP %s in production, even on loopback",
    async (field) => {
      vi.stubEnv("NODE_ENV", "production");
      const issuer = nextIssuer("prod-http-endpoint");
      const url = canonicalDiscoveryUrl(issuer);
      fetchMock
        .mockImplementationOnce(async () =>
          json({ ...metadata(issuer), [field]: "http://localhost:8080/endpoint" }),
        )
        .mockImplementation(async () => json(metadata(issuer)));
      const fetchDiscovery = createDiscoveryFetch(issuer);

      await fetchDiscovery(url);
      const recovered = await fetchDiscovery(url);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(await recovered.json()).toEqual(metadata(issuer));
    },
  );

  it("accepts and caches plain-HTTP loopback endpoints outside production", async () => {
    vi.stubEnv("NODE_ENV", "test");
    counter += 1;
    const issuer = `http://localhost:${4000 + counter}`;
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects plain-HTTP non-loopback endpoints outside production", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const issuer = nextIssuer("dev-remote-http");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock
      .mockImplementationOnce(async () =>
        json({ ...metadata(issuer), token_endpoint: "http://idp.example.test/token" }),
      )
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    const recovered = await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await recovered.json()).toEqual(metadata(issuer));
  });

  it.each([
    ["204", () => new Response(null, { status: 204 })],
    ["3xx", () => new Response(null, { status: 302, headers: { location: "/x" } })],
    ["4xx", () => json({ error: "no" }, 404)],
    ["5xx", () => json({ error: "no" }, 500)],
    [
      "text content type",
      () => new Response("{}", { status: 200, headers: { "content-type": "text/plain" } }),
    ],
    [
      "invalid JSON",
      () => new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
    ],
    ["array body", () => json([])],
    ["null body", () => json(null)],
    [
      "wrong issuer",
      () =>
        json({ ...metadata("https://other.example.test"), issuer: "https://other.example.test" }),
    ],
    ["missing jwks", () => json({ ...metadata("ISSUER"), jwks_uri: undefined })],
    ["relative endpoint", () => json({ ...metadata("ISSUER"), token_endpoint: "/token" })],
    ["set-cookie", () => json(metadata("ISSUER"), 200, { "set-cookie": "a=b" })],
  ])("does not cache a %s discovery response", async (_name, build) => {
    const issuer = nextIssuer("invalid");
    const url = canonicalDiscoveryUrl(issuer);
    const invalid = build();
    // Make the "ISSUER" sentinel placeholders use the real issuer.
    if (invalid.headers.get("content-type")?.includes("json")) {
      const text = await invalid.clone().text();
      const body = text.replaceAll('"ISSUER"', JSON.stringify(issuer));
      fetchMock
        .mockImplementationOnce(() =>
          Promise.resolve(new Response(body, { status: invalid.status, headers: invalid.headers })),
        )
        .mockImplementationOnce(() => Promise.resolve(json(metadata(issuer))));
    } else {
      fetchMock
        .mockImplementationOnce(() => Promise.resolve(invalid))
        .mockImplementationOnce(() => Promise.resolve(json(metadata(issuer))));
    }
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    const recovered = await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await recovered.json()).toEqual(metadata(issuer));
  });

  it("uses the exact 5 minute TTL boundary and timestamps after validation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const issuer = nextIssuer("ttl");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    vi.advanceTimersByTime(299_999);
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not serve stale data after a failed refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const issuer = nextIssuer("stale");
    const url = canonicalDiscoveryUrl(issuer);
    fetchMock
      .mockImplementationOnce(async () => json(metadata(issuer)))
      .mockImplementationOnce(async () => json({ error: "down" }, 503))
      .mockImplementationOnce(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    vi.advanceTimersByTime(300_000);
    expect((await fetchDiscovery(url)).status).toBe(503);
    // Immediate retry goes upstream rather than reusing the failed/expired entry.
    expect(await (await fetchDiscovery(url)).json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("serves a coalesced waiter the in-flight owner's document", async () => {
    // Deviation from the former generation tests: overlapping eligible attempts can no
    // longer exist, because concurrent callers coalesce onto the owner's fetch instead of
    // starting a newer attempt that could publish over (or fail under) it.
    const issuer = nextIssuer("generation");
    const url = canonicalDiscoveryUrl(issuer);
    let resolveFirst!: (value: Response) => void;
    const ownerBody = { ...metadata(issuer), token_endpoint: `${issuer}/token-new` };
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
      .mockImplementation(async () => json(ownerBody));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const first = fetchDiscovery(url);
    const second = fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFirst(json(ownerBody));

    expect((await (await second).json()).token_endpoint).toBe(`${issuer}/token-new`);
    expect((await (await first).json()).token_endpoint).toBe(`${issuer}/token-new`);
    const third = await fetchDiscovery(url);
    expect((await third.json()).token_endpoint).toBe(`${issuer}/token-new`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("publishes a waiter's fallthrough success after an owner network failure", async () => {
    const issuer = nextIssuer("late-failure");
    const url = canonicalDiscoveryUrl(issuer);
    let rejectFirst!: (reason?: unknown) => void;
    fetchMock
      .mockImplementationOnce(
        () => new Promise<Response>((_resolve, reject) => (rejectFirst = reject)),
      )
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const first = fetchDiscovery(url);
    const second = fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const ownerAssertion = expect(first).rejects.toThrow("network down");
    rejectFirst(new TypeError("network down"));
    await ownerAssertion;

    // The coalesced waiter fell through to its own fetch and published the result.
    expect(await (await second).json()).toEqual(metadata(issuer));
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache a near-match URL even when its body is valid metadata", async () => {
    const issuer = nextIssuer("near-valid");
    const url = `${issuer}/token?next=/.well-known/openid-configuration`;
    fetchMock.mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    await fetchDiscovery(url);
    await fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent eligible requests into one upstream fetch", async () => {
    const issuer = nextIssuer("coalesce");
    const url = canonicalDiscoveryUrl(issuer);
    let resolveFetch!: (value: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFetch = resolve)))
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const first = fetchDiscovery(url);
    const second = fetchDiscovery(url);
    // The waiter must not start its own fetch while the owner's is in flight.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(json(metadata(issuer)));

    const [owner, waiter] = await Promise.all([first, second]);
    expect(owner.status).toBe(200);
    expect(await waiter.json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets a coalesced waiter fetch its own response when the owner fails validation", async () => {
    const issuer = nextIssuer("coalesce-invalid-owner");
    const url = canonicalDiscoveryUrl(issuer);
    let resolveFirst!: (value: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const first = fetchDiscovery(url);
    const second = fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFirst(json({ error: "no" }, 500));

    const [owner, waiter] = await Promise.all([first, second]);
    expect(owner.status).toBe(500);
    expect(await waiter.json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not propagate an owner network rejection to a coalesced waiter", async () => {
    const issuer = nextIssuer("coalesce-owner-reject");
    const url = canonicalDiscoveryUrl(issuer);
    let rejectFirst!: (reason?: unknown) => void;
    fetchMock
      .mockImplementationOnce(
        () => new Promise<Response>((_resolve, reject) => (rejectFirst = reject)),
      )
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);

    const first = fetchDiscovery(url);
    const second = fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const ownerAssertion = expect(first).rejects.toThrow("network down");
    rejectFirst(new TypeError("network down"));
    await ownerAssertion;

    expect(await (await second).json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects only the aborted coalesced waiter and leaves the owner and other waiters unaffected", async () => {
    const issuer = nextIssuer("coalesce-abort");
    const url = canonicalDiscoveryUrl(issuer);
    let resolveFetch!: (value: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFetch = resolve)))
      .mockImplementation(async () => json(metadata(issuer)));
    const fetchDiscovery = createDiscoveryFetch(issuer);
    const controller = new AbortController();

    const owner = fetchDiscovery(url);
    const aborted = fetchDiscovery(url, { signal: controller.signal });
    const waiter = fetchDiscovery(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controller.abort();
    const abortError: unknown = await aborted.catch((error: unknown) => error);
    expect((abortError as { name?: unknown }).name).toBe("AbortError");

    resolveFetch(json(metadata(issuer)));
    expect((await owner).status).toBe(200);
    expect(await (await waiter).json()).toEqual(metadata(issuer));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  API_VARY_COOKIE,
  PRIVATE_API_CACHE_CONTROL,
  applyPrivateApiCache,
  mergeVaryCookie,
  withPrivateApiResponse,
} from "@/lib/security/apiCache";

function responseWithHeaders(
  headers: Record<string, string | string[]>,
  status = 200,
  body: string | null = "body",
): Response {
  const head = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) head.append(name, item);
  }
  return new Response(body, { status, headers: head });
}

function expectPrivate(out: Response): void {
  expect(out.headers.get("cache-control")).toBe(PRIVATE_API_CACHE_CONTROL);
  expect(out.headers.get("cache-control")).toBe("private, no-store, max-age=0");
  expect(out.headers.get("vary")?.toLowerCase()).toContain("cookie");
  expect(out.headers.get("etag")).toBeNull();
  expect(out.headers.get("last-modified")).toBeNull();
}

describe("private cache finalization preserves response semantics", () => {
  it("sets the exact policy and removes private validators", () => {
    const out = applyPrivateApiCache(
      responseWithHeaders({
        "cache-control": "public, max-age=60",
        etag: '"private-validator"',
        "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT",
        "content-type": "application/json",
        location: "/elsewhere",
      }),
    );
    expectPrivate(out);
    expect(out.headers.get("content-type")).toBe("application/json");
    expect(out.headers.get("location")).toBe("/elsewhere");
    expect(out.status).toBe(200);
    expect(out.headers.get("vary")).toBe(API_VARY_COOKIE);
  });

  it("preserves status, statusText, body stream and empty 204/304 semantics", async () => {
    const created = applyPrivateApiCache(
      new Response("created", { status: 201, statusText: "Created" }),
    );
    expect(created.status).toBe(201);
    expect(created.statusText).toBe("Created");
    expect(await created.text()).toBe("created");

    const empty204 = applyPrivateApiCache(new Response(null, { status: 204 }));
    expect(empty204.status).toBe(204);
    expect(empty204.body).toBeNull();
    expectPrivate(empty204);

    const notModified = applyPrivateApiCache(
      new Response(null, { status: 304, headers: { etag: '"x"' } }),
    );
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeNull();
    expectPrivate(notModified);
  });

  it("rebuilds an immutable native redirect and keeps Location and status", () => {
    const redirect = Response.redirect("https://example.test/after-signin", 307);
    expect(() => redirect.headers.set("x-not-mutable", "1")).toThrow();
    const out = applyPrivateApiCache(redirect);
    expect(out).not.toBe(redirect);
    expect(out.status).toBe(307);
    expect(out.headers.get("location")).toBe("https://example.test/after-signin");
    expectPrivate(out);
  });

  it("keeps separate Set-Cookie values including Expires commas", () => {
    const expiring =
      "sid=abc; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; SameSite=Lax";
    const other = "theme=dark; Path=/livemaid; Expires=Thu, 22 Oct 2015 07:28:00 GMT";
    const out = applyPrivateApiCache(
      responseWithHeaders({ "set-cookie": [expiring, other], "content-type": "text/plain" }),
    );
    expectPrivate(out);
    expect(out.headers.getSetCookie()).toEqual([expiring, other]);
  });

  it("keeps Auth.js protocol and continuation headers", () => {
    const out = applyPrivateApiCache(
      responseWithHeaders({
        pragma: "no-cache",
        expires: "0",
        allow: "GET, POST",
        "retry-after": "30",
        "x-livemaid-next-after": "diagram-2",
      }),
    );
    expectPrivate(out);
    expect(out.headers.get("pragma")).toBe("no-cache");
    expect(out.headers.get("expires")).toBe("0");
    expect(out.headers.get("allow")).toBe("GET, POST");
    expect(out.headers.get("retry-after")).toBe("30");
    expect(out.headers.get("x-livemaid-next-after")).toBe("diagram-2");
  });
});

describe("Vary Cookie merges without losing existing selectors", () => {
  it("adds Cookie when Vary is absent", () => {
    const headers = new Headers();
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("Cookie");
  });

  it("preserves spelling and order and appends once", () => {
    const headers = new Headers({ vary: "Accept-Encoding,  origin" });
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("Accept-Encoding, origin, Cookie");
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("Accept-Encoding, origin, Cookie");
  });

  it("deduplicates case-insensitively and idempotently", () => {
    const headers = new Headers({ vary: "Cookie, cookie , ACCEPT-ENCODING, Cookie" });
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("Cookie, ACCEPT-ENCODING");
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("Cookie, ACCEPT-ENCODING");
  });

  it("never replaces or extends a dominant wildcard", () => {
    const headers = new Headers({ vary: "*" });
    mergeVaryCookie(headers);
    expect(headers.get("vary")).toBe("*");

    const mixed = new Headers({ vary: "Accept-Encoding, *" });
    mergeVaryCookie(mixed);
    expect(mixed.get("vary")).toContain("*");
    expect(mixed.get("vary")?.toLowerCase()).not.toContain("cookie");
  });
});

describe("withPrivateApiResponse invokes and finalizes exactly once", () => {
  it("passes arguments through and finalizes the single response", async () => {
    const handler = vi.fn(async (id: string, count: number) => {
      expect(id).toBe("diagram-1");
      expect(count).toBe(2);
      return new Response("ok", { status: 202 });
    });
    const wrapped = withPrivateApiResponse(handler);
    const out = await wrapped("diagram-1", 2);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(out.status).toBe(202);
    expect(await out.text()).toBe("ok");
    expectPrivate(out);
  });

  it("propagates handler errors without a second invocation", async () => {
    const handler = vi.fn(async () => {
      throw new Error("route failed");
    });
    const wrapped = withPrivateApiResponse(handler);
    await expect(wrapped()).rejects.toThrow("route failed");
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

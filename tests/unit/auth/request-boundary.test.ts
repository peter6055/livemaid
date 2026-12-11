import { afterEach, describe, expect, it, vi } from "vitest";
import { assertTrustedMutationOrigin, MutationOriginError } from "@/lib/auth/requestBoundary";

const APP = "https://app.example.com:8443";

function mutation(headers: Array<[string, string]> = [], method = "POST", body?: string): Request {
  return new Request("http://internal.invalid/api/diagrams", {
    method,
    headers,
    body,
  });
}

function deny(headers: Array<[string, string]> = [], method = "POST"): MutationOriginError {
  try {
    assertTrustedMutationOrigin(mutation(headers, method));
  } catch (error) {
    if (error instanceof MutationOriginError) return error;
    throw error;
  }
  throw new Error("expected a MutationOriginError");
}

function configure(baseUrl: string | undefined): void {
  if (baseUrl === undefined) vi.stubEnv("BASE_URL", undefined);
  else vi.stubEnv("BASE_URL", baseUrl);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("canonical origin and metadata validation", () => {
  it("accepts the exact BASE_URL origin including a configured app pathname", () => {
    const cases: Array<[string, string]> = [
      ["https://app.example.com:8443", "https://app.example.com:8443"],
      ["https://app.example.com", "https://app.example.com"],
      ["https://app.example.com/livemaid/", "https://app.example.com"],
      ["http://localhost:3000", "http://localhost:3000"],
      ["http://localhost:3000/app", "http://localhost:3000"],
      // URL serialization drops an explicit default port; the raw header must match that form.
      ["https://app.example.com:443", "https://app.example.com"],
      ["http://app.example.com:80/", "http://app.example.com"],
      ["http://[::1]:8080", "http://[::1]:8080"],
      ["http://127.0.0.1:4173", "http://127.0.0.1:4173"],
    ];
    for (const [baseUrl, origin] of cases) {
      configure(baseUrl);
      expect(
        () => assertTrustedMutationOrigin(mutation([["origin", origin]])),
        `${baseUrl} must accept ${origin}`,
      ).not.toThrow();
    }
  });

  it("permits only absent or exact same-origin Sec-Fetch-Site", () => {
    configure(APP);
    expect(() => assertTrustedMutationOrigin(mutation([["origin", APP]]))).not.toThrow();
    expect(() =>
      assertTrustedMutationOrigin(
        mutation([
          ["origin", APP],
          ["sec-fetch-site", "same-origin"],
        ]),
      ),
    ).not.toThrow();

    for (const site of ["same-site", "cross-site", "none", "", "SAME-ORIGIN", "unknown"]) {
      const error = deny([
        ["origin", APP],
        ["sec-fetch-site", site],
      ]);
      expect(error.status, site).toBe(403);
      expect(error.reason, site).toBe("untrusted_origin");
    }
  });

  it("rejects duplicate Origin and duplicate Sec-Fetch-Site instead of combining them", () => {
    configure(APP);
    expect(
      deny([
        ["origin", APP],
        ["origin", APP],
      ]).status,
    ).toBe(403);
    expect(
      deny([
        ["origin", `https://evil.example`],
        ["origin", APP],
      ]).status,
    ).toBe(403);
    expect(
      deny([
        ["origin", APP],
        ["sec-fetch-site", "same-origin"],
        ["sec-fetch-site", "same-origin"],
      ]).status,
    ).toBe(403);
  });

  it("rejects missing, null, empty, aliased and non-canonical Origin values", () => {
    configure(APP);
    const rejected: Array<Array<[string, string]>> = [
      [],
      [["origin", "null"]],
      [["origin", ""]],
      [["origin", "https://app.example.com"]],
      [["origin", "https://app.example.com:8443/"]],
      [["origin", "https://app.example.com:8443/app"]],
      [["origin", "https://app.example.com:8443?x=1"]],
      [["origin", "https://app.example.com:8443#frag"]],
      [["origin", "http://app.example.com:8443"]],
      [["origin", "https://app.example.com:9443"]],
      [["origin", "https://APP.EXAMPLE.COM:8443"]],
      [["origin", "https://app.example.com.evil.test:8443"]],
      [["origin", "https://user:pass@app.example.com:8443"]],
      [["origin", "https://app.example.com:8443, https://evil.example"]],
      [["origin", "https://evil.example, https://app.example.com:8443"]],
    ];
    for (const headers of rejected) {
      const error = deny(headers);
      expect(error.status, JSON.stringify(headers)).toBe(403);
      expect(error.message).toBe("Untrusted mutation origin");
      expect(error.reason).toBe("untrusted_origin");
    }
  });

  it("never substitutes localhost and 127.0.0.1 or a request-url origin", () => {
    configure("http://localhost:3000");
    // The request URL is deliberately a different internal origin; only BASE_URL counts.
    expect(deny([["origin", "http://127.0.0.1:3000"]]).status).toBe(403);
    expect(deny([["origin", "http://internal.invalid"]]).status).toBe(403);
  });
});

describe("configuration failure is 503", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["blank", "   "],
    ["relative", "/livemaid"],
    ["malformed", "https://"],
    ["other scheme", "ftp://app.example.com"],
    ["credentials", "https://user:pass@app.example.com"],
    ["query", "https://app.example.com/?a=1"],
    ["fragment", "https://app.example.com/#frag"],
  ])("fails closed for %s BASE_URL", (_label, baseUrl) => {
    configure(baseUrl);
    const error = deny([["origin", APP]]);
    expect(error.status).toBe(503);
    expect(error.reason).toBe("origin_configuration_unavailable");
    expect(error.message).toBe("Mutation origin configuration unavailable");
  });

  it("requires HTTPS for a production workspace", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WORKSPACES_ENABLED", "true");
    configure("http://app.example.com");
    expect(deny([["origin", "http://app.example.com"]]).status).toBe(503);

    configure("https://app.example.com");
    expect(() =>
      assertTrustedMutationOrigin(mutation([["origin", "https://app.example.com"]])),
    ).not.toThrow();
  });

  it("does not require HTTPS for the isolated non-production harness", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("WORKSPACES_ENABLED", "true");
    configure("http://127.0.0.1:4173");
    expect(() =>
      assertTrustedMutationOrigin(mutation([["origin", "http://127.0.0.1:4173"]])),
    ).not.toThrow();
  });
});

describe("safe methods do not consume bodies", () => {
  it.each(["GET", "HEAD", "OPTIONS"])("bypasses %s without configuration or Origin", (method) => {
    configure(undefined);
    expect(() => assertTrustedMutationOrigin(mutation([], method))).not.toThrow();
  });

  it("leaves a mutation body unread", async () => {
    configure(APP);
    const request = mutation([["origin", APP]], "POST", JSON.stringify({ name: "x" }));
    assertTrustedMutationOrigin(request);
    expect(request.bodyUsed).toBe(false);
    expect(await request.text()).toBe(JSON.stringify({ name: "x" }));
  });

  it("does not treat an unsupported verb as a mutation", () => {
    configure(undefined);
    expect(() =>
      assertTrustedMutationOrigin({ method: "TRACE", headers: new Headers() } as Request),
    ).not.toThrow();
  });
});

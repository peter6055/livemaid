import { describe, expect, it } from "vitest";

// main() in railway-deploy-pr.mjs is guarded by an import.meta.url check,
// so importing it here is side-effect-free.
const { resolvePrBaseUrl, parseDomainList } =
  (await import("../../../scripts/railway-deploy-pr.mjs")) as {
    resolvePrBaseUrl: (input: {
      serviceName: string;
      environmentName: string;
      domain?: string;
    }) => string;
    parseDomainList: (jsonText: string) => string | undefined;
  };

describe("resolvePrBaseUrl", () => {
  it("falls back to the deterministic Railway pattern without a domain", () => {
    expect(resolvePrBaseUrl({ serviceName: "livemaid", environmentName: "livemaid-pr-158" })).toBe(
      "https://livemaid-livemaid-pr-158.up.railway.app",
    );
  });

  it("falls back to the pattern when the domain is blank", () => {
    expect(
      resolvePrBaseUrl({ serviceName: "livemaid", environmentName: "pr-158", domain: "  " }),
    ).toBe("https://livemaid-pr-158.up.railway.app");
  });

  it("prefers an explicit domain over the pattern", () => {
    expect(
      resolvePrBaseUrl({
        serviceName: "livemaid",
        environmentName: "livemaid-pr-158",
        domain: "preview.example.com",
      }),
    ).toBe("https://preview.example.com");
  });

  it("normalizes a domain with protocol and trailing slash", () => {
    expect(
      resolvePrBaseUrl({
        serviceName: "livemaid",
        environmentName: "livemaid-pr-158",
        domain: "https://preview.example.com/",
      }),
    ).toBe("https://preview.example.com");
  });
});

describe("parseDomainList", () => {
  it("parses the { domains: [{ domain }] } shape", () => {
    const json = JSON.stringify({
      domains: [{ id: "1", domain: "livemaid-livemaid-pr-158.up.railway.app", type: "service" }],
    });
    expect(parseDomainList(json)).toBe("livemaid-livemaid-pr-158.up.railway.app");
  });

  it("parses a bare array of { domain } objects", () => {
    expect(parseDomainList(JSON.stringify([{ domain: "a.up.railway.app" }]))).toBe(
      "a.up.railway.app",
    );
  });

  it("skips entries without a usable domain", () => {
    const json = JSON.stringify({ domains: [{}, { domain: "" }, { domain: "b.example.com" }] });
    expect(parseDomainList(json)).toBe("b.example.com");
  });

  it("returns undefined for empty input", () => {
    expect(parseDomainList("")).toBeUndefined();
    expect(parseDomainList(JSON.stringify([]))).toBeUndefined();
    expect(parseDomainList(JSON.stringify({ domains: [] }))).toBeUndefined();
  });

  it("returns undefined for garbage instead of throwing", () => {
    expect(parseDomainList("not json")).toBeUndefined();
    expect(parseDomainList(JSON.stringify({ unexpected: true }))).toBeUndefined();
  });
});

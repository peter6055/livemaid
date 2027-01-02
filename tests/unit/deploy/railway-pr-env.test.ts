import { describe, expect, it, vi } from "vitest";

// main() in railway-deploy-pr.mjs is guarded by an import.meta.url check,
// so importing it here is side-effect-free.
type EnvNode = { id: string; name: string };
const {
  resolvePrBaseUrl,
  parseDomainList,
  prEnvironmentCandidates,
  pickEnvironment,
  ensurePrEnvironment,
  gql,
} = (await import("../../../scripts/railway-deploy-pr.mjs")) as {
  resolvePrBaseUrl: (input: {
    serviceName: string;
    environmentName: string;
    domain?: string;
  }) => string;
  parseDomainList: (jsonText: string) => string | undefined;
  prEnvironmentCandidates: (prNumber: string | number) => string[];
  pickEnvironment: (environments: EnvNode[], candidates: string[]) => EnvNode | undefined;
  ensurePrEnvironment: (input: {
    tokenInfo?: unknown;
    projectId: string;
    prNumber: string | number;
    templateEnvironmentId?: string;
    listFn?: (tokenInfo: unknown, projectId: string) => Promise<EnvNode[]>;
    createFn?: (
      tokenInfo: unknown,
      input: { projectId: string; name: string; sourceEnvironmentId: string },
    ) => Promise<EnvNode>;
    delayFn?: (ms: number) => Promise<void>;
  }) => Promise<EnvNode>;
  gql: (
    tokenInfo: { token: string; isProject: boolean },
    query: string,
    variables: Record<string, unknown>,
    options?: {
      fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
      delayFn?: (ms: number) => Promise<void>;
    },
  ) => Promise<unknown>;
};

const { resolveTeardownTarget } = (await import("../../../scripts/railway-teardown-pr.mjs")) as {
  resolveTeardownTarget: (environments: EnvNode[], prNumber: string | number) => EnvNode | null;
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

describe("prEnvironmentCandidates", () => {
  it("lists the livemaid-prefixed name first, then the fallback name", () => {
    expect(prEnvironmentCandidates("42")).toEqual(["livemaid-pr-42", "pr-42"]);
    expect(prEnvironmentCandidates(42)).toEqual(["livemaid-pr-42", "pr-42"]);
  });
});

describe("pickEnvironment", () => {
  it("prefers livemaid-pr-<n> over pr-<n> when both exist", () => {
    const environments = [
      { id: "2", name: "pr-42" },
      { id: "1", name: "livemaid-pr-42" },
    ];
    expect(pickEnvironment(environments, prEnvironmentCandidates("42"))).toEqual({
      id: "1",
      name: "livemaid-pr-42",
    });
  });

  it("returns pr-<n> when only the fallback exists", () => {
    const environments = [{ id: "2", name: "pr-42" }];
    expect(pickEnvironment(environments, prEnvironmentCandidates("42"))).toEqual({
      id: "2",
      name: "pr-42",
    });
  });

  it("returns undefined when neither candidate exists", () => {
    expect(
      pickEnvironment([{ id: "3", name: "production" }], prEnvironmentCandidates("42")),
    ).toBeUndefined();
  });
});

describe("ensurePrEnvironment", () => {
  const tokenInfo = { token: "fake", isProject: false };

  it("returns an existing environment without creating one", async () => {
    const existing = { id: "env-1", name: "livemaid-pr-42" };
    const listFn = vi.fn(async () => [existing]);
    const createFn = vi.fn(async () => {
      throw new Error("create must not be called");
    });
    const result = await ensurePrEnvironment({
      tokenInfo,
      projectId: "project-1",
      prNumber: "42",
      templateEnvironmentId: "template-1",
      listFn,
      createFn,
      delayFn: async () => {},
    });
    expect(result).toEqual(existing);
    expect(createFn).not.toHaveBeenCalled();
  });

  it("creates livemaid-pr-<n> from the template when missing and returns it once listed", async () => {
    let environments: EnvNode[] = [];
    const listFn = vi.fn(async () => environments);
    const createFn = vi.fn(
      async (
        _tokenInfo: unknown,
        input: { projectId: string; name: string; sourceEnvironmentId: string },
      ) => {
        environments = [{ id: "env-new", name: input.name }];
        return environments[0];
      },
    );
    const result = await ensurePrEnvironment({
      tokenInfo,
      projectId: "project-1",
      prNumber: "42",
      templateEnvironmentId: "template-1",
      listFn,
      createFn,
      delayFn: async () => {},
    });
    expect(createFn).toHaveBeenCalledTimes(1);
    expect(createFn).toHaveBeenCalledWith(
      tokenInfo,
      expect.objectContaining({
        projectId: "project-1",
        name: "livemaid-pr-42",
        sourceEnvironmentId: "template-1",
      }),
    );
    expect(result).toEqual({ id: "env-new", name: "livemaid-pr-42" });
  });

  it("throws naming RAILWAY_TEMPLATE_ENV_ID when missing and no template id is given", async () => {
    const listFn = vi.fn(async () => [] as EnvNode[]);
    const createFn = vi.fn(async () => ({ id: "env-new", name: "livemaid-pr-42" }));
    await expect(
      ensurePrEnvironment({
        tokenInfo,
        projectId: "project-1",
        prNumber: "42",
        listFn,
        createFn,
        delayFn: async () => {},
      }),
    ).rejects.toThrow(/RAILWAY_TEMPLATE_ENV_ID/);
    expect(createFn).not.toHaveBeenCalled();
  });
});

describe("resolveTeardownTarget", () => {
  it("returns the matching environment for the PR", () => {
    const environments = [
      { id: "2", name: "pr-42" },
      { id: "1", name: "livemaid-pr-42" },
    ];
    expect(resolveTeardownTarget(environments, "42")).toEqual({ id: "1", name: "livemaid-pr-42" });
  });

  it("returns null when no matching environment exists", () => {
    expect(resolveTeardownTarget([{ id: "3", name: "production" }], "42")).toBeNull();
  });
});

describe("gql", () => {
  const tokenInfo = { token: "fake", isProject: false };

  it("retries a Railway 429 and honors Retry-After", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("rate limited", { status: 429, headers: { "retry-after": "2" } }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }));
    const delayFn = vi.fn(async () => {});

    await expect(gql(tokenInfo, "{ ok }", {}, { fetchImpl, delayFn })).resolves.toEqual({
      ok: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(delayFn).toHaveBeenCalledWith(2000);
  });
});

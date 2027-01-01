import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as yaml from "js-yaml";

const ACCOUNT_ID = "66d530f2aca412f489e21b3fc30520fd";
const TEMPLATE_APP_ID = "2b7401e9-98f4-44a5-aca1-1d957706384c";
const TEAM_DOMAIN = "elogy.cloudflareaccess.com";
const CALLBACK = "https://livemaid-livemaid-pr-160.up.railway.app/api/auth/callback/oidc";

type App = Record<string, unknown>;
type FetchCall = { method: string; url: string; body?: App };
type Env = Record<string, string | undefined>;

type CloudflareModule = {
  cloudflareConfigFromEnv: (env?: Env) => {
    apiToken: string;
    accountId: string;
    templateAppId: string;
    teamDomain: string;
  } | null;
  normalizeTeamDomain: (value: string) => string;
  prAppName: (input: { serviceName: string; prNumber: string | number }) => string;
  oidcCallbackUrl: (baseUrl: string) => string;
  oidcIssuerUrl: (input: { teamDomain: string; clientId: string }) => string;
  oidcVariablesReady: (
    variables: unknown,
    expected: { issuer: string; clientId: string },
  ) => boolean;
  writableApplication: (app: App) => App;
  validateOidcSaasApp: (app: unknown, expectedAppId?: string) => App;
  listAccessApps: (input: {
    config: Record<string, unknown>;
    fetchImpl?: typeof fetch;
  }) => Promise<App[]>;
  deletePrOidcAppByName: (input: {
    config: Record<string, unknown>;
    name: string;
    fetchImpl?: typeof fetch;
  }) => Promise<number>;
  provisionPrOidc: (input: Record<string, unknown>) => Promise<{
    appName: string;
    clientId: string;
    issuer: string;
    action: "created" | "reused" | "recreated";
    updated?: boolean;
  }>;
};

type RailwayModule = {
  parseServiceVariables: (jsonText: string) => Record<string, string | null>;
  readServiceVariables: (input: Record<string, unknown>) => Record<string, string | null>;
  setServiceVariables: (input: Record<string, unknown>) => void;
};

const cf =
  (await import("../../../scripts/cloudflare-oidc-app.mjs")) as unknown as CloudflareModule;
const railway =
  (await import("../../../scripts/railway-deploy-pr.mjs")) as unknown as RailwayModule;

function config() {
  return {
    apiToken: "test-token",
    accountId: ACCOUNT_ID,
    templateAppId: TEMPLATE_APP_ID,
    teamDomain: TEAM_DOMAIN,
  };
}

function templateApp(overrides: App = {}): App {
  return {
    id: TEMPLATE_APP_ID,
    uid: TEMPLATE_APP_ID,
    aud: "template-aud",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    name: "Preprod / Livemaid",
    type: "saas",
    allowed_idps: ["idp-1"],
    session_duration: "24h",
    app_launcher_visible: false,
    policies: [
      { id: "policy-tester", precedence: 1, name: "allow_tester", decision: "allow" },
      { id: "policy-admin", precedence: 2, name: "allow_admin", decision: "allow" },
    ],
    saas_app: {
      auth_type: "oidc",
      client_id: "template-client-id",
      grant_types: ["authorization_code"],
      scopes: ["openid", "email", "profile", "groups"],
      group_filter_regex: "^team-.*$",
      allow_pkce_without_client_secret: false,
      redirect_uris: ["https://livemaid-livemaid-pr-158.up.railway.app/api/auth/callback/oidc"],
    },
    ...overrides,
  };
}

function prApp(overrides: App = {}): App {
  const base = templateApp({
    id: "app-160",
    name: "pr-160 / Livemaid",
    policies: undefined,
    saas_app: {
      auth_type: "oidc",
      client_id: "client-existing",
      grant_types: ["authorization_code"],
      scopes: ["openid", "email", "profile", "groups"],
      redirect_uris: [CALLBACK],
    },
  });
  return { ...base, ...overrides };
}

function jsonResponse(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: status < 400, result }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createCloudflareFake(options: { apps?: App[]; createStatus?: number } = {}) {
  let apps = structuredClone(options.apps ?? [templateApp()]);
  const calls: FetchCall[] = [];
  let createdCount = 0;

  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body ? (JSON.parse(String(init.body)) as App) : undefined;
    calls.push({ method, url: String(input), body });
    const headers = init.headers as Record<string, string> | undefined;
    if (headers?.authorization !== "Bearer test-token") {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    const base = `/client/v4/accounts/${ACCOUNT_ID}/access/apps`;
    if (!url.pathname.startsWith(base)) {
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    }
    const suffix = url.pathname.slice(base.length);
    if (method === "GET" && suffix === "") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const perPage = Number(url.searchParams.get("per_page") ?? "100");
      const start = (page - 1) * perPage;
      return jsonResponse(apps.slice(start, start + perPage));
    }
    if (method === "GET" && suffix.length > 1) {
      const app = apps.find((entry) => entry.id === suffix.slice(1));
      return app ? jsonResponse(app) : new Response("{}", { status: 404 });
    }
    if (method === "POST" && suffix === "") {
      if (options.createStatus) {
        return new Response(JSON.stringify({ success: false }), {
          status: options.createStatus,
        });
      }
      createdCount += 1;
      const saas = body?.saas_app as App;
      const created: App = {
        ...body,
        id: `app-created-${createdCount}`,
        uid: `app-created-${createdCount}`,
        aud: `aud-created-${createdCount}`,
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        saas_app: {
          ...saas,
          client_id: `client-created-${createdCount}`,
          client_secret: `secret-created-${createdCount}`,
        },
      };
      apps.push(created);
      return jsonResponse(created);
    }
    if (method === "PUT" && suffix.length > 1) {
      const id = suffix.slice(1);
      const index = apps.findIndex((entry) => entry.id === id);
      if (index === -1) return new Response("{}", { status: 404 });
      apps[index] = {
        ...apps[index],
        ...body,
        id,
        uid: apps[index].uid,
        aud: apps[index].aud,
        created_at: apps[index].created_at,
        updated_at: "2026-01-02T00:00:00Z",
      };
      return jsonResponse(apps[index]);
    }
    if (method === "DELETE" && suffix.length > 1) {
      const id = suffix.slice(1);
      apps = apps.filter((entry) => entry.id !== id);
      return jsonResponse({});
    }
    return new Response(JSON.stringify({ success: false }), { status: 400 });
  };

  return {
    fetchImpl: fetchImpl as typeof fetch,
    calls,
    get apps() {
      return apps;
    },
  };
}

describe("cloudflareConfigFromEnv", () => {
  it("skips when the API token is absent", () => {
    expect(
      cf.cloudflareConfigFromEnv({
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        CLOUDFLARE_OIDC_TEMPLATE_APP_ID: TEMPLATE_APP_ID,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      }),
    ).toBeNull();
  });

  it("requires the account, template app and team domain with the token", () => {
    expect(() => cf.cloudflareConfigFromEnv({ CLOUDFLARE_API_TOKEN: "token" })).toThrow(
      /CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(() =>
      cf.cloudflareConfigFromEnv({
        CLOUDFLARE_API_TOKEN: "token",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        CLOUDFLARE_OIDC_TEMPLATE_APP_ID: TEMPLATE_APP_ID,
      }),
    ).toThrow(/TEAM_DOMAIN/);
  });

  it("validates the account id", () => {
    expect(() =>
      cf.cloudflareConfigFromEnv({
        CLOUDFLARE_API_TOKEN: "token",
        CLOUDFLARE_ACCOUNT_ID: "not-an-account",
        CLOUDFLARE_OIDC_TEMPLATE_APP_ID: TEMPLATE_APP_ID,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      }),
    ).toThrow(/32-character/);
  });

  it("normalizes the team domain and trims values", () => {
    expect(
      cf.cloudflareConfigFromEnv({
        CLOUDFLARE_API_TOKEN: " token ",
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        CLOUDFLARE_OIDC_TEMPLATE_APP_ID: TEMPLATE_APP_ID,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: "https://Elogy.cloudflareaccess.com/",
      }),
    ).toEqual({
      apiToken: "token",
      accountId: ACCOUNT_ID,
      templateAppId: TEMPLATE_APP_ID,
      teamDomain: "elogy.cloudflareaccess.com",
    });
  });
});

describe("PR app naming and URLs", () => {
  it("names the Cloudflare app after the service and PR number", () => {
    expect(cf.prAppName({ serviceName: "livemaid", prNumber: "160" })).toBe("pr-160 / Livemaid");
    expect(cf.prAppName({ serviceName: "Livemaid", prNumber: 42 })).toBe("pr-42 / Livemaid");
    expect(() => cf.prAppName({ serviceName: "", prNumber: "160" })).toThrow(/serviceName/);
  });

  it("builds the OIDC callback URL from BASE_URL", () => {
    expect(cf.oidcCallbackUrl("https://livemaid-livemaid-pr-160.up.railway.app")).toBe(CALLBACK);
    expect(cf.oidcCallbackUrl("https://example.com/livemaid/")).toBe(
      "https://example.com/livemaid/api/auth/callback/oidc",
    );
    expect(() => cf.oidcCallbackUrl("not a url")).toThrow(/absolute URL/);
  });

  it("builds the issuer URL from the team domain and client id", () => {
    expect(cf.oidcIssuerUrl({ teamDomain: TEAM_DOMAIN, clientId: "client-123" })).toBe(
      "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-123",
    );
  });

  it("detects when Railway already holds matching OIDC variables", () => {
    const issuer = cf.oidcIssuerUrl({ teamDomain: TEAM_DOMAIN, clientId: "client-123" });
    expect(
      cf.oidcVariablesReady(
        {
          AUTH_OIDC_ISSUER: issuer,
          AUTH_OIDC_CLIENT_ID: "client-123",
          AUTH_OIDC_CLIENT_SECRET: "secret",
        },
        { issuer, clientId: "client-123" },
      ),
    ).toBe(true);
    expect(
      cf.oidcVariablesReady(
        { AUTH_OIDC_ISSUER: issuer, AUTH_OIDC_CLIENT_ID: "client-123" },
        { issuer, clientId: "client-123" },
      ),
    ).toBe(false);
    expect(
      cf.oidcVariablesReady(
        {
          AUTH_OIDC_ISSUER: issuer,
          AUTH_OIDC_CLIENT_ID: "other-client",
          AUTH_OIDC_CLIENT_SECRET: "secret",
        },
        { issuer, clientId: "client-123" },
      ),
    ).toBe(false);
    expect(
      cf.oidcVariablesReady(
        {
          AUTH_OIDC_ISSUER: issuer,
          AUTH_OIDC_CLIENT_ID: "client-123",
          AUTH_OIDC_CLIENT_SECRET: null,
        },
        { issuer, clientId: "client-123" },
      ),
    ).toBe(true);
  });
});

describe("writableApplication", () => {
  it("strips server-owned fields and keeps policies by reference", () => {
    const body = cf.writableApplication(templateApp());
    expect(body).not.toHaveProperty("id");
    expect(body).not.toHaveProperty("uid");
    expect(body).not.toHaveProperty("aud");
    expect(body).not.toHaveProperty("created_at");
    expect(body).not.toHaveProperty("updated_at");
    expect(body.policies).toEqual([
      { id: "policy-tester", precedence: 1 },
      { id: "policy-admin", precedence: 2 },
    ]);
    expect(body.name).toBe("Preprod / Livemaid");
  });
});

describe("provisionPrOidc", () => {
  it("creates a PR app from the template and stores issuer, client id and secret on Railway", async () => {
    const fake = createCloudflareFake();
    const setVariables = vi.fn(async () => {});
    const readVariables = vi.fn(async () => ({}));

    const result = await cf.provisionPrOidc({
      config: config(),
      serviceName: "livemaid",
      prNumber: "160",
      redirectUri: CALLBACK,
      readVariables,
      setVariables,
      fetchImpl: fake.fetchImpl,
    });

    expect(result).toEqual({
      appName: "pr-160 / Livemaid",
      clientId: "client-created-1",
      issuer: "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-created-1",
      action: "created",
    });
    expect(JSON.stringify(result)).not.toContain("secret-created-1");
    expect(readVariables).not.toHaveBeenCalled();

    const post = fake.calls.find((call) => call.method === "POST");
    expect(post?.body).toMatchObject({
      name: "pr-160 / Livemaid",
      type: "saas",
      allowed_idps: ["idp-1"],
      session_duration: "24h",
      app_launcher_visible: false,
      policies: [
        { id: "policy-tester", precedence: 1 },
        { id: "policy-admin", precedence: 2 },
      ],
      saas_app: {
        auth_type: "oidc",
        redirect_uris: [CALLBACK],
        grant_types: ["authorization_code"],
        scopes: ["openid", "email", "profile", "groups"],
        group_filter_regex: "^team-.*$",
        allow_pkce_without_client_secret: false,
      },
    });
    expect(post?.body?.saas_app).not.toHaveProperty("client_id");
    expect(post?.body?.saas_app).not.toHaveProperty("client_secret");
    expect(setVariables).toHaveBeenCalledTimes(1);
    expect(setVariables).toHaveBeenCalledWith([
      {
        key: "AUTH_OIDC_ISSUER",
        value: "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-created-1",
      },
      { key: "AUTH_OIDC_CLIENT_ID", value: "client-created-1" },
      { key: "AUTH_OIDC_CLIENT_SECRET", value: "secret-created-1", secret: true },
    ]);
  });

  it("rolls back a new app when storing Railway variables fails", async () => {
    const fake = createCloudflareFake();
    const setVariables = vi.fn(async () => {
      throw new Error("railway variable set failed");
    });

    await expect(
      cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables,
        fetchImpl: fake.fetchImpl,
      }),
    ).rejects.toThrow("railway variable set failed");

    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(true);
    expect(fake.apps.some((app) => app.name === "pr-160 / Livemaid")).toBe(false);
  });

  it("reuses an existing PR app when Railway already has matching credentials", async () => {
    const fake = createCloudflareFake({ apps: [templateApp(), prApp()] });
    const issuer = "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-existing";
    const setVariables = vi.fn(async () => {});

    const result = await cf.provisionPrOidc({
      config: config(),
      serviceName: "livemaid",
      prNumber: "160",
      redirectUri: CALLBACK,
      readVariables: vi.fn(async () => ({
        AUTH_OIDC_ISSUER: issuer,
        AUTH_OIDC_CLIENT_ID: "client-existing",
        AUTH_OIDC_CLIENT_SECRET: "secret-existing",
      })),
      setVariables,
      fetchImpl: fake.fetchImpl,
    });

    expect(result).toEqual({
      appName: "pr-160 / Livemaid",
      clientId: "client-existing",
      issuer,
      action: "reused",
      updated: false,
    });
    expect(fake.calls.some((call) => call.method !== "GET")).toBe(false);
    expect(setVariables).not.toHaveBeenCalled();
  });

  it("adds a missing redirect URL to an existing ready PR app", async () => {
    const existing = prApp({
      saas_app: {
        auth_type: "oidc",
        client_id: "client-existing",
        grant_types: ["authorization_code"],
        scopes: ["openid", "email", "profile", "groups"],
        redirect_uris: ["https://livemaid-livemaid-pr-159.up.railway.app/api/auth/callback/oidc"],
      },
    });
    const fake = createCloudflareFake({ apps: [templateApp(), existing] });
    const issuer = "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-existing";

    const result = await cf.provisionPrOidc({
      config: config(),
      serviceName: "livemaid",
      prNumber: "160",
      redirectUri: CALLBACK,
      readVariables: vi.fn(async () => ({
        AUTH_OIDC_ISSUER: issuer,
        AUTH_OIDC_CLIENT_ID: "client-existing",
        AUTH_OIDC_CLIENT_SECRET: "secret-existing",
      })),
      setVariables: vi.fn(async () => {}),
      fetchImpl: fake.fetchImpl,
    });

    expect(result.action).toBe("reused");
    expect(result.updated).toBe(true);
    const put = fake.calls.find((call) => call.method === "PUT");
    expect(put?.body?.saas_app).toMatchObject({
      client_id: "client-existing",
      redirect_uris: [
        "https://livemaid-livemaid-pr-159.up.railway.app/api/auth/callback/oidc",
        CALLBACK,
      ],
    });
    expect(put?.body).not.toHaveProperty("id");
    expect(put?.body).not.toHaveProperty("aud");
  });

  it("recreates an existing PR app when Railway credentials are missing or stale", async () => {
    const fake = createCloudflareFake({ apps: [templateApp(), prApp()] });
    const setVariables = vi.fn(async () => {});

    const result = await cf.provisionPrOidc({
      config: config(),
      serviceName: "livemaid",
      prNumber: "160",
      redirectUri: CALLBACK,
      readVariables: vi.fn(async () => ({
        AUTH_OIDC_ISSUER:
          "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/template-client-id",
        AUTH_OIDC_CLIENT_ID: "template-client-id",
        AUTH_OIDC_CLIENT_SECRET: "template-secret",
      })),
      setVariables,
      fetchImpl: fake.fetchImpl,
    });

    expect(result.action).toBe("recreated");
    expect(result.clientId).toBe("client-created-1");
    expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(setVariables).toHaveBeenCalledTimes(1);
    const names = fake.apps.map((app) => app.name);
    expect(names.filter((name) => name === "pr-160 / Livemaid")).toHaveLength(1);
  });

  it("recreates when the existing app matches but the Railway secret is missing", async () => {
    const fake = createCloudflareFake({ apps: [templateApp(), prApp()] });
    const issuer = "https://elogy.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-existing";
    const setVariables = vi.fn(async () => {});

    const result = await cf.provisionPrOidc({
      config: config(),
      serviceName: "livemaid",
      prNumber: "160",
      redirectUri: CALLBACK,
      readVariables: vi.fn(async () => ({
        AUTH_OIDC_ISSUER: issuer,
        AUTH_OIDC_CLIENT_ID: "client-existing",
      })),
      setVariables,
      fetchImpl: fake.fetchImpl,
    });

    expect(result.action).toBe("recreated");
    expect(setVariables).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ key: "AUTH_OIDC_CLIENT_SECRET", secret: true }),
      ]),
    );
  });

  it("refuses a template app without policies", async () => {
    const fake = createCloudflareFake({ apps: [templateApp({ policies: [] })] });

    await expect(
      cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables: vi.fn(async () => {}),
        fetchImpl: fake.fetchImpl,
      }),
    ).rejects.toThrow(/no policies/);
    expect(fake.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refuses non-OIDC or malformed app responses", async () => {
    const fake = createCloudflareFake({
      apps: [templateApp({ saas_app: { auth_type: "saml", redirect_uris: [] } })],
    });

    await expect(
      cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables: vi.fn(async () => {}),
        fetchImpl: fake.fetchImpl,
      }),
    ).rejects.toThrow(/not OIDC/);
  });

  it("refuses duplicate apps with the PR name", async () => {
    const fake = createCloudflareFake({
      apps: [templateApp(), prApp(), prApp({ id: "app-160-dup" })],
    });

    await expect(
      cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables: vi.fn(async () => {}),
        fetchImpl: fake.fetchImpl,
      }),
    ).rejects.toThrow(/Multiple Cloudflare Access apps/);
  });

  it("reports permission errors without leaking the token", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 403 })) as typeof fetch;

    await expect(
      cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables: vi.fn(async () => {}),
        fetchImpl,
      }),
    ).rejects.toThrow(/Access: Apps and Policies Edit/);
    try {
      await cf.provisionPrOidc({
        config: config(),
        serviceName: "livemaid",
        prNumber: "160",
        redirectUri: CALLBACK,
        readVariables: vi.fn(async () => ({})),
        setVariables: vi.fn(async () => {}),
        fetchImpl,
      });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("test-token");
    }
  });
});

describe("deletePrOidcAppByName", () => {
  it("deletes only the matching PR app", async () => {
    const other = templateApp({ id: "app-other", name: "other-pr" });
    const fake = createCloudflareFake({ apps: [templateApp(), prApp(), other] });

    const deleted = await cf.deletePrOidcAppByName({
      config: config(),
      name: "pr-160 / Livemaid",
      fetchImpl: fake.fetchImpl,
    });

    expect(deleted).toBe(1);
    expect(fake.apps.some((app) => app.name === "pr-160 / Livemaid")).toBe(false);
    expect(fake.apps.some((app) => app.name === "other-pr")).toBe(true);
    expect(fake.calls.find((call) => call.method === "DELETE")?.url).toContain("/app-160");
  });

  it("is a no-op when the PR app is already gone", async () => {
    const fake = createCloudflareFake({ apps: [templateApp()] });

    await expect(
      cf.deletePrOidcAppByName({
        config: config(),
        name: "pr-160 / Livemaid",
        fetchImpl: fake.fetchImpl,
      }),
    ).resolves.toBe(0);
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("walks paginated application lists", async () => {
    const fillers = Array.from({ length: 100 }, (_, index) =>
      templateApp({
        id: `filler-${index}`,
        name: `filler-${index}`,
        saas_app: { auth_type: "oidc", redirect_uris: [] },
      }),
    );
    const fake = createCloudflareFake({ apps: [...fillers, prApp()] });

    const deleted = await cf.deletePrOidcAppByName({
      config: config(),
      name: "pr-160 / Livemaid",
      fetchImpl: fake.fetchImpl,
    });

    expect(deleted).toBe(1);
    expect(fake.calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });
});

describe("Railway variable helpers", () => {
  it("parses variable list JSON and rejects malformed output", () => {
    expect(railway.parseServiceVariables('{"A":"1","B":null}')).toEqual({
      A: "1",
      B: null,
    });
    expect(() => railway.parseServiceVariables("[]")).toThrow(/unexpected JSON/);
    expect(() => railway.parseServiceVariables("not json")).toThrow(/invalid JSON/);
  });

  it("reads variables via railway variable list --json", () => {
    const run = vi.fn(() => ({
      status: 0,
      stdout: '{"AUTH_OIDC_CLIENT_ID":"client"}',
    }));
    const vars = railway.readServiceVariables({
      projectId: "project",
      environmentName: "livemaid-pr-160",
      serviceName: "livemaid",
      env: {},
      run,
    });
    expect(vars).toEqual({ AUTH_OIDC_CLIENT_ID: "client" });
    expect(run).toHaveBeenCalledWith(
      "railway",
      expect.arrayContaining(["variable", "list", "--json", "--project", "project"]),
      expect.any(Object),
    );
  });

  it("reports list failures without dumping variable values", () => {
    const run = vi.fn(() => ({
      status: 1,
      stdout: '{"AUTH_OIDC_CLIENT_SECRET":"leaked-secret"}',
    }));
    expect(() =>
      railway.readServiceVariables({
        projectId: "project",
        environmentName: "env",
        serviceName: "livemaid",
        env: {},
        run,
      }),
    ).toThrow(/railway variable list failed/);
    try {
      railway.readServiceVariables({
        projectId: "project",
        environmentName: "env",
        serviceName: "livemaid",
        env: {},
        run,
      });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("leaked-secret");
    }
  });

  it("sets plain variables in one call and secrets through stdin", () => {
    const run = vi.fn(() => ({ status: 0 }));
    railway.setServiceVariables({
      variables: [
        { key: "AUTH_OIDC_ISSUER", value: "https://issuer" },
        { key: "AUTH_OIDC_CLIENT_ID", value: "client" },
        { key: "AUTH_OIDC_CLIENT_SECRET", value: "super-secret", secret: true },
      ],
      projectId: "project",
      environmentName: "livemaid-pr-160",
      serviceName: "livemaid",
      env: {},
      run,
    });

    expect(run).toHaveBeenCalledTimes(2);
    const first = vi.mocked(run).mock.calls[0] as unknown[];
    expect(first[1]).toEqual(
      expect.arrayContaining([
        "variable",
        "set",
        "AUTH_OIDC_ISSUER=https://issuer",
        "AUTH_OIDC_CLIENT_ID=client",
        "--skip-deploys",
      ]),
    );
    const second = vi.mocked(run).mock.calls[1] as unknown[];
    expect(second[1]).toEqual(
      expect.arrayContaining(["variable", "set", "AUTH_OIDC_CLIENT_SECRET", "--stdin"]),
    );
    expect((second[1] as string[]).join(" ")).not.toContain("super-secret");
    expect((second[2] as { input: string }).input).toBe("super-secret");
  });

  it("omits secret values from set failures", () => {
    const run = vi.fn(() => ({ status: 1 }));
    try {
      railway.setServiceVariables({
        variables: [{ key: "AUTH_OIDC_CLIENT_SECRET", value: "super-secret", secret: true }],
        projectId: "project",
        environmentName: "env",
        serviceName: "livemaid",
        env: {},
        run,
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(String((error as Error).message)).toContain("AUTH_OIDC_CLIENT_SECRET");
      expect(String((error as Error).message)).not.toContain("super-secret");
    }
  });
});

describe("Railway PR OIDC workflow contract", () => {
  const root = process.cwd();
  const loadWorkflow = (relative: string) =>
    yaml.load(fs.readFileSync(path.join(root, relative), "utf8"), {
      schema: yaml.JSON_SCHEMA,
    }) as {
      jobs: Record<string, { steps?: Array<{ run?: string; env?: Record<string, string> }> }>;
    };

  it("passes Cloudflare OIDC configuration to the PR deploy step", () => {
    const workflow = loadWorkflow(".github/workflows/railway-deploy-pr.yml");
    const deployStep = workflow.jobs.deploy.steps?.find(
      (step) => step.run === "node scripts/railway-deploy-pr.mjs",
    );
    expect(deployStep?.env).toMatchObject({
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
      CLOUDFLARE_OIDC_TEMPLATE_APP_ID: "${{ secrets.CLOUDFLARE_OIDC_TEMPLATE_APP_ID }}",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: "${{ secrets.CLOUDFLARE_ACCESS_TEAM_DOMAIN }}",
    });
  });

  it("passes Cloudflare OIDC configuration and the service name to PR teardown", () => {
    const workflow = loadWorkflow(".github/workflows/railway-teardown-pr.yml");
    const teardownStep = workflow.jobs.teardown.steps?.find(
      (step) => step.run === "node scripts/railway-teardown-pr.mjs",
    );
    expect(teardownStep?.env).toMatchObject({
      RAILWAY_SERVICE_NAME: "${{ vars.RAILWAY_SERVICE_NAME || github.event.repository.name }}",
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
      CLOUDFLARE_OIDC_TEMPLATE_APP_ID: "${{ secrets.CLOUDFLARE_OIDC_TEMPLATE_APP_ID }}",
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: "${{ secrets.CLOUDFLARE_ACCESS_TEAM_DOMAIN }}",
    });
  });
});

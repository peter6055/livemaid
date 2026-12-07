// OP-01 … OP-16: deployment, proxy, resource-limit and exception-handling cases
// from reference/plans/auth-api-security-testplan.md §5.F (private ticket #227).
//
// Runs against two real production builds (`next start`) served through in-process
// HTTPS reverse proxies: the root deployment and a `/livemaid` sub-path build.
// Each test asserts the SECURE expectation in the plan; a failure is the finding.
import { expect, test, type APIRequestContext } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { encode } from "@auth/core/jwt";
import { encodeSessionToken, decodeSessionToken } from "../../../src/lib/auth/sessionToken";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { getAuthCookieNames, getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import {
  seedPendingInvite,
  seedWorkspace,
  setUserActive,
  signSessionToken,
  withTestDb,
  writeFolderFixture,
  type SeededWorkspace,
} from "./security-fixtures";
import { ownerHeaderFromClientOwner } from "../../setup/owner-request";

const E = process.env;
const ROOT = E.DEPLOY_ROOT_URL!;
const ROOT_DIRECT = E.DEPLOY_ROOT_DIRECT!;
const SUB = E.DEPLOY_SUB_URL!;
const SUB_DIRECT = E.DEPLOY_SUB_DIRECT!;
const EVIDENCE = E.DEPLOY_EVIDENCE_DIR!;
const ROOT_DIST = E.DEPLOY_ROOT_DIST!;
const MONGO = E.MONGODB_URI!;
const SECRET = E.AUTH_SECRET!;
const PEPPER = E.AUDIT_IP_PEPPER!;
const OIDC_SECRET = E.DEPLOY_OIDC_CLIENT_SECRET!;
const OIDC_ISSUER = E.DEPLOY_OIDC_ISSUER!;

const FINDINGS = path.join(EVIDENCE, "findings.jsonl");
const MAX_BODY = 80 * 1024 * 1024;
const cookieName = (base: string) => getCookiePolicy(base).sessionName;

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  setCookies: string[];
  body: Buffer;
  ms: number;
}

function record(
  id: string,
  verdict: "PASS" | "FAIL" | "BLOCKED",
  severity: string,
  detail: Record<string, unknown>,
) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.appendFileSync(
    FINDINGS,
    `${JSON.stringify({ id, verdict, severity, at: new Date().toISOString(), ...detail })}\n`,
  );
}

function evidenceFile(name: string, content: string) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, name), content);
}

function raw(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    timeoutMs?: number;
  } = {},
): Promise<RawResponse> {
  const parsed = new URL(url);
  const transport = parsed.protocol === "https:" ? https : http;
  const started = Date.now();
  const method = options.method ?? "GET";
  // Custom writes need the exact deployment Origin; the Auth.js sign-in caller sets its own.
  const headers = { ...options.headers };
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    headers.origin ??= parsed.origin;
  }
  return new Promise((resolve, reject) => {
    const request = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        rejectUnauthorized: false,
        servername: parsed.hostname,
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BODY) {
            request.destroy(new Error("response body exceeded harness cap"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            setCookies: response.headers["set-cookie"] ?? [],
            body: Buffer.concat(chunks),
            ms: Date.now() - started,
          });
        });
      },
    );
    request.on("error", reject);
    request.setTimeout(options.timeoutMs ?? 120_000, () => request.destroy(new Error("timeout")));
    if (options.body) request.write(options.body);
    request.end();
  });
}

function sessionHeaders(token: string, base: string = ROOT): Record<string, string> {
  return { cookie: `${cookieName(base)}=${token}` };
}

function cookieHeader(setCookies: string[]): string {
  return setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
}

function header(res: RawResponse, name: string): string {
  const value = res.headers[name];
  return Array.isArray(value) ? value.join(", ") : (value ?? "");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no port"));
      server.close(() => resolve(address.port));
    });
  });
}

interface Instance {
  url: string;
  port: number;
  logPath: string;
  stop: () => Promise<void>;
}

async function waitForListener(url: string, timeoutMs = 60_000): Promise<RawResponse> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      const res = await raw(`${url}/health`, { timeoutMs: 3000 });
      if (res.status > 0) return res;
      lastError = `status ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`instance did not become ready: ${lastError}`);
}

/** Readiness is separate from listener startup: a 503 response still proves listening. */
async function waitForReady(url: string, timeoutMs = 60_000): Promise<RawResponse> {
  const deadline = Date.now() + timeoutMs;
  let last: RawResponse | null = null;
  while (Date.now() < deadline) {
    last = await raw(`${url}/health`, { timeoutMs: 5000 }).catch(() => null);
    if (last?.status === 200) return last;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`instance did not report ready: ${last?.status ?? "no response"}`);
}

async function startInstance(options: {
  label: string;
  overrides?: Record<string, string>;
  remove?: string[];
  dataDir?: string;
}): Promise<Instance> {
  const port = await freePort();
  const logPath = path.join(EVIDENCE, `server-${options.label}.log`);
  const fd = fs.openSync(logPath, "w");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    WORKSPACES_ENABLED: "true",
    MONGODB_URI: MONGO,
    AUTH_OIDC_ISSUER: OIDC_ISSUER,
    AUTH_OIDC_CLIENT_ID: E.DEPLOY_OIDC_CLIENT_ID,
    AUTH_OIDC_CLIENT_SECRET: OIDC_SECRET,
    AUTH_SECRET: SECRET,
    AUDIT_IP_PEPPER: PEPPER,
    AUTH_URL: "",
    DEMO_MODE: "false",
    // These instances are extra replicas of the ROOT deployment, so they share its identity.
    BASE_URL: ROOT,
    NEXT_TEST_DIST_DIR: ROOT_DIST,
    LIVEMAID_DATA_DIR: options.dataDir ?? E.LIVEMAID_DATA_DIR,
    ...options.overrides,
  };
  for (const key of options.remove ?? []) delete env[key];
  const serverEntry = path.join(ROOT_DIST, "standalone", "server.js");
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`[${options.label}] standalone entry missing: ${serverEntry}`);
  }
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: process.cwd(),
    env: { ...env, PORT: String(port), HOSTNAME: "127.0.0.1" },
    stdio: ["ignore", fd, fd],
  });
  fs.closeSync(fd);
  const url = `http://127.0.0.1:${port}`;
  try {
    await waitForListener(url);
  } catch (error) {
    proc.kill("SIGKILL");
    throw new Error(`[${options.label}] ${error instanceof Error ? error.message : error}`);
  }
  return {
    url,
    port,
    logPath,
    stop: () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* dead */
          }
          resolve(undefined);
        }, 5000);
        timer.unref?.();
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
        proc.kill("SIGTERM");
      }),
  };
}

function startCanary(): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("canary");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no canary port"));
      resolve({
        url: `127.0.0.1:${address.port}`,
        hits,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

type RequestFactory = {
  request: {
    newContext: (options: {
      baseURL: string;
      ignoreHTTPSErrors: boolean;
    }) => Promise<import("@playwright/test").APIRequestContext>;
  };
};

/**
 * Origin a browser would send for that deployment. Both builds carry their public
 * BASE_URL, so the login boundary and Auth.js expect the canonical deployment origin.
 */
function loginOrigin(base: string): string {
  return new URL(base).origin;
}

async function signinFlow(pw: RequestFactory, base: string) {
  const api = await pw.request.newContext({ baseURL: base, ignoreHTTPSErrors: true });
  const csrf = await api.get(`${base}/api/auth/csrf`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const signin = await api.post(`${base}/api/auth/signin/oidc`, {
    headers: { origin: loginOrigin(base) },
    form: { csrfToken, callbackUrl: `${base}/` },
    maxRedirects: 0,
  });
  const authorizeUrl = signin.headers()["location"];
  return { api, csrf, signin, authorizeUrl };
}

async function completeLogin(pw: RequestFactory, base: string) {
  const flow = await signinFlow(pw, base);
  if (!flow.authorizeUrl) return { ...flow, callbackUrl: null };
  const authorize = await flow.api.get(flow.authorizeUrl, { maxRedirects: 0 });
  const callbackUrl = authorize.headers()["location"] ?? null;
  if (callbackUrl) await flow.api.get(callbackUrl, { maxRedirects: 0 });
  return { ...flow, callbackUrl };
}

/** Same real authorization-code flow on an existing cookie jar (root and prefix in one browser). */
async function signinInto(api: APIRequestContext, base: string) {
  const csrf = await api.get(`${base}/api/auth/csrf`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const signin = await api.post(`${base}/api/auth/signin/oidc`, {
    headers: { origin: loginOrigin(base) },
    form: { csrfToken, callbackUrl: `${base}/` },
    maxRedirects: 0,
  });
  const authorizeUrl = signin.headers()["location"];
  const authorize = authorizeUrl ? await api.get(authorizeUrl, { maxRedirects: 0 }) : null;
  const callbackUrl = authorize?.headers()["location"] ?? null;
  const callback = callbackUrl ? await api.get(callbackUrl, { maxRedirects: 0 }) : null;
  return { csrf, signin, authorize, callback, callbackUrl };
}

function setCookieLines(response: {
  headersArray: () => Array<{ name: string; value: string }>;
}): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .map((header) => header.value);
}

/** The single Path attribute of a Set-Cookie line, asserted to be unambiguous. */
function cookiePath(line: string): string {
  const matches = [...line.matchAll(/;\s*Path=([^;]*)/gi)];
  expect(matches, `cookie must carry exactly one Path: ${line}`).toHaveLength(1);
  return matches[0][1];
}

/** Every emitted credential uses exactly the deployment's application-prefix scope. */
function expectCookieScope(lines: string[], pathname: string, label: string): void {
  expect(lines.length, `${label}: cookies must be emitted`).toBeGreaterThan(0);
  for (const line of lines) {
    expect(cookiePath(line), `${label}: ${line}`).toBe(pathname);
    expect(line, `${label}: ${line}`).not.toMatch(/;\s*Domain=/i);
  }
}

/** An oversized valid session token, chunked exactly like the installed Auth.js store. */
async function chunkedSessionHeader(
  seeded: SeededWorkspace,
  base: string,
): Promise<{ cookie: string; names: string[] }> {
  const startedAt = Math.floor(Date.now() / 1000);
  const token = await encodeSessionToken({
    secret: SECRET,
    salt: cookieName(base),
    token: {
      sub: seeded.userId,
      email: seeded.email,
      name: "x".repeat(9000),
      workspaceId: seeded.workspaceId,
      role: seeded.role,
      sessionEpoch: seeded.sessionEpoch,
      sessionStartedAt: startedAt,
      sessionExpiresAt: startedAt + 86_400,
      sessionRenewedAt: startedAt,
      deploymentId: getDeploymentId(base),
    },
    maxAge: 3600,
  });
  const parts = token.match(/.{1,3000}/g) ?? [];
  const cookies = parts.map((value, index) => `${cookieName(base)}.${index}=${value}`);
  return { cookie: cookies.join("; "), names: cookies.map((value) => value.split("=", 1)[0]) };
}

let admin: SeededWorkspace;
let member: SeededWorkspace;
let adminToken: string;
let memberToken: string;
let revokedToken: string;
// Per-deployment session + exact owner: each deployment validates both against its own URL.
const deployments = new Map<string, { token: string; owner: Record<string, string> }>();

function deployment(base: string) {
  const entry = deployments.get(base);
  if (!entry) throw new Error(`no seeded session/owner for deployment ${base}`);
  return entry;
}

test.describe.configure({ mode: "default" });

test.beforeAll(async () => {
  admin = await seedWorkspace({ role: "admin" });
  member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
  adminToken = await signSessionToken(admin);
  memberToken = await signSessionToken(member);
  const revoked = await seedWorkspace({ role: "member", active: false });
  revokedToken = await signSessionToken(revoked);
  for (const base of [ROOT, SUB]) {
    const token = base === ROOT ? adminToken : await signSessionToken(admin, base);
    const res = await raw(`${base}/api/client-owner`, { headers: sessionHeaders(token, base) });
    expect(res.status, `client-owner at ${base}`).toBe(200);
    deployments.set(base, {
      token,
      owner: ownerHeaderFromClientOwner(JSON.parse(res.body.toString("utf8"))),
    });
  }
  // One pending invite for the fixture IdP identity, consumed by the first real
  // login. Seeding it twice would create duplicate pending rows and break the
  // app's pending-invite unique index.
  await seedPendingInvite(admin.workspaceId, "fake-oidc-user@example.test");
});

test("OP-01 path variants cannot bypass proxy auth/revalidation", async () => {
  const ids = {
    workspace: admin.workspaceId,
    diagram: "000000000000000000000000",
  };
  // Dotted/case/encoded/trailing-slash variants share the canonical route's gate.
  const protectedPageVariants = [
    `/workspace/${ids.workspace}`,
    `/workspace/${ids.workspace}/settings`,
    `/workspace/${ids.workspace}/settings/members`,
    `/workspace/${ids.workspace}/editor/${ids.diagram}`,
    `/editor/${ids.diagram}`,
    `/restricted`,
    `/editor/${ids.diagram}.x`,
    `/editor/.hidden`,
    `/editor/${ids.diagram}.`,
    `/editor/${ids.diagram}.js`,
    `/editor/${ids.diagram}.svg`,
    `/editor/${ids.diagram}.css`,
    `/editor/${ids.diagram}.woff2`,
    `/editor/${ids.diagram}%2Ex`,
    `/editor/%2Ehidden`,
    `/editor/${ids.diagram}%252Ex`,
    `/editor/${ids.diagram}?suffix=.js`,
    `/editor/${ids.diagram}.x/duplicate`,
    `/workspace/${ids.workspace}.x`,
    `/workspace/${ids.workspace}.x/settings`,
    `/workspace/${ids.workspace}/settings.js`,
    `/workspace/${ids.workspace}/editor/${ids.diagram}.x`,
    `/workspace/${ids.workspace}/editor/${ids.diagram}.x/duplicate`,
  ];
  // These are not "maybe 404": none may be treated as a public asset.
  const neverPublicPages = [
    `/editor%2F${ids.diagram}.x`,
    `/_next/staticish/${ids.diagram}.js`,
    `/_next/image/extra`,
    `/icon.svg/extra`,
    `/favicon.ico`,
    `/login.js`,
    `/health/x`,
    `/.env`,
    `/.git/config`,
  ];
  const apiVariants = [
    `/api/diagrams`,
    `/api/diagrams.json`,
    `/api/diagrams/${ids.diagram}.x`,
    `/api/diagrams%2Ejson`,
    `/api/folders`,
    `/api/folders/${ids.diagram}.x`,
    `/api/preferences`,
    `/api/workspace/${ids.workspace}/members`,
    `/api/workspace/${ids.workspace}/members.json`,
  ];
  const rewrite = {
    "x-middleware-subrequest": "pages/src/proxy:pages/src/proxy:pages/src/proxy:pages/src/proxy",
    "x-rewrite-url": `/workspace/${ids.workspace}`,
    "x-original-url": `/workspace/${ids.workspace}`,
    "x-forwarded-uri": `/workspace/${ids.workspace}`,
  };

  const rows: Array<Record<string, unknown>> = [];

  const probeAt = async (
    base: string,
    variant: string,
    session: "anonymous" | "valid" | "revoked",
    headers: Record<string, string> = {},
  ) => {
    const extra =
      session === "anonymous"
        ? {}
        : session === "valid"
          ? sessionHeaders(deployment(base).token, base)
          : sessionHeaders(revokedToken);
    const res = await raw(`${base}${variant}`, { headers: { ...extra, ...headers } });
    rows.push({ base, variant, session, status: res.status, location: header(res, "location") });
    return res;
  };

  /** Canonical deployment path (prefix stripped) for a Location/URL target. */
  const canonicalPath = (base: string, target: string): string => {
    const url = new URL(target, base);
    expect(url.origin, `off-origin Location ${target}`).toBe(new URL(base).origin);
    const prefix = new URL(base).pathname.replace(/\/$/, "");
    const path =
      prefix && url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    if (prefix) {
      expect(url.pathname.startsWith(`${prefix}${prefix}`), `double prefix ${target}`).toBe(false);
    }
    return path;
  };

  const expectLoginRedirect = (res: RawResponse, base: string, label: string) => {
    expect(res.status, label).toBe(307);
    expect(canonicalPath(base, header(res, "location")), label).toMatch(/^\/login(?:\?|$)/);
    // The redirect body may echo the Location target, but it must not carry a rendered
    // private component or RSC payload.
    const body = res.body.toString("utf8");
    expect(body, label).not.toContain("<main");
    expect(body, label).not.toContain("<script");
    expect(body, label).not.toContain("LiveMaidEditor");
  };

  for (const base of [ROOT, SUB]) {
    for (const variant of [...protectedPageVariants, ...neverPublicPages]) {
      expectLoginRedirect(
        await probeAt(base, variant, "anonymous"),
        base,
        `anonymous ${base}${variant}`,
      );
    }
    for (const variant of apiVariants) {
      const res = await probeAt(base, variant, "anonymous");
      expect(res.status, `anonymous ${base}${variant}`).toBe(401);
      expect(res.body.toString("utf8"), `anonymous ${base}${variant}`).not.toContain("<html");
    }

    // Canonical controls remain reachable for a valid member.
    expect((await probeAt(base, `/workspace/${ids.workspace}`, "valid")).status).toBe(200);
    expect((await probeAt(base, `/restricted`, "valid")).status).toBe(200);
    // Valid members land on the scoped editor; dotted names do not skip that redirect.
    const flat = await probeAt(base, `/editor/${ids.diagram}.x`, "valid");
    expect(flat.status, `valid flat dotted editor ${base}`).toBe(307);
    expect(canonicalPath(base, header(flat, "location")), "scoped editor target").toBe(
      `/workspace/${ids.workspace}/editor/${ids.diagram}.x`,
    );
    // A workspace member targeting a non-canonical workspace id is restricted, not served.
    const foreign = await probeAt(base, `/workspace/${ids.workspace}.x/settings`, "valid");
    expect(foreign.status, `foreign dotted workspace ${base}`).toBe(307);
    expect(canonicalPath(base, header(foreign, "location"))).toBe("/restricted");
    // Authorized scoped editor/duplicate variants stay available.
    for (const variant of [
      `/workspace/${ids.workspace}/editor/${ids.diagram}.x`,
      `/workspace/${ids.workspace}/editor/${ids.diagram}.x/duplicate`,
    ]) {
      expect((await probeAt(base, variant, "valid")).status, `valid ${base}${variant}`).toBe(200);
    }
  }

  // Revoked (validly signed but inactive) identity gets the same login gate. The seeded
  // token belongs to the root deployment.
  for (const variant of protectedPageVariants) {
    expectLoginRedirect(await probeAt(ROOT, variant, "revoked"), ROOT, `revoked ${variant}`);
  }
  for (const variant of apiVariants) {
    expect((await probeAt(ROOT, variant, "revoked")).status, `revoked ${variant}`).toBe(401);
  }

  // Spoofed rewrite/original-url/prefetch probes still meet the same gate.
  for (const variant of [`/workspace/${ids.workspace}`, `/editor/${ids.diagram}`]) {
    expectLoginRedirect(
      await probeAt(ROOT, variant, "anonymous", rewrite),
      ROOT,
      `rewrite ${variant}`,
    );
    expectLoginRedirect(
      await probeAt(ROOT, `${variant}?_rsc=probe`, "anonymous", {
        rsc: "1",
        "next-router-prefetch": "1",
        purpose: "prefetch",
        "next-router-state-tree": encodeURIComponent(
          `["",{"children":["workspace",${JSON.stringify(ids.workspace)}]},"/workspace/${ids.workspace}",null,true]`,
        ),
      }),
      ROOT,
      `rsc ${variant}`,
    );
  }

  // Raw transport: trailing/repeated slashes are normalized by the framework (308) and
  // the normalized target is still gated (page 307 / API 401). Never a 200 payload.
  for (const rawTarget of [
    `//editor/${ids.diagram}.x`,
    `//workspace/${ids.workspace}//settings`,
    `/workspace/${ids.workspace}/`,
    `/api/diagrams/`,
  ]) {
    const res = await probeAt(ROOT, rawTarget, "anonymous");
    expect(res.status, `raw ${rawTarget}`).toBe(308);
    const normalized = header(res, "location");
    expect(canonicalPath(ROOT, normalized), `raw ${rawTarget}`).not.toContain("//");
    const followed = await raw(`${ROOT}${normalized}`, { headers: {} });
    rows.push({
      base: ROOT,
      variant: normalized,
      session: "anonymous",
      status: followed.status,
    });
    if (normalized.startsWith("/api/")) {
      expect(followed.status, `normalized ${normalized}`).toBe(401);
    } else {
      expectLoginRedirect(followed, ROOT, `normalized ${normalized}`);
    }
  }

  // Transport is not part of admission: HEAD and unsafe verbs hit the same gate.
  for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const res = await raw(`${ROOT}/editor/${ids.diagram}.x`, { method });
    rows.push({ base: ROOT, variant: `${method} /editor/${ids.diagram}.x`, status: res.status });
    expect(res.status, `${method} dotted editor`).toBe(307);
    expect(canonicalPath(ROOT, header(res, "location"))).toMatch(/^\/login(?:\?|$)/);
  }

  // The dotted API needs no data and no success body.
  const dottedApi = await probeAt(ROOT, `/api/diagrams/${ids.diagram}.x`, "anonymous");
  expect(dottedApi.status).toBe(401);

  evidenceFile("op-01-matrix.json", JSON.stringify(rows, null, 2));
  record("OP-01", "PASS", "P1", {
    variants: rows.length,
    note: "dotted/case/encoded/slash variants reach canonical login or 401; canonical member controls 200",
  });
});

test("public assets remain available without a session", async () => {
  const results: Array<Record<string, unknown>> = [];
  for (const base of [ROOT, SUB]) {
    // Login document (200) supplies the real static asset URLs and icon href.
    const login = await raw(`${base}/login`);
    expect(login.status, `login ${base}`).toBe(200);
    expect(header(login, "location"), `login ${base}`).toBe("");
    const html = login.body.toString("utf8");
    const assetPaths = [...html.matchAll(/(?:src|href)="([^"]*\/_next\/static\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(assetPaths.length, `login ${base} references static assets`).toBeGreaterThan(0);
    const js = assetPaths.find((path) => path.endsWith(".js"));
    const css = assetPaths.find((path) => path.endsWith(".css"));
    for (const asset of [js, css].filter((value): value is string => !!value)) {
      const res = await raw(new URL(asset, base).toString());
      results.push({ base, path: asset, status: res.status });
      expect(res.status, `${base}${asset}`).toBe(200);
      expect(header(res, "location"), `${base}${asset}`).toBe("");
      expect(header(res, "content-type"), `${base}${asset}`).not.toContain("text/html");
    }

    // Exact public surface: icon (including a hash query), health, renderer artifact.
    for (const publicPath of [
      "/icon.svg",
      "/icon.svg?v=abc123",
      "/health",
      "/api/auth/providers",
      "/api/auth/csrf",
      "/renderer/mermaid.html",
    ]) {
      const res = await raw(`${base}${publicPath}`);
      results.push({ base, path: publicPath, status: res.status });
      expect(res.status, `${base}${publicPath}`).toBe(200);
      expect(header(res, "location"), `${base}${publicPath}`).toBe("");
    }
    // The renderer artifact is the only framable response; it keeps #245's CSP.
    const renderer = await raw(`${base}/renderer/mermaid.html`);
    expect(header(renderer, "x-frame-options"), `renderer ${base}`).toBe("");

    const missing = await raw(`${base}/_next/static/not-present.js`);
    results.push({ base, path: "/_next/static/not-present.js", status: missing.status });
    expect(missing.status, `missing static ${base}`).toBe(404);
    const image = await raw(`${base}/_next/image`);
    results.push({ base, path: "/_next/image", status: image.status });
    expect(image.status, `image without query ${base}`).toBe(400);
  }
  evidenceFile("op-01-public-assets.json", JSON.stringify(results, null, 2));
  record("OP-01-public-assets", "PASS", "P1", { probed: results.length });
});

test("OP-02 attacker proxy/framework headers cannot bypass auth or redirect off-origin", async () => {
  const canary = await startCanary();
  const evilHost = canary.url;
  const attackHeaders = {
    host: evilHost,
    "x-forwarded-host": evilHost,
    "x-forwarded-proto": "http",
    "x-rewrite-url": `/workspace/${admin.workspaceId}`,
    "x-original-url": `/workspace/${admin.workspaceId}`,
    "x-middleware-subrequest": "pages/src/proxy",
  };
  const rows: Array<Record<string, unknown>> = [];
  try {
    for (const base of [ROOT_DIRECT, ROOT]) {
      const api = await raw(`${base}/api/diagrams`, { headers: attackHeaders });
      rows.push({ base, target: "/api/diagrams", status: api.status });
      expect(api.status, "API must stay unauthenticated").toBe(401);

      const page = await raw(`${base}/workspace/${admin.workspaceId}`, {
        headers: attackHeaders,
      });
      rows.push({
        base,
        target: "/workspace/<id>",
        status: page.status,
        location: header(page, "location"),
      });
      expect(page.status, "protected page must not be served").not.toBe(200);
      expect(header(page, "location"), "redirect must not point at attacker host").not.toContain(
        evilHost,
      );
    }
    expect(canary.hits, `attacker origin received callbacks: ${canary.hits.join(",")}`).toEqual([]);
    record("OP-02", "PASS", "P0", { rows, canaryHits: canary.hits });
  } catch (error) {
    record("OP-02", "FAIL", "P0", {
      rows,
      canaryHits: canary.hits,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await canary.close();
  }
});

test("OP-03 sub-path login ignores spoofed host/proto in redirect URI", async () => {
  const canary = await startCanary();
  const evilHost = canary.url;
  const spoofed = { host: evilHost, "x-forwarded-host": evilHost, "x-forwarded-proto": "http" };
  try {
    // The fixture IdP identity already has a pending invite from beforeAll.
    const csrfRes = await raw(`${SUB}/api/auth/csrf`, { headers: spoofed });
    const csrfBody = JSON.parse(csrfRes.body.toString("utf8")) as { csrfToken: string };
    const signin = await raw(`${SUB}/api/auth/signin/oidc`, {
      method: "POST",
      headers: {
        ...spoofed,
        origin: loginOrigin(SUB),
        cookie: cookieHeader(csrfRes.setCookies),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrfToken: csrfBody.csrfToken,
        callbackUrl: `${SUB}/`,
      }).toString(),
    });
    const authorizeUrl = header(signin, "location");
    expect(csrfRes.status).toBe(200);
    expect(authorizeUrl, "sign-in must redirect to the configured issuer").toBeTruthy();
    expect(authorizeUrl, "must not redirect to attacker origin").not.toContain(evilHost);

    const authorize = new URL(authorizeUrl);
    expect(authorize.host).toBe(new URL(OIDC_ISSUER).host);
    const redirectUri = authorize.searchParams.get("redirect_uri");
    expect(redirectUri, "redirect_uri is required").toBeTruthy();
    const canonical = `${SUB}/api/auth/callback/oidc`;
    expect(redirectUri, `redirect_uri must be canonical, got ${redirectUri}`).toBe(canonical);
    expect(redirectUri).not.toContain(evilHost);

    // The callback itself must also stay canonical under spoofed forwarded headers.
    const callback = await raw(`${SUB}/api/auth/callback/oidc?code=bogus&state=bogus`, {
      headers: spoofed,
    });
    expect(header(callback, "location")).not.toContain(evilHost);
    expect(canary.hits).toEqual([]);
    record("OP-03", "PASS", "P1", { redirectUri, canonical, signinStatus: signin.status });
  } catch (error) {
    record("OP-03", "FAIL", "P1", {
      error: error instanceof Error ? error.message : String(error),
      canaryHits: canary.hits,
    });
    throw error;
  } finally {
    await canary.close();
  }
});

test("OP-04 production cookies are Secure/HttpOnly/scoped and cleared on revocation", async ({
  playwright,
}) => {
  const rootPolicy = getCookiePolicy(ROOT);
  const subPolicy = getCookiePolicy(SUB);
  const rootFlow = await completeLogin(playwright, ROOT);

  const cookies = await rootFlow.api.storageState();
  const session = cookies.cookies.find((cookie) => cookie.name === cookieName(ROOT));
  expect(session, "session cookie must be set by a real login").toBeTruthy();

  const rootIssued = [...setCookieLines(rootFlow.csrf), ...setCookieLines(rootFlow.signin)];
  const cookieAttributes = (raw: string) =>
    raw
      .split(";")
      .slice(1)
      .map((part) => part.trim())
      .join("; ");
  const policyRows = [
    {
      cookie: "session",
      secure: session!.secure,
      httpOnly: session!.httpOnly,
      sameSite: session!.sameSite,
      path: session!.path,
      value: `<redacted ${session!.value.length} chars>`,
    },
    ...rootIssued.map((line) => ({ cookie: "authjs", attributes: cookieAttributes(line) })),
  ];
  evidenceFile("op-04-cookies.json", JSON.stringify(policyRows, null, 2));

  expect(session!.secure, "session cookie must be Secure on HTTPS").toBe(true);
  expect(session!.httpOnly, "session cookie must be HttpOnly").toBe(true);
  expect(session!.sameSite, "session cookie must be SameSite").toBe("Lax");
  expect(session!.path, "root session cookie path is exactly /").toBe(rootPolicy.path);
  expectCookieScope(rootIssued, rootPolicy.path, "root protocol");
  for (const line of rootIssued) {
    expect(line, `root protocol cookie must be Secure: ${line}`).toMatch(/; Secure/i);
    expect(line, `root protocol cookie must be HttpOnly: ${line}`).toMatch(/; HttpOnly/i);
  }

  // The application-prefix scope keeps the prefix credential off sibling paths; it is
  // not same-origin or same-host isolation (#247 still requires dedicated hosting/keys).
  const subFlow = await completeLogin(playwright, SUB);
  expect(subFlow.callbackUrl, "sub-path login must complete").toBeTruthy();
  const subState = await subFlow.api.storageState();
  const subSession = subState.cookies.find((cookie) => cookie.name === cookieName(SUB));
  expect(subSession, "sub-path session cookie must be set").toBeTruthy();
  const subIssued = [...setCookieLines(subFlow.csrf), ...setCookieLines(subFlow.signin)];
  evidenceFile(
    "op-04-sub-cookie.json",
    JSON.stringify(
      {
        name: subSession!.name,
        path: subSession!.path,
        secure: subSession!.secure,
        httpOnly: subSession!.httpOnly,
        sameSite: subSession!.sameSite,
        emitted: subIssued.map((line) => `${line.split("=", 1)[0]} ${cookiePath(line)}`),
        value: `<redacted ${subSession!.value.length} chars>`,
      },
      null,
      2,
    ),
  );
  expect(subSession!.path, "sub-path session cookie path is exactly /livemaid").toBe(
    subPolicy.path,
  );
  expect(subPolicy.path).toBe("/livemaid");
  expectCookieScope(subIssued, subPolicy.path, "prefix protocol");

  // Revocation must clear every session cookie chunk with the same scope.
  const revokable = await seedWorkspace({ role: "member" });
  const revokableToken = await signSessionToken(revokable);
  const before = await raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(revokableToken) });
  expect(before.status).toBe(200);
  await setUserActive(revokable.userId, false);
  const after = await raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(revokableToken) });
  expect(after.status).toBe(401);
  const rootSessionName = cookieName(ROOT);
  const clearing = after.setCookies.filter((cookie) => {
    const name = cookie.split("=", 1)[0];
    return name === rootSessionName || name.startsWith(`${rootSessionName}.`);
  });
  expect(clearing.length, "revocation must clear the session cookie").toBeGreaterThan(0);
  expectCookieScope(clearing, rootPolicy.path, "root revocation");
  for (const cookie of clearing) {
    expect(cookie.toLowerCase()).toContain("max-age=0");
    expect(cookie.toLowerCase()).toContain("secure");
    expect(cookie.toLowerCase()).toContain("httponly");
  }

  // Real chunk issuance/cleanup matrix for both deployments: every chunk of the
  // oversized credential is cleared at that deployment's exact application prefix.
  const chunked = await seedWorkspace({ role: "member" });
  for (const base of [ROOT, SUB]) {
    const { cookie } = await chunkedSessionHeader(chunked, base);
    const chunkedBefore = await raw(`${base}/api/diagrams`, { headers: { cookie } });
    expect(chunkedBefore.status, `chunked session control at ${base}`).toBe(200);
  }
  await setUserActive(chunked.userId, false);
  for (const base of [ROOT, SUB]) {
    const { cookie, names } = await chunkedSessionHeader(chunked, base);
    const chunkedAfter = await raw(`${base}/api/diagrams`, { headers: { cookie } });
    expect(chunkedAfter.status, `chunked revocation at ${base}`).toBe(401);
    const prefix = cookieName(base);
    const clearedChunks = chunkedAfter.setCookies.filter((line) => {
      const name = line.split("=", 1)[0];
      return name === prefix || name.startsWith(`${prefix}.`);
    });
    expectCookieScope(clearedChunks, getCookiePolicy(base).path, `chunked revocation ${base}`);
    for (const name of names) {
      expect(
        clearedChunks.some((line) => line.startsWith(`${name}=`)),
        `clears ${name}`,
      ).toBe(true);
    }
    for (const line of clearedChunks) {
      expect(line.toLowerCase(), `chunk clear ${base}`).toContain("max-age=0");
    }
  }

  record("OP-04", "PASS", "P1", {
    session: { secure: session!.secure, httpOnly: session!.httpOnly, sameSite: session!.sameSite },
    rootPath: session!.path,
    subPath: subSession!.path,
    cleared: clearing.map((line) => `${line.split("=", 1)[0]} ${cookiePath(line)}`),
  });
});

test("root and prefix cookies survive login, due renewal and logout", async ({ playwright }) => {
  const evidenceDir = path.join(EVIDENCE, "249-lifecycle");
  fs.mkdirSync(evidenceDir, { recursive: true });
  for (const base of [ROOT, SUB]) {
    const policy = getCookiePolicy(base);
    const label = base === ROOT ? "root" : "prefix";

    const flow = await completeLogin(playwright, base);
    expect(flow.callbackUrl, `${label} login completes`).toBeTruthy();
    const storageState = await flow.api.storageState();
    const session = storageState.cookies.find((cookie) => cookie.name === policy.sessionName);
    expect(session, `${label} login issues the session cookie`).toBeTruthy();
    expect(session!.path, `${label} session scope`).toBe(policy.path);

    const browser = await playwright.chromium.launch();
    const context = await browser.newContext({ ignoreHTTPSErrors: true, storageState });
    const page = await context.newPage();
    expect((await page.goto(`${base}/login`))?.status()).toBe(200);
    await page.screenshot({ path: path.join(evidenceDir, `${label}-login.png`) });
    expect((await page.goto(`${base}/workspace/${admin.workspaceId}`))?.status()).toBe(200);
    await page.screenshot({ path: path.join(evidenceDir, `${label}-authenticated.png`) });
    await context.close();

    // A valid token whose signed renewal point is due re-encodes on the next session read
    // without moving the encrypted start/deadline or changing the cookie scope.
    const now = Math.floor(Date.now() / 1000);
    const startedAt = now - 700;
    // The codec selects its immutable-window encoding from the process-wide BASE_URL;
    // scope it to this deployment so the prefix salt is recognized while encoding.
    const previousBaseUrl = process.env.BASE_URL;
    process.env.BASE_URL = base;
    let renewalToken: string;
    try {
      renewalToken = await encodeSessionToken({
        secret: SECRET,
        salt: policy.sessionName,
        token: {
          sub: member.userId,
          email: member.email,
          name: member.email,
          workspaceId: member.workspaceId,
          role: member.role,
          sessionEpoch: member.sessionEpoch,
          sessionStartedAt: startedAt,
          sessionExpiresAt: startedAt + 86_400,
          sessionRenewedAt: now - 601,
          deploymentId: getDeploymentId(base),
        },
        maxAge: 3600,
      });
    } finally {
      if (previousBaseUrl === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = previousBaseUrl;
    }
    const renewalApi = await playwright.request.newContext({
      baseURL: base,
      ignoreHTTPSErrors: true,
    });
    try {
      const renewed = await renewalApi.get(`${base}/api/auth/session`, {
        headers: { cookie: `${policy.sessionName}=${renewalToken}` },
      });
      expect(renewed.status(), `${label} due renewal read`).toBe(200);
      const body = (await renewed.json()) as { user?: { id?: string } } | null;
      expect(body?.user?.id, `${label} renewal identity`).toBe(member.userId);
      const issued = setCookieLines(renewed).find((line) =>
        line.startsWith(`${policy.sessionName}=`),
      );
      expect(issued, `${label} due renewal reissues the session`).toBeTruthy();
      expectCookieScope([issued!], policy.path, `${label} renewal`);
      const value = issued!.split(";", 1)[0].slice(policy.sessionName.length + 1);
      const claims = (await decodeSessionToken({
        secret: SECRET,
        salt: policy.sessionName,
        token: value,
      })) as {
        sessionStartedAt?: number;
        sessionExpiresAt?: number;
        sessionRenewedAt?: number;
      } | null;
      expect(claims?.sessionStartedAt, `${label} keeps the original start`).toBe(startedAt);
      expect(claims?.sessionExpiresAt, `${label} keeps the absolute deadline`).toBe(
        startedAt + 86_400,
      );
      expect(
        claims?.sessionRenewedAt,
        `${label} rotates only the renewal point`,
      ).toBeGreaterThanOrEqual(now);

      // The proxy never rolls: a normal page/API read on the pre-renewal credential must
      // publish no session Set-Cookie at all.
      const proxyRead = await renewalApi.get(`${base}/api/diagrams`, {
        headers: { cookie: `${policy.sessionName}=${renewalToken}` },
      });
      expect(proxyRead.status(), `${label} proxy read with a due window`).toBe(200);
      expect(
        setCookieLines(proxyRead).filter((line) => line.startsWith(`${policy.sessionName}=`)),
        `${label} proxy never rolls the session`,
      ).toEqual([]);

      // A second public session read may re-encrypt the envelope, but the signed window
      // must not roll again before the 600s interval.
      const settled = await renewalApi.get(`${base}/api/auth/session`, {
        headers: { cookie: `${policy.sessionName}=${value}` },
      });
      expect(settled.status()).toBe(200);
      expect(((await settled.json()) as { user?: { id?: string } } | null)?.user?.id).toBe(
        member.userId,
      );
      const settledIssued = setCookieLines(settled).find((line) =>
        line.startsWith(`${policy.sessionName}=`),
      );
      if (settledIssued) {
        const settledValue = settledIssued.split(";", 1)[0].slice(policy.sessionName.length + 1);
        const settledClaims = (await decodeSessionToken({
          secret: SECRET,
          salt: policy.sessionName,
          token: settledValue,
        })) as {
          sessionStartedAt?: number;
          sessionExpiresAt?: number;
          sessionRenewedAt?: number;
        } | null;
        expect(settledClaims?.sessionStartedAt, `${label} settled start`).toBe(startedAt);
        expect(settledClaims?.sessionExpiresAt, `${label} settled deadline`).toBe(
          startedAt + 86_400,
        );
        expect(settledClaims?.sessionRenewedAt, `${label} no premature renewal`).toBe(
          claims!.sessionRenewedAt,
        );
      }

      const csrf = await flow.api.get(`${base}/api/auth/csrf`);
      const { csrfToken } = (await csrf.json()) as { csrfToken: string };
      const owner = (await (await flow.api.get(`${base}/api/client-owner`)).json()) as {
        owner: { userId: string };
      };
      const signout = await flow.api.post(`${base}/api/auth/signout`, {
        headers: { origin: loginOrigin(base), "x-livemaid-owner": owner.owner.userId },
        form: { csrfToken, callbackUrl: `${base}/` },
        maxRedirects: 0,
      });
      expect([200, 302], `${label} logout completes`).toContain(signout.status());
      const clears = setCookieLines(signout).filter((line) =>
        line.split("=", 1)[0].startsWith(policy.sessionName),
      );
      expectCookieScope(clears, policy.path, `${label} logout`);
      for (const line of clears) {
        expect(line.toLowerCase(), `${label} logout expires the credential`).toContain("max-age=0");
      }

      expect((await flow.api.get(`${base}/api/diagrams`)).status(), `${label} replay`).toBe(401);
      const nullSession = await flow.api.get(`${base}/api/auth/session`);
      expect(nullSession.status()).toBe(200);
      expect(await nullSession.json()).toBeNull();

      const fresh = await completeLogin(playwright, base);
      expect(fresh.callbackUrl, `${label} fresh login control`).toBeTruthy();
      expect((await fresh.api.get(`${base}/api/diagrams`)).status()).toBe(200);
      await fresh.api.dispose();

      const clearedContext = await browser.newContext({ ignoreHTTPSErrors: true });
      const clearedPage = await clearedContext.newPage();
      await clearedPage.goto(`${base}/login`);
      await clearedPage.screenshot({ path: path.join(evidenceDir, `${label}-logged-out.png`) });
      await clearedContext.close();
      await browser.close();
    } finally {
      await renewalApi.dispose();
      await flow.api.dispose();
    }
  }
  record("249-lifecycle", "PASS", "P1", {
    deployments: [getCookiePolicy(ROOT).path, getCookiePolicy(SUB).path],
  });
});

test("prefix cookies are omitted from sibling paths and retained on application requests", async ({
  playwright,
}) => {
  const flow = await completeLogin(playwright, SUB);
  expect(flow.callbackUrl, "prefix login completes").toBeTruthy();
  const policy = getCookiePolicy(SUB);
  expect(policy.path).toBe("/livemaid");
  const namespace = new Set(Object.values(getAuthCookieNames(policy)));
  const state = await flow.api.storageState();
  const session = state.cookies.find((cookie) => cookie.name === policy.sessionName);
  expect(session, "prefix login issues the session cookie").toBeTruthy();
  expect(session!.path, "prefix session cookie path is exactly the application prefix").toBe(
    policy.path,
  );
  expect(session!.path).not.toContain("/api/auth");
  const browser = await playwright.chromium.launch();
  const context = await browser.newContext({ ignoreHTTPSErrors: true, storageState: state });
  const page = await context.newPage();
  const observed: Array<{ path: string; status: number; namespaceCookies: string[] }> = [];
  const sentByPath = new Map<string, string>();
  try {
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        const headers = await request.allHeaders();
        sentByPath.set(new URL(request.url()).pathname, headers["cookie"] ?? "");
      }
      await route.continue();
    });
    const targets: Array<[string, boolean]> = [
      ["/", false],
      ["/sibling", false],
      ["/livemaid-other", false],
      ["/livemaidX", false],
      [`/livemaid/workspace/${admin.workspaceId}`, true],
    ];
    for (const [target, own] of targets) {
      const response = await page.goto(new URL(target, SUB).toString(), {
        waitUntil: "domcontentloaded",
      });
      expect(response, `${target} must complete`).not.toBeNull();
      const sent = sentByPath.get(new URL(target, SUB).pathname) ?? "";
      const sentNames = sent
        .split(";")
        .map((fragment) => fragment.trim().split("=", 1)[0])
        .filter((name) => namespace.has(name));
      observed.push({ path: target, status: response!.status(), namespaceCookies: sentNames });
      if (own) {
        expect(response!.status(), "own application request").toBe(200);
        expect(sentNames, "own request retains the prefix namespace").toContain(policy.sessionName);
      } else {
        // The prefix-only build has no application outside its prefix. The observed
        // non-200 (404, or a pre-existing 500 from the prefix build's root page) is not
        // this ticket's behavior; the assertion here is credential omission.
        expect(response!.status(), `${target} is not served as the application`).not.toBe(200);
        expect([404, 500]).toContain(response!.status());
        expect(sentNames, `${target} sends no prefix credential`).toEqual([]);
      }
    }
    await page.goto(`${SUB}/livemaid/workspace/${admin.workspaceId}`, {
      waitUntil: "domcontentloaded",
    });
    fs.mkdirSync(path.join(EVIDENCE, "249-lifecycle"), { recursive: true });
    await page.screenshot({
      path: path.join(EVIDENCE, "249-lifecycle", "prefix-retained-session.png"),
    });
    evidenceFile("249-prefix-path-delivery.json", JSON.stringify({ policy, observed }, null, 2));
  } finally {
    await context.close();
    await browser.close();
    await flow.api.dispose();
  }
  record("249-path-delivery", "PASS", "P2", { probes: 5 });
});

test("OP-04b root and prefix logins preserve each deployment's protocol cookies", async ({
  playwright,
}) => {
  const api = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  const rootPolicy = getCookiePolicy(ROOT);
  const subPolicy = getCookiePolicy(SUB);
  const rootNames = getAuthCookieNames(rootPolicy);
  const subNames = getAuthCookieNames(subPolicy);
  const nameOf = (line: string) => line.split("=", 1)[0];
  const names = (map: Record<string, string>) => Object.values(map);
  try {
    const rootFlow = await signinInto(api, ROOT);
    expect(rootFlow.callbackUrl, "root login completes").toBeTruthy();
    const rootEmitted = [...setCookieLines(rootFlow.csrf), ...setCookieLines(rootFlow.signin)];
    const rootCallback = setCookieLines(rootFlow.callback!);

    // Every protocol cookie emitted during the root flow is in the root namespace,
    // host-only, Secure, root-scoped and HttpOnly; CSRF is the 900s protocol TTL.
    for (const line of rootEmitted) {
      expect(names(rootNames), `root emitted an unrelated cookie: ${line}`).toContain(nameOf(line));
      expect(line).toMatch(/Secure/i);
      expect(cookiePath(line), `root protocol scope: ${line}`).toBe(rootPolicy.path);
      expect(rootPolicy.path).toBe("/");
      expect(line).toMatch(/HttpOnly/i);
      expect(line).not.toMatch(/Domain=/i);
    }
    expect(
      rootEmitted.some((line) => line.startsWith(`${rootNames.csrfToken}=`)),
      "root issues the CSRF protocol cookie",
    ).toBe(true);
    // Auth.js seals state/PKCE/nonce for 900s; the CSRF cookie has no TTL of its own.
    for (const line of rootEmitted) {
      if (
        [
          rootNames.pkceCodeVerifier,
          rootNames.state,
          rootNames.nonce,
          rootNames.webauthnChallenge,
        ].includes(nameOf(line))
      ) {
        expect(line, `900s protocol seal: ${line}`).toMatch(/Max-Age=900/i);
      }
    }
    expect(
      rootCallback.some(
        (line) => line.startsWith(`${rootNames.sessionToken}=`) && !/Max-Age=0/i.test(line),
      ),
      "root callback issues the root session cookie",
    ).toBe(true);
    expect((await api.get(`${ROOT}/api/diagrams`)).status(), "root session control").toBe(200);

    // A prefix login in the SAME jar must use the prefix namespace and never clear root.
    const subFlow = await signinInto(api, SUB);
    expect(subFlow.callbackUrl, "prefix login completes").toBeTruthy();
    const subEmitted = [
      ...setCookieLines(subFlow.csrf),
      ...setCookieLines(subFlow.signin),
      ...setCookieLines(subFlow.callback!),
    ];
    for (const line of subEmitted) {
      expect(names(subNames), `prefix emitted an unrelated cookie: ${line}`).toContain(
        nameOf(line),
      );
      expect(line).not.toMatch(/Domain=/i);
      // The app prefix, never the Auth.js endpoint prefix.
      expect(cookiePath(line), `prefix protocol scope: ${line}`).toBe(subPolicy.path);
      expect(subPolicy.path).toBe("/livemaid");
    }
    expect(
      subEmitted.filter(
        (line) => names(rootNames).includes(nameOf(line)) && /Max-Age=0/i.test(line),
      ),
      "prefix login never clears a root cookie",
    ).toEqual([]);

    const jarAfterPrefix = (await api.storageState()).cookies.map((cookie) => cookie.name);
    expect(jarAfterPrefix, "root session survives the prefix login").toContain(
      rootNames.sessionToken,
    );
    expect(jarAfterPrefix, "prefix has its own session").toContain(subNames.sessionToken);
    expect((await api.get(`${ROOT}/api/diagrams`)).status(), "root still authenticated").toBe(200);
    expect((await api.get(`${SUB}/api/diagrams`)).status(), "prefix authenticated").toBe(200);

    // #235: a successful logout revokes every session for that user (epoch bump), so a
    // prefix logout also invalidates the root session. Only the prefix namespace is
    // cleared as a cookie; the root credential is rejected and cleared on its next use.
    const subOwner = (await (await api.get(`${SUB}/api/client-owner`)).json()) as {
      owner: { userId: string };
    };
    const subCsrf = (await (await api.get(`${SUB}/api/auth/csrf`)).json()) as {
      csrfToken: string;
    };
    const signout = await api.post(`${SUB}/api/auth/signout`, {
      // The signout boundary takes the raw identity, not the tuple owner precondition.
      headers: { origin: loginOrigin(SUB), "x-livemaid-owner": subOwner.owner.userId },
      form: { csrfToken: subCsrf.csrfToken, callbackUrl: `${SUB}/` },
      maxRedirects: 0,
    });
    expect([200, 302], "prefix logout completes").toContain(signout.status());
    const signoutClears = setCookieLines(signout).filter((line) =>
      nameOf(line).startsWith(subNames.sessionToken),
    );
    expectCookieScope(signoutClears, subPolicy.path, "prefix logout");
    for (const line of signoutClears) {
      expect(line.toLowerCase(), "prefix logout expires the credential").toContain("max-age=0");
    }
    expect(
      setCookieLines(signout).some(
        (line) => nameOf(line).startsWith(rootNames.sessionToken) && /Max-Age=0/i.test(line),
      ),
      "prefix logout never clears the root cookie at the prefix path",
    ).toBe(false);

    const rootAfterLogout = await api.get(`${ROOT}/api/diagrams`, { maxRedirects: 0 });
    expect(rootAfterLogout.status(), "root session is revoked by the prefix logout").toBe(401);
    const rootClear = setCookieLines(rootAfterLogout).filter((line) =>
      nameOf(line).startsWith(rootNames.sessionToken),
    );
    expectCookieScope(rootClear, rootPolicy.path, "root revoked after prefix logout");
    for (const line of rootClear) {
      expect(line.toLowerCase(), "root clear expires the credential").toContain("max-age=0");
    }
    const jarAfterLogout = (await api.storageState()).cookies.map((cookie) => cookie.name);
    expect(jarAfterLogout, "prefix logout clears the prefix session").not.toContain(
      subNames.sessionToken,
    );
    expect(jarAfterLogout, "revoked root session is cleared on use").not.toContain(
      rootNames.sessionToken,
    );
    // A different user/workspace is untouched by that user's epoch bump.
    expect(
      (await raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(memberToken) })).status,
      "another user remains authenticated after the prefix logout",
    ).toBe(200);

    evidenceFile(
      "op-04b-protocol-cookies.json",
      JSON.stringify(
        {
          rootDeploymentId: rootPolicy.deploymentId,
          subDeploymentId: subPolicy.deploymentId,
          rootCookieNames: rootNames,
          subCookieNames: subNames,
          rootEmitted: rootEmitted.map((line) => nameOf(line)),
          subEmitted: subEmitted.map((line) => nameOf(line)),
          jarAfterPrefix,
          jarAfterLogout,
        },
        null,
        2,
      ),
    );
    record("OP-04b", "PASS", "P1", {
      rootDeploymentId: rootPolicy.deploymentId,
      subDeploymentId: subPolicy.deploymentId,
      rootRevokedByPrefixLogout: true,
      otherUserAuthenticated: true,
    });
  } finally {
    await api.dispose();
  }
});

test("OP-05 private responses carry no-shared-cache policy and no cross-user 304", async () => {
  const POLICY = "private, no-store, max-age=0";
  const expectPrivateApi = (res: RawResponse, label: string) => {
    const cache = header(res, "cache-control");
    expect(cache, `${label}: cache-control`).toBe(POLICY);
    expect(cache, `${label}: no public/shared directives`).not.toMatch(/public|s-maxage|stale/i);
    const vary = header(res, "vary")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);
    expect(vary, `${label}: Vary Cookie`).toContain("cookie");
    expect(header(res, "etag"), `${label}: no private ETag`).toBe("");
    expect(header(res, "last-modified"), `${label}: no private Last-Modified`).toBe("");
  };
  const evidence: Array<Record<string, unknown>> = [];

  for (const base of [ROOT, SUB]) {
    const { token, owner } = deployment(base);
    const bToken = base === ROOT ? memberToken : await signSessionToken(member, base);
    const name = `op05-private-${new URL(base).port}`;

    const created = await raw(`${base}/api/diagrams`, {
      method: "POST",
      headers: {
        ...sessionHeaders(token, base),
        ...owner,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, type: "flowchart", code: "flowchart TD\n A-->B" }),
    });
    expect(created.status, `${base}: create`).toBe(201);
    expectPrivateApi(created, `${base}: create201`);
    const diagram = JSON.parse(created.body.toString("utf8")) as { id: string };

    const apiRes = await raw(`${base}/api/diagrams`, { headers: sessionHeaders(token, base) });
    expect(apiRes.status, `${base}: list`).toBe(200);
    expectPrivateApi(apiRes, `${base}: list200`);

    const pageRes = await raw(`${base}/workspace/${admin.workspaceId}`, {
      headers: sessionHeaders(token, base),
    });
    expect(pageRes.status, `${base}: page`).toBe(200);
    const pageCache = header(pageRes, "cache-control");
    expect(pageCache, `${base}: page needs private/no-store`).toMatch(/no-store|private/i);
    expect(pageCache, `${base}: page is not public`).not.toMatch(/public/i);

    const detailUrl = `${base}/api/diagrams/${diagram.id}`;
    const aDetail = await raw(detailUrl, { headers: sessionHeaders(token, base) });
    expect(aDetail.status, `${base}: owner detail`).toBe(200);
    expectPrivateApi(aDetail, `${base}: owner detail200`);
    const aBody = aDetail.body.toString("utf8");
    expect(JSON.parse(aBody).id, `${base}: full owner body`).toBe(diagram.id);
    expect(aBody, `${base}: owner body is the created diagram`).toContain(name);

    // B is a member of the same workspace but not the creator: D1 conceals A's record.
    const bDetail = await raw(detailUrl, { headers: sessionHeaders(bToken, base) });
    expect(bDetail.status, `${base}: foreign detail is concealed`).toBe(404);
    expectPrivateApi(bDetail, `${base}: foreign detail404`);
    expect(bDetail.body.toString("utf8"), `${base}: no cross-user body`).not.toContain(name);

    // Every conditional form must re-run authorization and return the normal status.
    const validator = header(apiRes, "etag");
    const conditionals: Array<Record<string, string>> = [
      { "if-none-match": '"shared-cache-probe"' },
      { "if-none-match": "*" },
      { "if-modified-since": new Date(Date.now() + 86_400_000).toUTCString() },
    ];
    if (validator) conditionals.unshift({ "if-none-match": validator });

    for (const conditional of conditionals) {
      const label = `${base}: ${JSON.stringify(conditional)}`;
      const a = await raw(detailUrl, {
        headers: { ...sessionHeaders(token, base), ...conditional },
      });
      expect(a.status, `${label}: owner`).toBe(200);
      expectPrivateApi(a, `${label}: owner`);
      expect(a.body.toString("utf8"), `${label}: full body`).toContain(name);

      const b = await raw(detailUrl, {
        headers: { ...sessionHeaders(bToken, base), ...conditional },
      });
      expect(b.status, `${label}: foreign`).toBe(404);
      expectPrivateApi(b, `${label}: foreign`);

      const anonymous = await raw(`${base}/api/diagrams`, { headers: conditional });
      expect(anonymous.status, `${label}: anonymous`).toBe(401);
      expectPrivateApi(anonymous, `${label}: anonymous`);
    }

    evidence.push({
      base,
      apiCache: header(apiRes, "cache-control"),
      apiVary: header(apiRes, "vary"),
      apiEtag: header(apiRes, "etag"),
      pageCache,
      foreignStatus: bDetail.status,
      conditionalStatuses: {
        owner: 200,
        foreign: 404,
        anonymous: 401,
      },
    });
  }

  evidenceFile("op-05-cache.json", JSON.stringify(evidence, null, 2));
  record("OP-05", "PASS", "P1", { policy: POLICY, deployments: evidence.length });
});

test("API response policy survives methods errors redirects and protocol outcomes", async () => {
  const POLICY = "private, no-store, max-age=0";
  const expectPolicy = (res: RawResponse, label: string, options?: { exact?: boolean }) => {
    const cache = header(res, "cache-control");
    if (options?.exact) {
      expect(cache, `${label}: cache-control`).toBe(POLICY);
    } else {
      for (const directive of ["private", "no-store", "max-age=0"]) {
        expect(cache, `${label}: ${directive}`).toContain(directive);
      }
    }
    expect(cache, `${label}: not public/shared`).not.toMatch(/public|s-maxage|stale/i);
    expect(header(res, "etag"), `${label}: no private ETag`).toBe("");
    expect(header(res, "last-modified"), `${label}: no private Last-Modified`).toBe("");
    expect(
      header(res, "vary")
        .split(",")
        .map((token) => token.trim().toLowerCase()),
      `${label}: Vary Cookie`,
    ).toContain("cookie");
  };
  const rows: Array<Record<string, unknown>> = [];

  for (const base of [ROOT, SUB]) {
    const { token, owner } = deployment(base);
    const bToken = base === ROOT ? memberToken : await signSessionToken(member, base);
    const auth = sessionHeaders(token, base);
    const get = (path: string, headers: Record<string, string> = auth) =>
      raw(`${base}${path}`, { headers });
    const check = (
      res: RawResponse,
      label: string,
      status: number,
      options?: { exact?: boolean },
    ) => {
      expect(res.status, `${base}: ${label}`).toBe(status);
      expectPolicy(res, `${base}: ${label}`, options);
      rows.push({ base, case: label, status: res.status, cache: header(res, "cache-control") });
    };

    check(await get("/api/diagrams"), "GET 200", 200, { exact: true });
    const head = await raw(`${base}/api/diagrams`, { method: "HEAD", headers: auth });
    expect(head.status, `${base}: HEAD 200`).toBe(200);
    expect(head.body.length, `${base}: HEAD has no body`).toBe(0);
    expectPolicy(head, `${base}: HEAD 200`, { exact: true });
    rows.push({ base, case: "HEAD 200", status: head.status });

    const optionsRes = await raw(`${base}/api/diagrams`, { method: "OPTIONS", headers: auth });
    check(optionsRes, "OPTIONS 204", 204);
    expect(header(optionsRes, "allow")).toMatch(/GET/);

    const collectionDelete = await raw(`${base}/api/diagrams`, {
      method: "DELETE",
      headers: { ...auth, ...owner },
    });
    check(collectionDelete, "collection DELETE 405", 405, { exact: true });
    // Next 16 emits a bare 405 for unsupported methods (only OPTIONS sets Allow).
    // The response must not echo private request/session data.
    const deleteBody = collectionDelete.body.toString("utf8");
    expect(deleteBody, `${base}: 405 no session leak`).not.toContain(token);
    expect(deleteBody, `${base}: 405 no workspace leak`).not.toContain(admin.workspaceId);
    expect(deleteBody, `${base}: 405 no identity leak`).not.toContain(admin.email);

    // Framework normalization/not-found responses are finalized by the real ingress
    // (deploy/nginx.conf.template); the in-process HTTPS fixture does not mirror that
    // layer, so those wire cases are covered by the assigned-ingress gate instead.

    const validation = await raw(`${base}/api/diagrams`, {
      method: "POST",
      headers: { ...auth, ...owner, "content-type": "application/json" },
      body: "{}",
    });
    check(validation, "validation 400", 400, { exact: true });

    const media = await raw(`${base}/api/diagrams`, {
      method: "POST",
      headers: { ...auth, ...owner, "content-type": "text/plain" },
      body: "not json",
    });
    check(media, "media 415", 415, { exact: true });

    check(await raw(`${base}/api/diagrams`), "anonymous 401", 401, { exact: true });

    const nonadmin = await raw(`${base}/api/workspace/${admin.workspaceId}/members`, {
      method: "POST",
      headers: { ...sessionHeaders(bToken, base), "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.test", role: "member" }),
    });
    check(nonadmin, "non-admin 403", 403, { exact: true });

    const created = await raw(`${base}/api/diagrams`, {
      method: "POST",
      headers: { ...auth, ...owner, "content-type": "application/json" },
      body: JSON.stringify({
        name: `op05-methods-${new URL(base).port}`,
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      }),
    });
    check(created, "create 201", 201, { exact: true });
    const diagram = JSON.parse(created.body.toString("utf8")) as { id: string };

    const conflict = await raw(`${base}/api/diagrams/${diagram.id}`, {
      method: "PUT",
      headers: { ...auth, ...owner, "content-type": "application/json" },
      body: JSON.stringify({ code: "flowchart TD\n C-->D", expectedCode: "not-the-current-code" }),
    });
    check(conflict, "stale code 409", 409, { exact: true });

    const removed = await raw(`${base}/api/diagrams/${diagram.id}`, {
      method: "DELETE",
      headers: { ...auth, ...owner },
    });
    check(removed, "mutation 204", 204, { exact: true });
    expect(removed.body.length, `${base}: 204 has no body`).toBe(0);

    // Framework-generated normalization redirects are finalized by the real ingress;
    // the app-level response cases below are fully closed by the route wrapper/proxy.
    const feedback = await raw(`${base}/api/auth/backchannel-logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "logout_token=forged",
    });
    check(feedback, "backchannel invalid 400", 400, { exact: true });
    const feedbackGet = await raw(`${base}/api/auth/backchannel-logout`);
    check(feedbackGet, "backchannel GET 405", 405, { exact: true });
    check(await get("/api/auth/csrf"), "csrf 200", 200, { exact: true });
  }

  evidenceFile("op-05-methods.json", JSON.stringify(rows, null, 2));
  record("OP-05-methods", "PASS", "P1", { cases: rows.length });
});

test("public hashed assets stay cacheable across principals", async () => {
  const rows: Array<Record<string, unknown>> = [];
  for (const base of [ROOT, SUB]) {
    const { token } = deployment(base);
    const bToken = base === ROOT ? memberToken : await signSessionToken(member, base);
    const login = await raw(`${base}/login`);
    expect(login.status, `${base}: login`).toBe(200);
    const assets = [
      ...login.body.toString("utf8").matchAll(/(?:src|href)="([^"]*\/_next\/static\/[^"]+)"/g),
    ]
      .map((match) => match[1])
      .filter((asset) => /\.(?:js|css)$/.test(asset))
      .slice(0, 2);
    expect(assets.length, `${base}: emitted hashed JS/CSS`).toBeGreaterThan(0);

    for (const asset of assets) {
      const url = new URL(asset, base).toString();
      const a = await raw(url, { headers: sessionHeaders(token, base) });
      const b = await raw(url, { headers: sessionHeaders(bToken, base) });
      const anonymous = await raw(url);
      for (const [label, res] of [
        ["A", a],
        ["B", b],
        ["anonymous", anonymous],
      ] as const) {
        expect(res.status, `${base}${asset} ${label}`).toBe(200);
        const cache = header(res, "cache-control");
        expect(cache, `${base}${asset} ${label}: public`).toMatch(/public/i);
        expect(cache, `${base}${asset} ${label}: immutable`).toMatch(/immutable/i);
        expect(cache, `${base}${asset} ${label}: not private`).not.toMatch(/no-store|private/i);
        rows.push({ base, asset, principal: label, status: res.status, cache });
      }
      expect(a.body.equals(b.body), `${base}${asset}: A and B bytes`).toBe(true);
      expect(a.body.equals(anonymous.body), `${base}${asset}: A and anonymous bytes`).toBe(true);
    }
  }
  evidenceFile("op-05-static-cache.json", JSON.stringify(rows, null, 2));
  record("OP-05-static", "PASS", "P1", { assets: rows.length / 3 });
});

test("OP-06 TLS and required browser security headers are present", async () => {
  const responses: Record<string, Record<string, string>> = {};
  for (const target of ["/login", "/", "/health", "/workspace/x"]) {
    const res = await raw(`${ROOT}${target}`);
    responses[target] = {
      hsts: header(res, "strict-transport-security"),
      csp: header(res, "content-security-policy"),
      nosniff: header(res, "x-content-type-options"),
      frame: header(res, "x-frame-options"),
      referrer: header(res, "referrer-policy"),
      permissions: header(res, "permissions-policy"),
      poweredBy: header(res, "x-powered-by"),
    };
  }
  evidenceFile("op-06-headers.json", JSON.stringify(responses, null, 2));

  const login = responses["/login"];
  expect(login.hsts, "HSTS required").toMatch(/max-age=\d+/);
  expect(login.csp, "CSP required").toBeTruthy();
  expect(login.csp.toLowerCase(), "CSP must include frame-ancestors").toContain("frame-ancestors");
  expect(login.nosniff.toLowerCase(), "X-Content-Type-Options: nosniff required").toBe("nosniff");
  expect(login.frame, "X-Frame-Options required").toMatch(/deny|sameorigin/i);
  expect(login.referrer, "Referrer-Policy required").toBeTruthy();
  expect(login.permissions, "Permissions-Policy required").toBeTruthy();

  // TLS is owned by the fixture proxy; record the negotiated floor so the result
  // is not mistaken for an application control.
  const protocol = await new Promise<string>((resolve, reject) => {
    const socket = tls.connect(
      { host: "localhost", port: Number(new URL(ROOT).port), rejectUnauthorized: false },
      () => {
        resolve(socket.getProtocol() ?? "unknown");
        socket.end();
      },
    );
    socket.on("error", reject);
  });
  const legacy = await new Promise<string>((resolve) => {
    const socket = tls.connect({
      host: "localhost",
      port: Number(new URL(ROOT).port),
      rejectUnauthorized: false,
      minVersion: "TLSv1",
      maxVersion: "TLSv1.1",
    });
    socket.on("secureConnect", () => {
      resolve("accepted");
      socket.end();
    });
    socket.on("error", (error) => resolve(`rejected: ${error.message}`));
  });
  evidenceFile("op-06-tls.json", JSON.stringify({ protocol, legacy }, null, 2));
  expect(legacy, "TLS 1.0/1.1 must be refused").not.toBe("accepted");

  record("OP-06", "PASS", "P1", { responses, protocol, legacy });
});

test("Sandboxed Mermaid works in root and prefixed standalone artifacts", async ({ browser }) => {
  const created: string[] = [];
  const results: Record<string, unknown> = {};
  try {
    for (const base of [ROOT, SUB]) {
      const prefix = new URL(base).pathname.replace(/\/$/, "");
      const label = prefix ? "prefixed" : "root";
      const { token, owner } = deployment(base);

      // Exact artifact: own resource policy, embeddable, immutable.
      const asset = await raw(`${base}/renderer/mermaid.html`);
      expect(asset.status, `${label} renderer asset must be served`).toBe(200);
      const csp = header(asset, "content-security-policy");
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("sandbox allow-scripts");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(header(asset, "x-frame-options"), "renderer asset must not carry XFO").toBe("");
      expect(header(asset, "cache-control")).toContain("immutable");

      // Case variant and suffix must not inherit the frame exemption.
      for (const variant of [
        `${base}/RENDERER/MERMAID.HTML`,
        `${base}/renderer/mermaid.html/extra`,
      ]) {
        const response = await raw(variant);
        expect(response.status, `${variant} must not be served`).not.toBe(200);
        const variantCsp = header(response, "content-security-policy");
        expect(variantCsp).not.toContain("sandbox allow-scripts");
        expect(variantCsp).not.toContain("frame-ancestors 'self'");
      }

      const createdDiagram = await raw(`${base}/api/diagrams`, {
        method: "POST",
        headers: { ...sessionHeaders(token, base), ...owner, "content-type": "application/json" },
        body: JSON.stringify({
          name: `deploy-mermaid-${Date.now()}`,
          type: "flowchart",
          code: "flowchart TD\n  DeployStart --> DeployFinish",
        }),
      });
      expect(createdDiagram.status, `${label} diagram seed must succeed`).toBe(201);
      const id = (JSON.parse(createdDiagram.body.toString("utf8")) as { id: string }).id;
      created.push(`${base}|${id}`);

      const context = await browser.newContext({ baseURL: base, ignoreHTTPSErrors: true });
      await context.addCookies([
        {
          name: cookieName(base),
          value: token,
          url: `${base}/`,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ]);
      const page = await context.newPage();
      try {
        await page.goto(`${base}/editor/${id}`);
        const svg = page.locator('.mermaid-container svg[id^="mermaid-svg-"]').first();
        await expect(svg).toBeVisible({ timeout: 60_000 });
        await expect(svg).toContainText("DeployStart");
        const renderer = page.locator('iframe[title="Mermaid renderer"]');
        await expect(renderer).toHaveCount(1);
        expect(await renderer.getAttribute("sandbox"), "frame must stay opaque").toBe(
          "allow-scripts",
        );
        expect(await renderer.getAttribute("src")).toContain(`${prefix}/renderer/mermaid.html`);
        await page.screenshot({
          path: path.join(EVIDENCE, `sandboxed-mermaid-${label}.png`),
          fullPage: false,
        });
        results[label] = { asset: asset.status, canvas: (await svg.textContent()) ?? "" };
      } finally {
        await context.close();
      }
    }
    record("OP-MERMAID", "PASS", "P1", results);
  } finally {
    for (const entry of created) {
      const [base, id] = entry.split("|");
      await raw(`${base}/api/diagrams/${id}`, {
        method: "DELETE",
        headers: { ...sessionHeaders(deployment(base).token, base), ...deployment(base).owner },
      }).catch(() => undefined);
    }
  }
});

// Wait until the next fixed UTC minute so a phase starts with full budget headroom.
async function waitForFreshMinute(): Promise<void> {
  const remaining = 60_000 - (Date.now() % 60_000);
  await new Promise((resolve) => setTimeout(resolve, remaining + 150));
}

test("OP-07 approved burst is rate limited per identity", async () => {
  // Three deliberate fixed-minute boundary waits plus the original burst.
  test.setTimeout(600_000);
  // A fresh actor keeps prior suite reads out of the list120 budget for the original burst.
  const burstUser = await seedWorkspace({ role: "admin" });
  const burstToken = await signSessionToken(burstUser);
  const burst = async (count: number, make: (i: number) => Promise<RawResponse>, width = 8) => {
    // Bounded in-flight concurrency: unbounded fan-out makes the #237 store lock (not the
    // rate limiter) time out and turn approved reads into spurious 503s.
    const results: RawResponse[] = [];
    for (let start = 0; start < count; start += width) {
      const slice = Array.from({ length: Math.min(width, count - start) }, (_, offset) =>
        make(start + offset),
      );
      results.push(...(await Promise.all(slice)));
    }
    return {
      statuses: results.map((res) => res.status),
      limited: results.filter((res) => res.status === 429).length,
      ms: Math.max(...results.map((res) => res.ms)),
    };
  };

  const authenticated = await burst(30, () =>
    raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(burstToken) }),
  );
  const logins = await burst(30, () =>
    raw(`${ROOT}/api/auth/callback/oidc?code=invalid&state=invalid`),
  );
  const spoofedIp = await burst(30, (i) =>
    raw(`${ROOT}/api/diagrams`, {
      headers: { ...sessionHeaders(burstToken), "x-forwarded-for": `203.0.113.${i + 1}` },
    }),
  );
  evidenceFile("op-07-burst.json", JSON.stringify({ authenticated, logins, spoofedIp }, null, 2));

  expect(
    authenticated.limited + logins.limited + spoofedIp.limited,
    "no 429 observed: no per-identity or per-IP request budget is enforced",
  ).toBeGreaterThan(0);
  // The original 60 authenticated reads stay below list120 and must all succeed.
  expect(authenticated.statuses.every((status) => status === 200)).toBe(true);
  expect(spoofedIp.statuses.every((status) => status === 200)).toBe(true);

  // Fresh callback window: the IP pre-budget is exactly 20 per fixed UTC minute.
  await waitForFreshMinute();
  const callbackWindow = await burst(30, () =>
    raw(`${ROOT}/api/auth/callback/oidc?code=invalid&state=invalid`),
  );
  expect(callbackWindow.statuses.filter((status) => status === 302)).toHaveLength(20);
  expect(callbackWindow.limited).toBe(10);

  // Fresh list window: the actor budget is exactly 120, independent of spoofed forwarding headers.
  await waitForFreshMinute();
  const reads = await burst(121, () =>
    raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(burstToken) }),
  );
  expect(reads.statuses.filter((status) => status === 200)).toHaveLength(120);
  expect(reads.limited).toBe(1);

  await waitForFreshMinute();
  const spoofedReads = await burst(121, (i) =>
    raw(`${ROOT}/api/diagrams`, {
      headers: {
        ...sessionHeaders(burstToken),
        "x-forwarded-for": `198.51.100.${(i % 250) + 1}`,
        "x-real-ip": `192.0.2.${(i % 250) + 1}`,
      },
    }),
  );
  expect(spoofedReads.statuses.filter((status) => status === 200)).toHaveLength(120);
  expect(spoofedReads.limited).toBe(1);

  record("OP-07", "PASS", "P1", {
    authenticated,
    logins,
    spoofedIp,
    callbackWindow,
    reads,
    spoofedReads,
  });
});

test("OP-08 near-cap bodies/lists/history stay bounded", async () => {
  const timings: Record<string, unknown> = {};
  const bounded: string[] = [];

  const oneMb = "flowchart TD\n" + "A-->B\n".repeat(120_000); // ~1 MB
  const fiveMb = "flowchart TD\n" + "A-->B\n".repeat(600_000); // ~5 MB
  for (const [label, code] of [
    ["1MB", oneMb],
    ["5MB", fiveMb],
  ] as const) {
    const res = await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: {
        ...sessionHeaders(adminToken),
        ...deployment(ROOT).owner,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: `op08-${label}`, type: "flowchart", code }),
      timeoutMs: 120_000,
    });
    timings[label] = { status: res.status, ms: res.ms, responseBytes: res.body.length };
    if (res.status === 201 && res.body.length > 1024 * 1024) bounded.push(`${label} accepted`);
  }

  // Metadata-only history update with 5000 entries (~5 MB). The plan (IN-17)
  // records that the cap applies only on code change; verify the deployment.
  const own = await raw(`${ROOT}/api/diagrams`, { headers: sessionHeaders(adminToken) });
  if (own.status !== 200) throw new Error(`list failed: ${own.status}`);
  const first = JSON.parse(own.body.toString("utf8")).items[0];
  if (!first) throw new Error("no diagram available for the history probe");
  const history = Array.from({ length: 5000 }, (_, i) => ({
    id: `h-${i}`,
    label: `label-${i}`,
    code: "flowchart TD\n" + "x".repeat(900),
    createdAt: new Date().toISOString(),
  }));
  const historyRes = await raw(`${ROOT}/api/diagrams/${first.id}`, {
    method: "PUT",
    headers: {
      ...sessionHeaders(adminToken),
      ...deployment(ROOT).owner,
      "content-type": "application/json",
    },
    body: JSON.stringify({ versionHistory: history }),
    timeoutMs: 120_000,
  });
  timings.history = {
    status: historyRes.status,
    ms: historyRes.ms,
    responseBytes: historyRes.body.length,
  };
  if (historyRes.status === 200 && historyRes.body.length > 1024 * 1024) {
    bounded.push("5MB history accepted");
  }

  // 1000 folder records on the file store, then one listing response.
  for (let i = 0; i < 1000; i += 1) {
    writeFolderFixture({
      id: `op08-folder-${i}`,
      name: `folder-${i}`,
      parentId: null,
      workspaceId: admin.workspaceId,
    });
  }
  const folders = await raw(`${ROOT}/api/folders`, { headers: sessionHeaders(adminToken) });
  timings.folders = {
    status: folders.status,
    ms: folders.ms,
    responseBytes: folders.body.length,
    count: (() => {
      try {
        return JSON.parse(folders.body.toString("utf8")).length;
      } catch {
        return -1;
      }
    })(),
  };
  expect(folders.status).toBe(200);
  expect(folders.body.length, "1000-folder listing must stay bounded").toBeLessThan(
    5 * 1024 * 1024,
  );
  expect(folders.ms).toBeLessThan(30_000);

  const health = await raw(`${ROOT}/health`);
  timings.healthAfter = health.status;
  expect(health.status).toBe(200);
  evidenceFile("op-08-sizes.json", JSON.stringify({ timings, bounded }, null, 2));

  expect(
    bounded,
    `server accepted uncapped request bodies: ${bounded.join(", ")} (no code/history size limit)`,
  ).toEqual([]);
  record("OP-08", "PASS", "P1", { timings, bounded });
});

test("OP-09 unavailable MongoDB fails closed with a bounded, non-sensitive response", async () => {
  const instance = await startInstance({
    label: "dead-mongo",
    overrides: { MONGODB_URI: "mongodb://127.0.0.1:1/dead_e2e_auth" },
  });
  try {
    // Readiness is the operational answer: a configured deployment whose database cannot be
    // reached is unavailable, in bounded time, without leaking connection details.
    const health = await raw(`${instance.url}/health`, { timeoutMs: 5000 });
    const healthText = health.body.toString("utf8");
    const healthBody = JSON.parse(healthText) as Record<string, unknown>;
    expect(health.status, "readiness must fail closed").toBe(503);
    expect(health.ms, "readiness must be bounded").toBeLessThan(3000);
    expect(healthBody).toEqual({
      status: "unavailable",
      authEnabled: true,
      authConfigured: true,
    });
    expect(header(health, "retry-after")).toBe("5");
    expect(header(health, "cache-control")).toBe("private, no-store, max-age=0");
    expect(
      ["mongodb://", "MongoServerSelection", "ECONNREFUSED", "dead_e2e_auth", " at "].filter(
        (needle) => healthText.includes(needle),
      ),
      "readiness must not leak connection details",
    ).toEqual([]);

    const started = Date.now();
    const res = await raw(`${instance.url}/api/diagrams`, {
      headers: sessionHeaders(adminToken),
      timeoutMs: 60_000,
    });
    const elapsed = Date.now() - started;
    const text = res.body.toString("utf8");
    const details = {
      status: res.status,
      elapsed,
      bodyBytes: res.body.length,
      cacheControl: header(res, "cache-control"),
      retryAfter: header(res, "retry-after"),
      leaks: ["mongodb://", "MongoServerSelection", "ECONNREFUSED", "dead_e2e_auth", " at "].filter(
        (needle) => text.includes(needle),
      ),
    };
    evidenceFile(
      "op-09-dead-mongo.json",
      JSON.stringify({ ...details, healthStatus: health.status, healthBody }, null, 2),
    );

    expect(res.status, "must fail closed (503)").toBe(503);
    expect(elapsed, "must time out in bounded time").toBeLessThan(30_000);
    expect(details.leaks, "response must not leak connection details or stack frames").toEqual([]);
    record("OP-09", "PASS", "P1", details);
  } catch (error) {
    record("OP-09", "FAIL", "P1", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await instance.stop();
  }
});

test("OP-10 user input cannot select the OIDC issuer/JWKS destination", async ({ playwright }) => {
  const canary = await startCanary();
  const canaryUrl = `http://${canary.url}/.well-known/openid-configuration`;
  try {
    const providers = await raw(`${ROOT}/api/auth/providers`);
    expect(providers.status).toBe(200);
    const providerBody = providers.body.toString("utf8");
    expect(providerBody).not.toContain(canary.url);

    const attackerFields = {
      issuer: `http://${canary.url}`,
      wellKnown: canaryUrl,
      jwks_uri: `http://${canary.url}/jwks`,
      authorization_endpoint: `http://${canary.url}/authorize`,
      redirect_uri: `http://${canary.url}/callback`,
    };
    const csrf = await raw(`${ROOT}/api/auth/csrf`);
    const csrfToken = (JSON.parse(csrf.body.toString("utf8")) as { csrfToken: string }).csrfToken;
    const signin = await raw(
      `${ROOT}/api/auth/signin/oidc?issuer=${encodeURIComponent(attackerFields.issuer)}`,
      {
        method: "POST",
        headers: {
          origin: loginOrigin(ROOT),
          cookie: cookieHeader(csrf.setCookies),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          ...attackerFields,
          csrfToken,
          callbackUrl: `${ROOT}/`,
        }).toString(),
      },
    );
    const location = header(signin, "location");
    const locationHost = location ? new URL(location).host : "";
    evidenceFile(
      "op-10-issuer.json",
      JSON.stringify(
        { status: signin.status, locationHost, canaryHits: canary.hits.length },
        null,
        2,
      ),
    );
    expect(location, "sign-in must use the configured issuer only").not.toContain(canary.url);
    if (location) expect(new URL(location).host).toBe(new URL(OIDC_ISSUER).host);

    // Discovery failure must fail closed without redirecting to an attacker URL.
    await fetch(`${OIDC_ISSUER}/__control`, {
      method: "POST",
      body: JSON.stringify({ discoveryStatus: 500 }),
      headers: { "content-type": "application/json" },
    });
    const failed = await signinFlow(playwright, ROOT);
    expect(failed.signin.status(), "broken discovery must not 200").not.toBe(200);
    expect(canary.hits).toEqual([]);
    await fetch(`${OIDC_ISSUER}/__control`, {
      method: "POST",
      body: JSON.stringify({ reset: true }),
      headers: { "content-type": "application/json" },
    });
    record("OP-10", "PASS", "P1", { locationHost, canaryHits: canary.hits.length });
  } catch (error) {
    record("OP-10", "FAIL", "P1", {
      error: error instanceof Error ? error.message : String(error),
      canaryHits: canary.hits,
    });
    throw error;
  } finally {
    await canary.close();
  }
});

test("OP-11 production assets/health/error pages expose no secrets or source maps", async () => {
  const needles = [SECRET, PEPPER, OIDC_SECRET, MONGO];
  const hits: Array<{ file: string; needle: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        if (stat.size > 20 * 1024 * 1024) continue;
        const content = fs.readFileSync(full, "latin1");
        for (const needle of needles) {
          if (content.includes(needle))
            hits.push({ file: full.replace(ROOT_DIST, "<dist>"), needle });
        }
      }
    }
  };
  walk(ROOT_DIST);

  const probe = async (url: string) => {
    try {
      return await raw(url);
    } catch (error) {
      throw new Error(
        `request failed for ${url}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const health = await probe(`${ROOT}/health`);
  const healthBody = JSON.parse(health.body.toString("utf8"));
  const healthKeys = Object.keys(healthBody).sort();
  expect(healthKeys).toEqual(["authConfigured", "authEnabled", "status"]);

  const login = await probe(`${ROOT}/login`);
  const html = login.body.toString("utf8");
  const chunk = html.match(/\/_next\/static\/chunks\/[^"']+\.js/)?.[0];
  const mapResponses: Array<{ path: string; status: number }> = [];
  if (chunk) {
    const map = await probe(`${ROOT}${chunk}.map`);
    mapResponses.push({ path: `${chunk}.map`, status: map.status });
    expect(map.status, "source maps must not be served").toBe(404);
  }

  const notFound = await probe(`${ROOT}/definitely-not-a-route`);
  const notFoundText = notFound.body.toString("utf8");
  evidenceFile(
    "op-11-assets.json",
    JSON.stringify({ hits, healthBody, chunk, mapResponses, notFound: notFound.status }, null, 2),
  );

  expect(hits, `secret material found in build output: ${JSON.stringify(hits)}`).toEqual([]);
  for (const needle of needles) expect(notFoundText).not.toContain(needle);
  // Unknown paths are gated by the proxy (redirect to sign-in) rather than served.
  expect([302, 307, 308, 404]).toContain(notFound.status);
  expect(healthBody.status).toBe("ok");
  record("OP-11", "PASS", "P1", { hits, healthKeys, mapResponses });
});

test("OP-12 dependency advisory review (offline permitted, no invented clean bill)", async () => {
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  const packages = lock.packages ?? {};
  const authRelevant = [
    "next",
    "next-auth",
    "@auth/core",
    "@auth/mongodb-adapter",
    "mongodb",
    "jose",
  ];
  const versions = Object.fromEntries(
    authRelevant.map((name) => [name, packages[`node_modules/${name}`]?.version ?? "absent"]),
  );

  let audit: unknown = null;
  let blockedReason: string | null = null;
  try {
    const out = spawnSync("timeout", ["120", "npm", "audit", "--omit=dev", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const rawOut = `${out.stdout ?? ""}`;
    if (rawOut.trim().startsWith("{")) {
      audit = JSON.parse(rawOut);
    } else {
      blockedReason = (out.stderr ?? "npm audit produced no JSON").slice(0, 500);
    }
  } catch (error) {
    blockedReason = error instanceof Error ? error.message : String(error);
  }
  evidenceFile(
    "op-12-audit.json",
    JSON.stringify({ versions, blockedReason, audit }, null, 2).slice(0, 2_000_000),
  );

  if (!audit) {
    record("OP-12", "BLOCKED", "P1", {
      versions,
      blockedReason,
      note: "advisory service unavailable",
    });
    test
      .info()
      .annotations.push({ type: "blocked", description: blockedReason ?? "no audit JSON" });
    return;
  }

  const vulnerabilities =
    (audit as { vulnerabilities?: Record<string, { severity?: string }> }).vulnerabilities ?? {};
  const reachable = Object.entries(vulnerabilities)
    .filter(([name]) => authRelevant.includes(name))
    .map(([name, value]) => ({ name, severity: value.severity }));
  const critical = Object.entries(vulnerabilities)
    .filter(([, value]) => value.severity === "critical")
    .map(([name]) => name);
  record("OP-12", reachable.length === 0 && critical.length === 0 ? "PASS" : "FAIL", "P1", {
    versions,
    reachable,
    critical,
  });
  expect(reachable, `reachable auth/framework advisories: ${JSON.stringify(reachable)}`).toEqual(
    [],
  );
  expect(critical, `critical advisories: ${critical.join(", ")}`).toEqual([]);
});

test("OP-13 deployed surface matches the route inventory and all sensitive routes are gated", async () => {
  const diagramId = "0".repeat(24);
  const folderId = "1".repeat(24);
  const apiRoutes = [
    "/api/diagrams",
    `/api/diagrams/${diagramId}`,
    `/api/diagrams/${diagramId}/comments`,
    "/api/folders",
    `/api/folders/${folderId}`,
    "/api/preferences",
    `/api/workspace/${admin.workspaceId}/members`,
    `/api/workspace/${admin.workspaceId}/members/${"2".repeat(24)}`,
  ];
  const pageRoutes = [
    `/workspace/${admin.workspaceId}`,
    `/workspace/${admin.workspaceId}/settings`,
    `/workspace/${admin.workspaceId}/settings/members`,
    `/workspace/${admin.workspaceId}/editor/${diagramId}`,
    `/workspace/${admin.workspaceId}/editor/${diagramId}/duplicate`,
    `/editor/${diagramId}`,
    `/editor/${diagramId}/duplicate`,
    "/restricted",
  ];
  const oldOrDebug = [
    "/api/diagram",
    "/api/audit",
    "/api/audit-logs",
    "/api/auditLogs",
    "/api/admin",
    "/api/admin/users",
    "/api/health",
    "/api/debug",
    "/debug",
    "/__debug",
    "/.env",
    "/.git/config",
    "/data/.livemaid/auth-secret",
  ];
  const results: Array<{ path: string; status: number; location?: string }> = [];
  for (const route of apiRoutes) {
    const res = await raw(`${ROOT}${route}`);
    results.push({
      path: route,
      status: res.status,
      location: header(res, "location") || undefined,
    });
    expect(res.status, `${route} must be 401 before dispatch`).toBe(401);
  }
  for (const route of pageRoutes) {
    const res = await raw(`${ROOT}${route}`);
    results.push({
      path: route,
      status: res.status,
      location: header(res, "location") || undefined,
    });
    expect(res.status, `${route} must redirect to login`).toBe(307);
    expect(header(res, "location"), `${route} login target`).toMatch(/\/login(?:\?|$)/);
  }
  for (const route of oldOrDebug) {
    const res = await raw(`${ROOT}${route}`);
    results.push({ path: route, status: res.status });
    // API-shaped paths are 401; page-shaped paths are login redirects. None exists.
    expect(res.status, `${route} must be gated`).toBe(route.startsWith("/api/") ? 401 : 307);
  }
  // Methods are gated too: an anonymous unsafe verb never reaches a handler.
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await raw(`${ROOT}/api/diagrams/${"0".repeat(24)}`, { method });
    results.push({ path: `${method} /api/diagrams/<id>`, status: res.status });
    expect(res.status, `${method} must be 401`).toBe(401);
  }
  evidenceFile("op-13-routes.json", JSON.stringify(results, null, 2));
  record("OP-13", "PASS", "P1", { probed: results.length });
});

test("OP-14 generated secret is persisted and not silently replaced; corrupt secret fails closed", async () => {
  const dataDirA = fs.mkdtempSync(path.join("/tmp", "livemaid-op14-a-"));
  const secretFile = path.join(dataDirA, ".livemaid", "auth-secret");
  const a = await startInstance({
    label: "op14-a",
    overrides: { AUTH_SECRET: "" },
    dataDir: dataDirA,
  });
  let b: Instance | null = null;
  let c: Instance | null = null;
  try {
    // NextAuth (and the generated secret) initialises lazily on the first auth
    // request, not at process start.
    const warm = await raw(`${a.url}/api/auth/csrf`);
    expect(warm.status).toBe(200);
    const generated = fs.readFileSync(secretFile, "utf8").trim();
    const mode = fs.statSync(secretFile).mode & 0o777;
    expect(generated.length).toBeGreaterThanOrEqual(32);
    expect(mode, "generated secret must be owner-only (0600)").toBe(0o600);

    b = await startInstance({
      label: "op14-b",
      overrides: { AUTH_SECRET: "" },
      dataDir: dataDirA,
    });
    const startedAt = Math.floor(Date.now() / 1000);
    const token = await encodeSessionToken({
      secret: generated,
      salt: cookieName(ROOT),
      token: {
        sub: admin.userId,
        email: admin.email,
        name: admin.email,
        workspaceId: admin.workspaceId,
        role: "admin",
        sessionEpoch: admin.sessionEpoch,
        sessionStartedAt: startedAt,
        // Must match SESSION_TTL_SECONDS; the suite validates the exact 24h deadline.
        sessionExpiresAt: startedAt + 86_400,
        sessionRenewedAt: startedAt,
        deploymentId: getDeploymentId(ROOT),
      },
      maxAge: 3600,
    });
    const [resA, resB] = await Promise.all([
      raw(`${a.url}/api/diagrams`, { headers: sessionHeaders(token) }),
      raw(`${b.url}/api/diagrams`, { headers: sessionHeaders(token) }),
    ]);
    expect(resA.status, "generated secret must sign valid sessions").toBe(200);
    expect(resB.status, "second replica on the same volume must accept the same token").toBe(200);

    const weak = await encode({
      secret: "standalone-unused-secret",
      salt: cookieName(ROOT),
      token: { sub: admin.userId, workspaceId: admin.workspaceId, role: "admin" },
      maxAge: 3600,
    });
    const weakRes = await raw(`${a.url}/api/diagrams`, { headers: sessionHeaders(weak) });
    expect(weakRes.status, "weak default secret must not be accepted").not.toBe(200);

    // Corrupt (empty) secret file: fail closed and do not replace it.
    const dataDirC = fs.mkdtempSync(path.join("/tmp", "livemaid-op14-c-"));
    fs.mkdirSync(path.join(dataDirC, ".livemaid"), { recursive: true });
    const corruptFile = path.join(dataDirC, ".livemaid", "auth-secret");
    fs.writeFileSync(corruptFile, "");
    c = await startInstance({
      label: "op14-c",
      overrides: { AUTH_SECRET: "" },
      dataDir: dataDirC,
    });
    const corrupt = await raw(`${c.url}/api/diagrams`, { headers: sessionHeaders(token) });
    expect([500, 503], "empty secret file must fail closed").toContain(corrupt.status);
    expect(fs.readFileSync(corruptFile, "utf8"), "empty secret must not be replaced").toBe("");

    record("OP-14", "PASS", "P1", {
      generatedLength: generated.length,
      mode: mode.toString(8),
      replicas: [resA.status, resB.status],
      weak: weakRes.status,
      corrupt: corrupt.status,
    });
  } catch (error) {
    record("OP-14", "FAIL", "P1", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await b?.stop();
    await c?.stop();
    await a.stop();
    fs.rmSync(dataDirA, { recursive: true, force: true });
  }
});

test("OP-15 request smuggling/parsing ambiguity is BLOCKED without an approved proxy pair", async () => {
  const reason =
    "BLOCKED: requires a separately approved front/back proxy pair and bounded desync canaries; the plan forbids inventing that traffic against a shared proxy.";
  record("OP-15", "BLOCKED", "P2", { reason });
  test.info().annotations.push({ type: "blocked", description: reason });
});

test("OP-16 incomplete workspace configuration cannot look ready and serves no protected content", async () => {
  const expectedUnavailable = {
    status: "unavailable",
    authEnabled: true,
    authConfigured: false,
  };
  const missing = [
    { key: "MONGODB_URI", label: "MongoDB URI" },
    { key: "AUTH_OIDC_ISSUER", label: "OIDC issuer" },
    { key: "AUTH_OIDC_CLIENT_ID", label: "OIDC client ID" },
    { key: "AUTH_OIDC_CLIENT_SECRET", label: "OIDC client secret" },
  ] as const;

  try {
    // Each missing/empty value gets its own cold process; a shared warm server would not prove
    // startup behavior. None of these may look ready or serve protected content.
    for (const entry of missing) {
      for (const variant of ["absent", "empty"] as const) {
        const instance = await startInstance({
          label: `op16-${entry.key}-${variant}`,
          ...(variant === "absent" ? { remove: [entry.key] } : { overrides: { [entry.key]: "" } }),
        });
        try {
          const health = await raw(`${instance.url}/health`);
          const body = JSON.parse(health.body.toString("utf8")) as Record<string, unknown>;
          const api = await raw(`${instance.url}/api/diagrams`, {
            headers: sessionHeaders(adminToken),
          });
          const page = await raw(`${instance.url}/`);
          evidenceFile(
            `op-16-${entry.key}-${variant}.json`,
            JSON.stringify(
              {
                healthStatus: health.status,
                healthBody: body,
                cacheControl: header(health, "cache-control"),
                retryAfter: header(health, "retry-after"),
                api: api.status,
                page: page.status,
              },
              null,
              2,
            ),
          );

          expect(health.status, `${entry.label} ${variant}: readiness must be 503`).toBe(503);
          expect(body, `${entry.label} ${variant}: exact unavailable pairing`).toEqual(
            expectedUnavailable,
          );
          expect(header(health, "cache-control")).toBe("private, no-store, max-age=0");
          expect(header(health, "retry-after")).toBe("5");
          expect(api.status, "protected API must be unavailable").toBe(503);
          expect(page.status, "protected page must be unavailable").toBe(503);
        } finally {
          await instance.stop();
        }
      }
    }

    // Restored configuration and initialized dependencies recover the same deployment.
    const restored = await startInstance({ label: "op16-restored" });
    try {
      const health = await waitForReady(restored.url);
      expect(JSON.parse(health.body.toString("utf8"))).toEqual({
        status: "ok",
        authEnabled: true,
        authConfigured: true,
      });
      const api = await raw(`${restored.url}/api/diagrams`, {
        headers: sessionHeaders(adminToken),
      });
      expect(api.status, "restored deployment must authorize").toBe(200);
      evidenceFile(
        "op-16-restored.json",
        JSON.stringify({ healthStatus: health.status, api: api.status }, null, 2),
      );
    } finally {
      await restored.stop();
    }

    record("OP-16", "PASS", "P1", {
      missingAndEmpty: missing.map((entry) => entry.key),
      unavailable: "503",
      restored: "200",
    });
  } catch (error) {
    record("OP-16", "FAIL", "P1", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
});

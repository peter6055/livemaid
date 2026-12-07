// #247 cookie isolation: two independently keyed deployments on sibling TLS hostnames of the
// same host. Runs only against the disposable fixture produced by
// tests/setup/cookie-isolation-harness.mjs (LIVEMAID_E2E_RUNTIME). A missing fixture fails the
// gate; it is never skipped. No mocks, no cookie stripping, no TLS ignore.
import { expect, test, chromium } from "@playwright/test";
import fs from "node:fs";
import https from "node:https";
import { MongoClient, ObjectId } from "mongodb";
import { encodeSessionToken } from "../../../src/lib/auth/sessionToken";
import { getAuthCookieNames, getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { workspaceOwnerHeader } from "../../setup/owner-request";

const SESSION_TTL_SECONDS = 86_400;

type Runtime = {
  aUrl: string;
  bUrl: string;
  caPath: string;
  spki: string;
  addressA: string;
  addressB: string;
  secretA: string;
  secretB: string;
  mongoA: string;
  mongoB: string;
};

function loadRuntime(): Runtime {
  const file = process.env.LIVEMAID_E2E_RUNTIME;
  if (!file) {
    throw new Error(
      "cookie-isolation fixture is not provisioned; run tests/setup/cookie-isolation-harness.mjs with LIVEMAID_E2E_KEEP=1 and set LIVEMAID_E2E_RUNTIME",
    );
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as Runtime;
}

const runtime = loadRuntime();
const ca = fs.readFileSync(runtime.caPath);

type Seeded = { userId: string; workspaceId: string; email: string };

async function seed(mongoUri: string, label: string): Promise<Seeded> {
  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    expect(db.databaseName, `${label} database suffix`).toMatch(/_e2e_auth$/);
    const now = new Date();
    const userId = new ObjectId();
    const workspaceId = new ObjectId();
    const email = `${label}-${userId.toHexString()}@example.test`;
    await db.collection("workspaces").insertOne({
      _id: workspaceId,
      name: `Cookie isolation ${label}`,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection("users").insertOne({
      _id: userId,
      email,
      name: email,
      active: true,
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection("memberships").insertOne({
      _id: new ObjectId(),
      userId,
      workspaceId,
      role: "admin",
      invitedEmail: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    return { userId: userId.toHexString(), workspaceId: workspaceId.toHexString(), email };
  } finally {
    await client.close();
  }
}

async function sessionEpoch(mongoUri: string, userId: string): Promise<number | undefined> {
  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const user = await client
      .db()
      .collection("users")
      .findOne({ _id: new ObjectId(userId) });
    return user?.sessionEpoch;
  } finally {
    await client.close();
  }
}

type RawResponse = { status: number; setCookies: string[]; body: string };

function raw(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawResponse> {
  const url = new URL(baseUrl);
  const method = options.method ?? "GET";
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string | number> = {
    host: url.host,
    accept: "application/json",
    ...(body
      ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
      : {}),
    ...(method !== "GET" ? { origin: url.origin } : {}),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const targetAddress =
      url.hostname === new URL(runtime.aUrl).hostname ? runtime.addressA : runtime.addressB;
    const request = https.request(
      {
        host: targetAddress,
        servername: url.hostname,
        port: 443,
        path,
        method,
        ca,
        rejectUnauthorized: true,
        headers,
        timeout: 20_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            setCookies: response.headers["set-cookie"] ?? [],
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

type Target = "A" | "B";

function target(side: Target) {
  return side === "A"
    ? { baseUrl: runtime.aUrl, secret: runtime.secretA, mongo: runtime.mongoA }
    : { baseUrl: runtime.bUrl, secret: runtime.secretB, mongo: runtime.mongoB };
}

/** Mint claims with the target's real policy. The fixture sets BASE_URL only for the codec. */
async function mint(
  side: Target,
  seeded: Seeded,
  overrides: Record<string, unknown> = {},
  secret = target(side).secret,
  saltSide: Target = side,
): Promise<{ token: string; name: string; deploymentId: string }> {
  const previous = process.env.BASE_URL;
  const baseUrl = target(side).baseUrl;
  process.env.BASE_URL = baseUrl;
  try {
    const policy = getCookiePolicy(baseUrl);
    const saltPolicy = getCookiePolicy(target(saltSide).baseUrl);
    const startedAt = Math.floor(Date.now() / 1000);
    const token = await encodeSessionToken({
      secret,
      salt: saltPolicy.sessionName,
      token: {
        sub: seeded.userId,
        email: seeded.email,
        workspaceId: seeded.workspaceId,
        role: "admin",
        sessionEpoch: 0,
        sessionStartedAt: startedAt,
        sessionExpiresAt: startedAt + SESSION_TTL_SECONDS,
        sessionRenewedAt: startedAt,
        deploymentId: policy.deploymentId,
        ...overrides,
      },
      maxAge: SESSION_TTL_SECONDS,
    });
    return { token, name: policy.sessionName, deploymentId: policy.deploymentId };
  } finally {
    if (previous === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previous;
  }
}

function cookie(name: string, token: string): Record<string, string> {
  return { cookie: `${name}=${token}` };
}

test.describe.configure({ mode: "serial" });

let a: Seeded;
let b: Seeded;
let aToken: { token: string; name: string; deploymentId: string };
let bToken: { token: string; name: string; deploymentId: string };
let aOwner: Record<string, string>;
let bOwner: Record<string, string>;

test.beforeAll(async () => {
  a = await seed(runtime.mongoA, "iso-a");
  b = await seed(runtime.mongoB, "iso-b");
  aToken = await mint("A", a);
  bToken = await mint("B", b);
  aOwner = workspaceOwnerHeader(a.userId, a.workspaceId, aToken.deploymentId);
  bOwner = workspaceOwnerHeader(b.userId, b.workspaceId, bToken.deploymentId);
});

test("deployment-bound sessions reject legacy and foreign credentials", async () => {
  const control = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(aToken.name, aToken.token),
  });
  expect(control.status, "A control").toBe(200);
  const bControl = await raw(runtime.bUrl, "/api/diagrams", {
    headers: cookie(bToken.name, bToken.token),
  });
  expect(bControl.status, "B control").toBe(200);

  const legacy = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie("next-auth.session-token", aToken.token),
  });
  expect(legacy.status, "legacy cookie name").toBe(401);

  const missingDeployment = await mint("A", a, { deploymentId: undefined });
  const missing = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(missingDeployment.name, missingDeployment.token),
  });
  expect(missing.status, "missing deploymentId").toBe(401);

  const foreignDeployment = await mint("A", a, { deploymentId: bToken.deploymentId });
  const foreign = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(foreignDeployment.name, foreignDeployment.token),
  });
  expect(foreign.status, "foreign deploymentId with the victim key").toBe(401);

  const foreignSalt = await mint("A", a, {}, runtime.secretA, "B");
  const wrongSalt = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(aToken.name, foreignSalt.token),
  });
  expect(wrongSalt.status, "B salt under A name").toBe(401);

  const bAsA = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(bToken.name, bToken.token),
  });
  expect(bAsA.status, "B credential presented to A").toBe(401);

  const anonymousSession = await raw(runtime.aUrl, "/api/auth/session", {
    headers: cookie(aToken.name, missingDeployment.token),
  });
  expect(anonymousSession.body, "denied session body is null").toBe("null");
});

test("independent workload keys reject forged victim-namespace sessions", async () => {
  const before = await sessionEpoch(runtime.mongoA, a.userId);

  // Correct claims and namespace, but signed with B's independent key.
  const forged = await mint("A", a, {}, runtime.secretB, "A");
  const denied = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(forged.name, forged.token),
  });
  expect(denied.status, "B key cannot sign an A session").toBe(401);
  const deniedPost = await raw(runtime.aUrl, "/api/diagrams", {
    method: "POST",
    headers: { ...cookie(forged.name, forged.token), ...aOwner },
    body: { name: "forged", type: "flowchart", code: "flowchart TD\nA-->B" },
  });
  expect(deniedPost.status, "forged mutation").toBe(401);
  expect(
    denied.setCookies.some(
      (line) => line.startsWith(`${forged.name}=`) && !/Max-Age=0/i.test(line),
    ),
  ).toBe(false);

  const forgedSession = await raw(runtime.aUrl, "/api/auth/session", {
    headers: cookie(forged.name, forged.token),
  });
  expect(forgedSession.body).toBe("null");

  const authentic = await raw(runtime.aUrl, "/api/diagrams", {
    headers: cookie(aToken.name, aToken.token),
  });
  expect(authentic.status, "A key control").toBe(200);
  const created = await raw(runtime.aUrl, "/api/diagrams", {
    method: "POST",
    headers: { ...cookie(aToken.name, aToken.token), ...aOwner },
    body: { name: `iso-${Date.now()}`, type: "flowchart", code: "flowchart TD\nA-->B" },
  });
  expect(created.status, "A mutation control").toBe(201);
  const bControl = await raw(runtime.bUrl, "/api/diagrams", {
    headers: cookie(bToken.name, bToken.token),
  });
  expect(bControl.status, "B control").toBe(200);

  expect(await sessionEpoch(runtime.mongoA, a.userId), "denial never mutates the epoch").toBe(
    before,
  );
});

test("private backend alternate ports are unreachable from the browser over IPv4 and IPv6", async () => {
  const browser = await chromium.launch({
    args: [
      `--host-resolver-rules=MAP a.livemaid.test ${runtime.addressA}, MAP b.livemaid.test ${runtime.addressB}`,
      `--ignore-certificate-errors-spki-list=${runtime.spki}`,
    ],
  });
  const context = await browser.newContext();
  const shots = "/tmp/opencode/livemaid-fix/evidence/247";
  fs.mkdirSync(shots, { recursive: true });
  try {
    const page = await context.newPage();
    // Trusted ingress control: the public TLS port serves the app.
    const login = await page.goto(`${runtime.aUrl}/login`);
    expect(login?.status(), "trusted ingress login").toBe(200);

    // Internal uncredentialed health control (private origin is healthy, merely unpublished).
    const health = await raw(runtime.aUrl, "/health");
    expect(health.status, "internal health control").toBe(200);

    const probes: Array<{ label: string; url: string; reached: boolean; error: string }> = [];
    for (const [label, url] of [
      ["ipv4-private-app-port", `http://${runtime.addressA}:3000/health`],
      ["ipv4-hostname-app-port", `${runtime.aUrl.replace(":443", "")}:3000/health`],
      ["ipv6-private-app-port", "http://[::1]:3000/health"],
    ] as const) {
      try {
        // Top-level navigation, not a script fetch: CSP/mixed-content cannot fake the result.
        const response = await page.goto(url, { timeout: 8000 });
        probes.push({ label, url, reached: true, error: `status=${response?.status() ?? "none"}` });
      } catch (error) {
        probes.push({
          label,
          url,
          reached: false,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 120),
        });
      }
    }
    await page.goto(`${runtime.aUrl}/login`);
    await page.screenshot({ path: `${shots}/private-port-denial.png`, fullPage: true });
    fs.writeFileSync(`${shots}/private-port-denial.json`, JSON.stringify(probes, null, 2));
    console.log("private-port evidence", JSON.stringify(probes));

    expect(
      probes.filter((probe) => probe.reached),
      `private app alternate ports must not be reachable: ${JSON.stringify(probes)}`,
    ).toEqual([]);
  } finally {
    await context.close();
    await browser.close();
  }
});

test("dedicated hosts never deliver another deployment's cookies", async () => {
  // Protocol cookies are namespaced per deployment and host-only.
  const csrfA = await raw(runtime.aUrl, "/api/auth/csrf");
  const csrfB = await raw(runtime.bUrl, "/api/auth/csrf");
  expect(csrfA.status).toBe(200);
  expect(csrfB.status).toBe(200);
  const namesA = getAuthCookieNames(getCookiePolicy(runtime.aUrl));
  const namesB = getAuthCookieNames(getCookiePolicy(runtime.bUrl));
  const csrfLineA = csrfA.setCookies.find((line) => line.startsWith(namesA.csrfToken));
  const csrfLineB = csrfB.setCookies.find((line) => line.startsWith(namesB.csrfToken));
  expect(csrfLineA, "A csrf cookie is namespaced").toBeTruthy();
  expect(csrfLineB, "B csrf cookie is namespaced").toBeTruthy();
  expect(csrfLineA).toMatch(/Secure/i);
  expect(csrfLineA).toMatch(/Path=\//i);
  expect(csrfLineA).not.toMatch(/Domain=/i);

  const browser = await chromium.launch({
    args: [
      `--host-resolver-rules=MAP a.livemaid.test ${runtime.addressA}, MAP b.livemaid.test ${runtime.addressB}`,
      `--ignore-certificate-errors-spki-list=${runtime.spki}`,
    ],
  });
  const context = await browser.newContext();
  try {
    const shots = "/tmp/opencode/livemaid-fix/evidence/247";
    fs.mkdirSync(shots, { recursive: true });
    await context.addCookies([
      {
        name: aToken.name,
        value: aToken.token,
        domain: "a.livemaid.test",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    const pageA = await context.newPage();
    await pageA.goto(`${runtime.aUrl}/login`);
    await pageA.screenshot({ path: `${shots}/isolation-A.png`, fullPage: true });
    expect(await context.cookies(runtime.bUrl), "A cookie is not visible at B").toEqual([]);

    const pageB = await context.newPage();
    await pageB.goto(`${runtime.bUrl}/login`);
    await pageB.screenshot({ path: `${shots}/isolation-B.png`, fullPage: true });
    const cookiesAtB = await context.cookies(runtime.bUrl);
    expect(
      cookiesAtB.some((entry) => entry.name.startsWith(`livemaid.${aToken.deploymentId}.`)),
    ).toBe(false);

    await pageA.reload();
    await pageA.screenshot({ path: `${shots}/isolation-A-retained.png`, fullPage: true });
    expect((await context.cookies(runtime.aUrl)).some((entry) => entry.name === aToken.name)).toBe(
      true,
    );
  } finally {
    await context.close();
    await browser.close();
  }
});

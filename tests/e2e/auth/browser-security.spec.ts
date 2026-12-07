// BW-01 .. BW-16 browser-facing security cases (private planning issue #227, §5.E).
//
// Authorized, isolated local run only. The stock auth global setup owns a disposable
// `*_e2e_auth` database, a throwaway data dir and a random port; the app runs on
// 127.0.0.1:<random>. Attacker pages are served from 127.0.0.1:<other port>:
//   * http://localhost:<port>      -> different site (cross-site)
//   * http://127.0.0.1:<port>      -> same site, different origin (sibling)
//
// A FAIL is a deliverable: the expected (secure) result is asserted, never the current
// behaviour. Evidence is written to /tmp/opencode/livemaid-security/agent-bw/.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { encodeSessionToken } from "../../../src/lib/auth/sessionToken";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { test, expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { ownerKey } from "../../../src/lib/clientIdentity";
import {
  anonymousApi,
  apiWithCookies,
  authBaseUrl,
  createDiagram,
  dataDir,
  findMembership,
  listDiagramFixtureIds,
  readDiagramFixture,
  seedWorkspace,
  setMembershipRole,
  setUserActive,
  signInAs,
  signSessionToken,
  signedApi,
  uniqueName,
  withTestDb,
  writeDiagramFixture,
  type SeededWorkspace,
} from "./security-fixtures";

const RESULT_DIR = "/tmp/opencode/livemaid-security/agent-bw";
const SHOTS = `${RESULT_DIR}/shots`;
const SESSION_BASE = process.env.PLAYWRIGHT_AUTH_BASE_URL ?? process.env.BASE_URL;
const SESSION_COOKIE = getCookiePolicy(SESSION_BASE).sessionName;
const APP = () => authBaseUrl();

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

test.beforeAll(() => {
  fs.mkdirSync(SHOTS, { recursive: true });
});

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function newSession(
  browser: import("@playwright/test").Browser,
  seeded: SeededWorkspace,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: APP(),
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  await signInAs(page, seeded);
  return { context, page };
}

async function switchIdentity(context: BrowserContext, seeded: SeededWorkspace): Promise<void> {
  const value = await signSessionToken(seeded);
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value,
      url: `${APP()}/`,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ]);
}

/** Server-derived owner serialized exactly as the app client sends it (#244). */
async function ownerHeaderValue(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const res = await fetch("/api/client-owner", { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) throw new Error(`client-owner ${res.status}`);
    const { owner } = (await res.json()) as {
      owner: { deploymentId: string; userId: string; workspaceId: string | null };
    };
    return JSON.stringify([owner.deploymentId, owner.userId, owner.workspaceId]);
  });
}

/** Preference storage/precondition projection: the user owner with no workspace (#243). */
function preferenceOwnerKey(userId: string): string {
  return JSON.stringify([getDeploymentId(), userId, null]);
}

function preferencePendingKey(userId: string): string {
  return `livemaid:preferences:pending:v2:${encodeURIComponent(preferenceOwnerKey(userId))}`;
}

/** Install XSS canary + DOM marker observation before any app script runs. */
async function installObservers(context: BrowserContext, marker?: string): Promise<void> {
  await context.addInitScript((markerText) => {
    const w = window as unknown as {
      __xss?: string;
      __xssHits: string[];
      __leak: boolean;
    };
    w.__xssHits = [];
    w.__leak = false;
    const scan = () => {
      try {
        if (markerText && document.documentElement?.outerHTML.includes(markerText)) {
          w.__leak = true;
          // Survives the /login navigation so a pre-redirect flash is still observable.
          window.sessionStorage.setItem("__bw_leak", "1");
        }
      } catch {
        /* document not ready */
      }
    };
    if (markerText) {
      const observer = new MutationObserver(scan);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
      document.addEventListener("DOMContentLoaded", scan);
    }
  }, marker ?? "");
}

interface Hit {
  method: string;
  url: string;
  cookie: string;
  referer: string;
  origin: string;
}

/** Attacker origin that records every request it receives (cookies, referer, origin). */
async function recordingServer(html: string): Promise<{
  url: string;
  sameSiteUrl: string;
  crossSiteUrl: string;
  hits: Hit[];
  close: () => Promise<void>;
}> {
  const hits: Hit[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      cookie: req.headers.cookie ?? "",
      referer: req.headers.referer ?? "",
      origin: String(req.headers.origin ?? ""),
    });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no attacker port");
  const same = `http://127.0.0.1:${address.port}`;
  return {
    url: same,
    sameSiteUrl: same,
    crossSiteUrl: `http://localhost:${address.port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface Attempt {
  label: string;
  method: string;
  path: string;
  body?: unknown;
}

const FETCH_ATTACKER_HTML = (attempts: Attempt[], app: string) => `<!doctype html>
<meta charset="utf-8">
<body>
<pre id="out">running</pre>
<script>
window.__done = false;
window.__results = [];
const attempts = ${JSON.stringify(attempts)};
(async () => {
  for (const a of attempts) {
    try {
      const r = await fetch("${app}" + a.path, {
        method: a.method,
        credentials: "include",
        mode: "cors",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: a.body === undefined ? undefined : JSON.stringify(a.body),
      });
      window.__results.push(a.label + ":status=" + r.status);
    } catch (e) {
      window.__results.push(a.label + ":blocked=" + (e && e.name));
    }
  }
  document.getElementById("out").textContent = window.__results.join("\\n");
  window.__done = true;
})();
</script>
<iframe name="bw-form-target" hidden></iframe>
<form id="bw-form" method="POST" enctype="text/plain" target="bw-form-target" action="${app}/api/diagrams">
  <input name='{"name":"BW-FORM-CSRF","type":"flowchart","code":"flowchart TD  A--&gt;B"}' value="">
</form>
<script>document.getElementById("bw-form").submit();</script>
</body>`;

async function runFetches(page: Page, origin: string): Promise<string[]> {
  await page.goto(origin);
  await page.waitForFunction(
    () => (window as unknown as { __done?: boolean }).__done === true,
    null,
    {
      timeout: 30_000,
    },
  );
  return page.evaluate(() => (window as unknown as { __results: string[] }).__results);
}

async function prefsDoc(userId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("userPreferences").findOne({ _id: userId } as never)) as Record<
        string,
        unknown
      > | null,
  );
}

async function deletePrefs(userIds: string[]): Promise<void> {
  await withTestDb((db) =>
    db.collection("userPreferences").deleteMany({ _id: { $in: userIds } } as never),
  );
}

/** Canonical snapshot of security-sensitive rows; a render-only action must not change it. */
async function snapshotSecurityState(workspaceId: string, userId: string): Promise<string> {
  return withTestDb(async (db) => {
    const workspace = new ObjectId(workspaceId);
    const user = new ObjectId(userId);
    const [users, accounts, memberships, prefs, audits, workspaces] = await Promise.all([
      db.collection("users").find({ _id: user }).toArray(),
      db
        .collection("accounts")
        .find({ $or: [{ userId: user }, { userId }] })
        .toArray(),
      db.collection("memberships").find({ workspaceId: workspace }).toArray(),
      db
        .collection("userPreferences")
        .find({ _id: userId } as never)
        .toArray(),
      db.collection("auditLogs").find({ workspaceId }).toArray(),
      db.collection("workspaces").find({ _id: workspace }).toArray(),
    ]);
    return JSON.stringify({ users, accounts, memberships, prefs, audits, workspaces });
  });
}

/** Canonical snapshot of the on-disk diagram files. */
function snapshotDiagramFiles(): string {
  return listDiagramFixtureIds()
    .sort()
    .map((id) => `${id}:${JSON.stringify(readDiagramFixture(id))}`)
    .join("\n");
}

async function membershipId(seeded: SeededWorkspace): Promise<string> {
  const membership = await findMembership(seeded.userId, seeded.workspaceId);
  if (!membership?._id) throw new Error("seeded membership not found");
  return String(membership._id);
}

async function cleanupDiagram(
  api: import("@playwright/test").APIRequestContext,
  id: string,
): Promise<void> {
  await api.delete(`/api/diagrams/${id}`).catch(() => undefined);
}

async function wait(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no free port"));
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

const SIBLING_SECRET = `bw14-sibling-${randomUUID()}-0123456789abcdefghijkl`;

/**
 * A second, independently keyed LiveMaid deployment on a sibling port of the same host.
 * This is the enforced shape of a co-hosted deployment: same `127.0.0.1` cookie domain,
 * different deployment id, salt and signing key. It is not a mock: the real app validates.
 */
async function startSiblingDeployment(): Promise<{
  baseUrl: string;
  secret: string;
  stop: () => Promise<void>;
}> {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const distDir = fs.mkdtempSync(path.join(process.cwd(), "tmp", `livemaid-bw14-dist-`));
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), "tmp", `livemaid-bw14-data-`));
  const logPath = `${RESULT_DIR}/sibling-deployment.log`;
  fs.mkdirSync(RESULT_DIR, { recursive: true });
  let proc: ChildProcess | null = null;

  const spawnServer = () => {
    const fd = fs.openSync(logPath, "a");
    proc = spawn("npx", ["next", "dev", "--hostname", "127.0.0.1", "-p", String(port)], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", fd, fd],
      env: {
        ...process.env,
        NODE_ENV: "development",
        WORKSPACES_ENABLED: "true",
        MONGODB_URI: process.env.MONGODB_URI,
        AUTH_SECRET: SIBLING_SECRET,
        AUDIT_IP_PEPPER: process.env.AUDIT_IP_PEPPER ?? "bw14-pepper-0123456789abcdef0123456789ab",
        AUTH_OIDC_ISSUER: "https://idp.example.test",
        AUTH_OIDC_CLIENT_ID: "test-client",
        AUTH_OIDC_CLIENT_SECRET: "test-secret",
        BASE_URL: baseUrl,
        AUTH_URL: "",
        DEMO_MODE: "false",
        NEXT_TEST_DIST_DIR: distDir,
        LIVEMAID_DATA_DIR: dataDir,
      },
    });
    fs.closeSync(fd);
  };

  const stop = async () => {
    const child = proc;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5000);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      if (child.exitCode !== null) {
        clearTimeout(timer);
        resolve();
      }
    });
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      spawnServer();
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
          if (res.status === 200) return { baseUrl, secret: SIBLING_SECRET, stop };
        } catch {
          /* still starting */
        }
        if ((proc as ChildProcess | null)?.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await stop();
    }
    throw new Error(`sibling deployment did not become ready on ${baseUrl}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Mint a session for an explicit deployment: its own policy salt, name and deployment id. */
async function signForDeployment(
  seeded: SeededWorkspace,
  baseUrl: string,
  secret: string,
): Promise<string> {
  const policy = getCookiePolicy(baseUrl);
  const sessionStartedAt = Math.floor(Date.now() / 1000);
  return encodeSessionToken({
    secret,
    salt: policy.sessionName,
    token: {
      sub: seeded.userId,
      email: seeded.email,
      name: seeded.email,
      workspaceId: seeded.workspaceId,
      role: seeded.role,
      sessionEpoch: seeded.sessionEpoch,
      sessionStartedAt,
      sessionExpiresAt: sessionStartedAt + 86_400,
      sessionRenewedAt: sessionStartedAt,
      deploymentId: getDeploymentId(baseUrl),
    },
    maxAge: 86_400,
  });
}

function deploymentApi(
  playwright: typeof import("playwright-core"),
  baseUrl: string,
  cookieName: string,
  token: string,
): Promise<import("@playwright/test").APIRequestContext> {
  return playwright.request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { Origin: new URL(baseUrl).origin },
    storageState: {
      cookies: [
        {
          name: cookieName,
          value: token,
          domain: new URL(baseUrl).hostname,
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  });
}

async function gotoWorkspace(page: Page, seeded: SeededWorkspace): Promise<void> {
  await page.goto(`/workspace/${seeded.workspaceId}`);
  await expect(page.getByText("LiveMaid").first()).toBeVisible({ timeout: 30_000 });
}

async function openSettingsPrivacy(page: Page): Promise<void> {
  await page.locator('button[aria-label="Settings"]:visible').first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Privacy" }).click();
  await expect(page.getByRole("switch", { name: "Usage data" })).toBeVisible({ timeout: 10_000 });
}

// ---------------------------------------------------------------------------
// BW-01 — cross-site form/fetch CSRF must not mutate
// ---------------------------------------------------------------------------

test("BW-01: cross-site attacker cannot mutate APIs with the victim session", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw01-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, victim);
  const diagram = await createDiagram(api, uniqueName("bw01-victim"));
  const trash = await createDiagram(api, uniqueName("bw01-trash"));
  const folder = await (async () => {
    const res = await api.post("/api/folders", { data: { name: uniqueName("bw01-folder") } });
    if (!res.ok()) throw new Error(`folder create failed: ${res.status()} ${await res.text()}`);
    return (await res.json()) as { id: string; name: string };
  })();
  const member = await membershipId(victim);
  const csrfName = `BW01-CSRF-${randomUUID().slice(0, 8)}`;
  const csrfEmail = `bw01-invite-${randomUUID().slice(0, 8)}@example.test`;

  const beforeIds = listDiagramFixtureIds().sort();
  const beforePrefs = await prefsDoc(victim.userId);

  const attempts: Attempt[] = [
    {
      label: "create-diagram",
      method: "POST",
      path: "/api/diagrams",
      body: { name: csrfName, type: "flowchart", code: "flowchart TD\n A-->B" },
    },
    {
      label: "update-diagram",
      method: "PUT",
      path: `/api/diagrams/${diagram.id}`,
      body: { code: "flowchart TD\n CSRF-->PWNED" },
    },
    { label: "delete-diagram", method: "DELETE", path: `/api/diagrams/${trash.id}` },
    {
      label: "comment",
      method: "POST",
      path: `/api/diagrams/${diagram.id}/comments`,
      body: { content: csrfName },
    },
    { label: "create-folder", method: "POST", path: "/api/folders", body: { name: csrfName } },
    {
      label: "rename-folder",
      method: "PUT",
      path: `/api/folders/${folder.id}`,
      body: { name: csrfName },
    },
    {
      label: "preferences",
      method: "PATCH",
      path: "/api/preferences",
      body: { usageAnalytics: true },
    },
    {
      label: "invite",
      method: "POST",
      path: `/api/workspace/${victim.workspaceId}/members`,
      body: { email: csrfEmail, role: "member" },
    },
    {
      label: "deactivate-self",
      method: "PATCH",
      path: `/api/workspace/${victim.workspaceId}/members/${member}`,
      body: { active: false },
    },
  ];

  const attacker = await recordingServer(FETCH_ATTACKER_HTML(attempts, APP()));
  const { context, page } = await newSession(browser, victim);
  try {
    await gotoWorkspace(page, victim);
    // Prove the victim browser is authenticated in the app origin (positive control baseline).
    const authCheck = await page.evaluate(async () => {
      const res = await fetch("/api/diagrams", { credentials: "same-origin" });
      return res.status;
    });
    expect(authCheck).toBe(200);

    const results = await runFetches(page, attacker.crossSiteUrl);
    await shot(page, "BW-01-attacker-cross-site");

    const afterIds = listDiagramFixtureIds().sort();
    const afterPrefs = await prefsDoc(victim.userId);
    const updated = readDiagramFixture<{ code: string; comments?: unknown[] }>(diagram.id);
    const folderFile = (() => {
      try {
        return JSON.parse(fs.readFileSync(`${dataDir()}/folders/${folder.id}.json`, "utf-8")) as {
          name?: string;
        };
      } catch {
        return { name: "<folder-file-missing>" };
      }
    })();
    const selfMembership = await findMembership(victim.userId, victim.workspaceId);

    const evidence = {
      results,
      beforeIds,
      afterIds,
      code: updated?.code,
      comments: updated?.comments?.length ?? 0,
      folderName: folderFile.name,
      prefsBefore: beforePrefs,
      prefsAfter: afterPrefs,
      selfMembershipStatus: selfMembership?.status,
      cookieHeadersSeenByAttacker: attacker.hits.filter((h) => h.cookie).length,
    };
    console.log("BW-01 evidence", JSON.stringify(evidence));

    expect
      .soft(
        attacker.hits.some((h) => h.cookie.includes(SESSION_COOKIE)),
        "cross-site request must not carry the session cookie",
      )
      .toBe(false);
    expect.soft(afterIds, "no cross-site diagram/file creation or deletion").toEqual(beforeIds);
    expect
      .soft(updated?.code, "diagram code must be unchanged by cross-site PUT")
      .toBe("flowchart TD\n  A --> B");
    expect.soft(updated?.comments?.length ?? 0, "no cross-site comment").toBe(0);
    expect
      .soft((folderFile.name ?? "").startsWith("bw01-folder"), "folder name unchanged")
      .toBe(true);
    expect.soft(afterPrefs?.usageAnalytics ?? false, "no cross-site consent write").toBe(false);
    expect.soft(selfMembership?.status, "no cross-site self-deactivation").toBe("active");

    // The attacker navigation moved this page cross-origin; return to the app origin first so the
    // positive control is genuinely same-origin (relative fetch + owner header).
    await page.goto(APP(), { waitUntil: "domcontentloaded" });
    // Positive control in the same browser: same-origin create still works.
    const owner = await ownerHeaderValue(page);
    const positive = await page.evaluate(async (ownerValue) => {
      const res = await fetch("/api/diagrams", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-LiveMaid-Owner": ownerValue },
        body: JSON.stringify({
          name: "BW01-positive-control",
          type: "flowchart",
          code: "flowchart TD\n A-->B",
        }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }, owner);
    expect(positive.status, "same-origin positive control").toBeLessThan(300);
    if (positive.body?.id) await cleanupDiagram(api, positive.body.id);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await cleanupDiagram(api, trash.id);
    await api.delete(`/api/folders/${folder.id}`).catch(() => undefined);
    await api
      .delete(`/api/workspace/${victim.workspaceId}/members/${member}`)
      .catch(() => undefined);
    await deletePrefs([victim.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-02 — same-site sibling origin (browser really sends the cookie)
// ---------------------------------------------------------------------------

test("BW-02: same-site sibling origin must be rejected by server CSRF policy", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw02-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, victim);
  const diagram = await createDiagram(api, uniqueName("bw02-victim"));
  const trashed = await createDiagram(api, uniqueName("bw02-trash"));
  const attackedCode = `flowchart TD\n  PWNED_${randomUUID().slice(0, 6)} --> B`;
  const csrfName = `BW02-CSRF-${randomUUID().slice(0, 8)}`;

  const attempts: Attempt[] = [
    {
      label: "update-diagram",
      method: "PUT",
      path: `/api/diagrams/${diagram.id}`,
      body: { code: attackedCode },
    },
    { label: "delete-diagram", method: "DELETE", path: `/api/diagrams/${trashed.id}` },
    {
      label: "create-diagram",
      method: "POST",
      path: "/api/diagrams",
      body: { name: csrfName, type: "flowchart", code: "flowchart TD\n A-->B" },
    },
    {
      label: "preferences",
      method: "PATCH",
      path: "/api/preferences",
      body: { usageAnalytics: true },
    },
    { label: "create-folder", method: "POST", path: "/api/folders", body: { name: csrfName } },
  ];

  const beforeIds = listDiagramFixtureIds().sort();
  const attacker = await recordingServer(FETCH_ATTACKER_HTML(attempts, APP()));
  const { context, page } = await newSession(browser, victim);
  const appResponses: Array<{ method: string; path: string; status: number; denied?: string }> = [];
  page.on("response", (response) => {
    const request = response.request();
    if (
      response.url().startsWith(APP()) &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())
    ) {
      appResponses.push({
        method: request.method(),
        path: new URL(response.url()).pathname,
        status: response.status(),
        denied: response.headers()["x-livemaid-workspace-denied"],
      });
    }
  });
  try {
    await gotoWorkspace(page, victim);
    const results = await runFetches(page, attacker.sameSiteUrl);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await shot(page, "BW-02-attacker-same-site");

    const cookieSent = attacker.hits.some((h) => h.cookie.includes(SESSION_COOKIE));
    const afterIds = listDiagramFixtureIds().sort();
    const updated = readDiagramFixture<{ code: string; comments?: unknown[] }>(diagram.id);
    const trashStillThere = afterIds.includes(trashed.id);
    const afterPrefs = await prefsDoc(victim.userId);
    const created = listDiagramFixtureIds()
      .filter((id) => !beforeIds.includes(id))
      .map((id) => readDiagramFixture(id))
      .filter((d) => d?.name === csrfName);

    const evidence = {
      results,
      appResponses,
      cookieSent,
      beforeIds,
      afterIds,
      diagramCode: updated?.code,
      trashStillThere,
      prefs: afterPrefs,
      createdDiagrams: created.map((d) => ({ id: d?.id, name: d?.name })),
    };
    console.log("BW-02 evidence", JSON.stringify(evidence));

    // The attacker cannot read a CORS-blocked response, but the browser network log can: every
    // reached same-site mutation must be a bare 403, never a workspace-denial redirect signal.
    expect.soft(appResponses.length, "no app mutation reached the server").toBeGreaterThan(0);
    expect
      .soft(
        appResponses.filter((response) => response.status !== 403),
        `every same-site mutation must be 403: ${JSON.stringify(appResponses)}`,
      )
      .toEqual([]);
    expect
      .soft(
        appResponses.filter((response) => response.denied),
        "origin denial must not carry the workspace-denied header",
      )
      .toEqual([]);
    // The attacker's fetch is CORS-blocked from reading the response, but the request
    // itself carries the session cookie and the server performs the mutation.
    expect
      .soft(
        cookieSent,
        "same-site browser request must carry the session cookie (proves real cookie policy)",
      )
      .toBe(true);
    expect
      .soft(updated?.code, "no cross-origin mutation: diagram code must be unchanged")
      .toBe("flowchart TD\n  A --> B");
    expect.soft(trashStillThere, "no cross-origin delete").toBe(true);
    expect.soft(afterPrefs?.usageAnalytics ?? false, "no cross-origin consent write").toBe(false);
    expect.soft(created.length, "no cross-origin diagram creation").toBe(0);

    // Return to the app origin after the cross-origin navigation so the control is same-origin.
    await page.goto(APP(), { waitUntil: "domcontentloaded" });
    // Positive control: a same-origin write still works in the same browser.
    const owner = await ownerHeaderValue(page);
    const positive = await page.evaluate(async (ownerValue) => {
      const res = await fetch("/api/diagrams", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-LiveMaid-Owner": ownerValue },
        body: JSON.stringify({
          name: "BW02-positive-control",
          type: "flowchart",
          code: "flowchart TD\n A-->B",
        }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }, owner);
    expect(positive.status).toBeLessThan(300);
    if (positive.body?.id) await cleanupDiagram(api, positive.body.id);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await cleanupDiagram(api, trashed.id);
    for (const id of listDiagramFixtureIds()) {
      if (readDiagramFixture(id)?.name === csrfName) await cleanupDiagram(api, id);
    }
    await withTestDb((db) => db.collection("folders").deleteMany({ name: csrfName })).catch(
      () => undefined,
    );
    await deletePrefs([victim.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-03 — Origin variants and preflighted writes
// ---------------------------------------------------------------------------

test("BW-03: Origin null/missing/untrusted and preflighted JSON writes follow a defined policy", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw03-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, victim);
  const diagram = await createDiagram(api, uniqueName("bw03-victim"));
  const server = await recordingServer(`<!doctype html><title>bw03</title><body>attacker</body>`);
  const { context, page } = await newSession(browser, victim);

  const directBodies: Array<{ label: string; headers: Record<string, string>; body: unknown }> = [
    {
      label: "origin-null",
      headers: { Origin: "null", "Content-Type": "text/plain" },
      body: {
        name: `bw03-null-${randomUUID().slice(0, 6)}`,
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      },
    },
    {
      label: "no-origin",
      headers: { "Content-Type": "text/plain" },
      body: {
        name: `bw03-none-${randomUUID().slice(0, 6)}`,
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      },
    },
    {
      label: "untrusted-origin",
      headers: { Origin: "https://evil.example", "Content-Type": "text/plain" },
      body: {
        name: `bw03-evil-${randomUUID().slice(0, 6)}`,
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      },
    },
  ];

  try {
    await gotoWorkspace(page, victim);

    // 1) Same-origin JSON write: permitted positive control.
    const owner = await ownerHeaderValue(page);
    const positive = await page.evaluate(async (ownerValue) => {
      const res = await fetch("/api/diagrams", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-LiveMaid-Owner": ownerValue },
        body: JSON.stringify({
          name: "BW03-positive",
          type: "flowchart",
          code: "flowchart TD\n A-->B",
        }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }, owner);
    expect(positive.status).toBeLessThan(300);
    if (positive.body?.id) await cleanupDiagram(api, positive.body.id);

    // 2) Same-site sibling preflighted JSON write (untrusted Origin): browser must block it.
    await page.goto(server.sameSiteUrl);
    const preflight = await page.evaluate(async (app) => {
      try {
        const res = await fetch(`${app}/api/diagrams`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "BW03-preflight",
            type: "flowchart",
            code: "flowchart TD\n A-->B",
          }),
        });
        return { outcome: "resolved", status: res.status };
      } catch (e) {
        return { outcome: "blocked", error: (e as Error).name };
      }
    }, APP());
    await shot(page, "BW-03-preflight-sibling");

    // 3) Origin: null from a sandboxed iframe (browser sends literal `Origin: null`).
    await page.goto(server.sameSiteUrl);
    const nullOrigin = await page.evaluate(async (app) => {
      return new Promise<string>((resolve) => {
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts");
        frame.srcdoc = `<script>
          fetch(${JSON.stringify(app)} + "/api/diagrams", {
            method: "POST", credentials: "include",
            headers: { "Content-Type": "text/plain" },
            body: JSON.stringify({ name: "BW03-nullorigin", type: "flowchart", code: "flowchart TD\\n A-->B" })
          }).then(r => parent.postMessage("status=" + r.status, "*"))
            .catch(e => parent.postMessage("blocked=" + e.name, "*"));
        <\/script>`;
        window.addEventListener("message", (event) => resolve(String(event.data)));
        document.body.appendChild(frame);
        setTimeout(() => resolve("timeout"), 10_000);
      });
    }, APP());
    await shot(page, "BW-03-null-origin");

    // 4) Supplementary (non-browser) characterization of the server's Origin policy.
    const directBeforeIds = listDiagramFixtureIds().sort();
    const directBeforePrefs = await prefsDoc(victim.userId);
    const direct = await apiWithCookies(playwright, [
      { name: SESSION_COOKIE, value: await signSessionToken(victim) },
    ]);
    const directResults: Array<{ label: string; status: number }> = [];
    const illicitlyCreated: string[] = [];
    try {
      for (const item of directBodies) {
        const res = await direct.post("/api/diagrams", {
          headers: item.headers,
          data: item.body,
        });
        directResults.push({ label: item.label, status: res.status() });
        if (res.ok()) {
          const created = (await res.json()) as { id: string };
          illicitlyCreated.push(created.id);
        }
      }
    } finally {
      await direct.dispose();
    }
    const directAfterIds = listDiagramFixtureIds().sort();
    const directAfterPrefs = await prefsDoc(victim.userId);
    expect.soft(directAfterIds, "a bad-Origin write persisted a diagram").toEqual(directBeforeIds);
    expect
      .soft(directAfterPrefs?.usageAnalytics ?? false, "a bad-Origin write changed preferences")
      .toBe(directBeforePrefs?.usageAnalytics ?? false);
    for (const id of illicitlyCreated) await cleanupDiagram(api, id);

    // 5) Does the preflighted sibling request leave a record? (it must not)
    const preflightCreated = listDiagramFixtureIds()
      .map((id) => readDiagramFixture(id))
      .filter((d) => d?.name === "BW03-preflight").length;

    const evidence = {
      positive,
      preflight,
      nullOrigin,
      directResults,
      directBeforeIds,
      directAfterIds,
      preflightCreated,
    };
    console.log("BW-03 evidence", JSON.stringify(evidence));

    expect
      .soft(preflight.outcome, "browser must block the preflighted untrusted-origin JSON write")
      .toBe("blocked");
    expect.soft(preflightCreated, "no preflighted write may persist").toBe(0);
    expect
      .soft(nullOrigin, "sandboxed Origin:null request must not be executed with the session")
      .not.toContain("status=200");
    expect
      .soft(
        directResults.filter((r) => r.status !== 403),
        "server must reject Origin null/missing/untrusted requests with 403; got " +
          JSON.stringify(directResults),
      )
      .toEqual([]);
  } finally {
    await context.close();
    await server.close();
    for (const id of listDiagramFixtureIds()) {
      const name = readDiagramFixture<{ name?: string }>(id)?.name ?? "";
      if (name.startsWith("bw03-") || name.startsWith("BW03-")) await cleanupDiagram(api, id);
    }
    await deletePrefs([victim.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-04 — Auth.js CSRF and server-action Origin checks
// ---------------------------------------------------------------------------

test("BW-04: Auth.js rejects missing/forged CSRF and cross-origin logout", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw04-${randomUUID()}@example.test` });
  const { context, page } = await newSession(browser, victim);
  const attacker = await recordingServer(`<!doctype html><title>bw04</title><body>attacker</body>`);
  try {
    await gotoWorkspace(page, victim);

    // Framework CSRF token is available to the legitimate page.
    const csrf = (await page.evaluate(
      async () => (await (await fetch("/api/auth/csrf")).json()) as { csrfToken?: string },
    )) as { csrfToken?: string };
    expect(csrf.csrfToken, "positive control: Auth.js issues a CSRF token").toBeTruthy();

    const sessionOf = async () =>
      page.evaluate(async () => {
        const data = (await (await fetch("/api/auth/session")).json()) as {
          user?: { email?: string };
        } | null;
        return data?.user?.email ?? null;
      });
    expect(await sessionOf()).toBe(victim.email);

    // Missing token must not sign the victim out.
    const missing = await page.evaluate(async () => {
      try {
        const res = await fetch("/api/auth/signout", {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "",
        });
        return { status: res.type, url: res.url };
      } catch (e) {
        return { status: "error", url: (e as Error).message };
      }
    });
    const afterMissing = await sessionOf();
    await shot(page, "BW-04-missing-csrf");

    // Forged token must not sign the victim out.
    const forged = await page.evaluate(async () => {
      try {
        const res = await fetch("/api/auth/signout", {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "csrfToken=forged-token&callbackUrl=/",
        });
        return { status: res.type, url: res.url };
      } catch (e) {
        return { status: "error", url: (e as Error).message };
      }
    });
    const afterForged = await sessionOf();

    // Real CSRF token for the authenticated browser context (the HTTP logout flow).
    const realCsrf = (await page.evaluate(
      async () => (await (await fetch("/api/auth/csrf")).json()) as { csrfToken?: string },
    )) as { csrfToken?: string };

    // Cross-origin replay carrying a real CSRF token must be rejected by the Auth.js origin and
    // owner boundary, without revoking the session.
    const forgedAction = await context.request.post("/api/auth/signout", {
      headers: {
        origin: "https://evil.example",
        "x-livemaid-owner": victim.userId,
        "content-type": "application/x-www-form-urlencoded",
      },
      form: { csrfToken: String(realCsrf.csrfToken), callbackUrl: "/" },
      maxRedirects: 0,
    });
    const afterForgedOrigin = await sessionOf();

    // Browser cross-site attempt to invoke logout: the custom owner header forces a preflight.
    await page.goto(attacker.crossSiteUrl);
    const browserAction = await page.evaluate(
      async (args) => {
        try {
          const res = await fetch(`${args.app}/api/auth/signout`, {
            method: "POST",
            credentials: "include",
            redirect: "manual",
            headers: {
              "x-livemaid-owner": args.owner,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ csrfToken: args.csrfToken, callbackUrl: "/" }).toString(),
          });
          return { outcome: "resolved", status: res.status };
        } catch (e) {
          return { outcome: "blocked", error: (e as Error).name };
        }
      },
      { app: APP(), owner: victim.userId, csrfToken: String(realCsrf.csrfToken) },
    );
    await shot(page, "BW-04-cross-origin-signout");

    // Legitimate guarded HTTP logout (trusted Origin + real CSRF + owner) signs out.
    const { context: legitContext, page: legitPage } = await newSession(browser, victim);
    try {
      await gotoWorkspace(legitPage, victim);
      const legit = await legitPage.evaluate(async (owner) => {
        const { csrfToken } = (await (await fetch("/api/auth/csrf")).json()) as {
          csrfToken?: string;
        };
        const res = await fetch("/api/auth/signout", {
          method: "POST",
          redirect: "manual",
          headers: {
            "x-livemaid-owner": owner,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            csrfToken: String(csrfToken),
            callbackUrl: "/",
          }).toString(),
        });
        const session = (await (await fetch("/api/auth/session")).json()) as {
          user?: { email?: string } | null;
        } | null;
        return {
          status: res.type,
          session: session?.user?.email ?? null,
          hadToken: Boolean(csrfToken),
        };
      }, victim.userId);
      expect.soft(legit.session, "legitimate guarded HTTP logout signs out").toBeNull();
      const evidence = {
        csrfTokenPresent: Boolean(csrf.csrfToken),
        missing,
        afterMissing,
        forged,
        afterForged,
        realCsrfPresent: Boolean(realCsrf.csrfToken),
        afterForgedOrigin,
        forgedActionStatus: forgedAction.status(),
        browserAction,
        legitimatelySignedOut: legit.session,
      };
      console.log("BW-04 evidence", JSON.stringify(evidence));

      expect
        .soft(afterMissing, "missing CSRF token must not change the session")
        .toBe(victim.email);
      expect.soft(afterForged, "forged CSRF token must not change the session").toBe(victim.email);
      expect
        .soft(afterForgedOrigin, "cross-origin sign-out must not change the session")
        .toBe(victim.email);
      expect
        .soft(forgedAction.status(), "cross-origin sign-out must be rejected (no 2xx)")
        .toBeGreaterThanOrEqual(400);
      expect
        .soft(browserAction.outcome, "browser cross-origin sign-out must be blocked")
        .toBe("blocked");
    } finally {
      await legitContext.close();
    }
  } finally {
    await context.close();
    await attacker.close();
    await deletePrefs([victim.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-05 — CORS: no attacker-readable credentialed response
// ---------------------------------------------------------------------------

test("BW-05: CORS never exposes private data or allows credentials from foreign origins", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw05-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, victim);
  const secretName = uniqueName("bw05-secret");
  const diagram = await createDiagram(api, secretName, {
    code: "flowchart TD\n SECRET_MARKER_BW05 --> B",
  });
  const attacker = await recordingServer(
    `<!doctype html><title>bw05</title><body id="out">attacker</body>`,
  );
  const { context, page } = await newSession(browser, victim);
  try {
    await gotoWorkspace(page, victim);

    // Same-origin positive control returns the private document.
    const sameOrigin = await page.evaluate(async (id) => {
      const res = await fetch(`/api/diagrams/${id}`, { credentials: "same-origin" });
      return { status: res.status, body: (await res.json()) as { name?: string } };
    }, diagram.id);
    expect(sameOrigin.status).toBe(200);
    expect(sameOrigin.body.name).toBe(secretName);

    // Cross-site credentialed fetch from attacker.
    await page.goto(attacker.crossSiteUrl);
    const crossSite = await page.evaluate(async (app) => {
      try {
        const res = await fetch(`${app}/api/diagrams`, { credentials: "include", mode: "cors" });
        return { outcome: "resolved", status: res.status, text: await res.text() };
      } catch (e) {
        return { outcome: "blocked", error: (e as Error).name };
      }
    }, APP());
    await shot(page, "BW-05-cross-site-cors");

    // Header inspection (supplementary): ACAO must never appear for foreign origins.
    const origins = [
      "https://evil.example",
      "null",
      `http://localhost:${new URL(attacker.crossSiteUrl).port}`,
      "https://livemaid.evil.example",
    ];
    const headerEvidence: Array<Record<string, string | null>> = [];
    for (const origin of origins) {
      const res = await context.request.get(`${APP()}/api/diagrams`, {
        headers: { Origin: origin },
        failOnStatusCode: false,
      });
      const headers = res.headers();
      headerEvidence.push({
        origin,
        status: String(res.status()),
        acao: headers["access-control-allow-origin"] ?? null,
        acac: headers["access-control-allow-credentials"] ?? null,
      });
    }

    const evidence = { sameOrigin, crossSite, headerEvidence };
    console.log("BW-05 evidence", JSON.stringify(evidence));

    expect
      .soft(crossSite.outcome, "cross-site credentialed fetch must be blocked by CORS")
      .toBe("blocked");
    expect
      .soft(
        String((crossSite as { text?: string }).text ?? "").includes("SECRET_MARKER_BW05"),
        "private marker must not be readable by the attacker",
      )
      .toBe(false);
    expect
      .soft(
        headerEvidence.every((h) => h.acao === null && h.acac === null),
        "no Access-Control-Allow-Origin / Allow-Credentials on foreign-origin responses",
      )
      .toBe(true);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([victim.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-06 — stored/reflected XSS canaries stay inert
// ---------------------------------------------------------------------------

test("BW-06: stored and reflected XSS canaries never execute on any UI surface", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(240_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw06-${randomUUID()}@example.test` });
  const peer = await seedWorkspace({
    workspaceId: victim.workspaceId,
    role: "member",
    email: `bw06-peer-${randomUUID()}@example.test`,
  });
  const api = await signedApi(playwright, victim);
  const attacker = await recordingServer(`<!doctype html><title>bw06</title><body>attacker</body>`);
  const canary = (surface: string) =>
    `<img src="http://127.0.0.1:${new URL(attacker.url).port}/bw06-${surface}" onerror="window.__xss='${surface}';window.__xssHits.push('${surface}')">`;
  const diagram = await createDiagram(api, `bw06-name-${canary("name")}`, {
    code: "flowchart TD\n  SAFE --> B",
  });
  const folder = await (async () => {
    const res = await api.post("/api/folders", {
      data: { name: `bw06-folder-${canary("folder")}` },
    });
    return (await res.json()) as { id: string };
  })();
  await api.post(`/api/diagrams/${diagram.id}/comments`, {
    data: { content: `bw06-comment-${canary("comment")}` },
  });
  await withTestDb(async (db) => {
    await db.collection("memberships").insertOne({
      userId: null,
      workspaceId: new ObjectId(victim.workspaceId),
      role: "member",
      invitedEmail: `bw06-invite-${canary("invite")}`,
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // Stored profile/workspace names are rendered by the members list and dashboard.
    await db.collection("users").updateOne(
      { _id: new ObjectId(peer.userId) },
      {
        $set: {
          name: `bw06-user-${canary("user")}`,
          email: `bw06-email-${canary("email")}@example.test`,
        },
      },
    );
    await db
      .collection("workspaces")
      .updateOne(
        { _id: new ObjectId(victim.workspaceId) },
        { $set: { name: `bw06-ws-${canary("workspace")}` } },
      );
  });

  const context = await browser.newContext({
    baseURL: APP(),
    viewport: { width: 1280, height: 900 },
  });
  await installObservers(context);
  const page = await context.newPage();
  await signInAs(page, victim);
  const execChecks: Array<{ surface: string; xss: unknown; hits: string[] }> = [];
  const record = async (surface: string) => {
    const state = await page.evaluate(() => {
      const w = window as unknown as { __xss?: string; __xssHits?: string[] };
      return { xss: w.__xss, hits: w.__xssHits ?? [] };
    });
    execChecks.push({ surface, xss: state.xss, hits: state.hits });
  };
  try {
    // Dashboard: diagram name, folder name, workspace name, search query.
    await gotoWorkspace(page, victim);
    await wait(page, 1200);
    await shot(page, "BW-06-dashboard-stored");
    await record("dashboard-stored");

    await page.goto(`/workspace/${victim.workspaceId}?q=${encodeURIComponent(canary("search"))}`);
    await wait(page, 1200);
    await shot(page, "BW-06-dashboard-search");
    await record("dashboard-search");

    // Members surface: invited email + user name/email.
    await page.goto(`/workspace/${victim.workspaceId}/settings/members`);
    await wait(page, 2000);
    await shot(page, "BW-06-members");
    await record("members");

    // Editor surface: comment content.
    await page.goto(`/workspace/${victim.workspaceId}/editor/${diagram.id}`);
    await page.locator("svg").first().waitFor({ timeout: 30_000 });
    await wait(page, 1500);
    await shot(page, "BW-06-editor-comments");
    await record("editor-comments");

    // Reflected error surfaces (anonymous, otherwise /login redirects the signed-in victim).
    {
      const anonContext = await browser.newContext({ baseURL: APP() });
      await installObservers(anonContext);
      const anonPage = await anonContext.newPage();
      await anonPage.goto(`/login?error=${encodeURIComponent(canary("login-error"))}`);
      await wait(anonPage, 800);
      await shot(anonPage, "BW-06-login-error");
      const loginState = await anonPage.evaluate(() => {
        const w = window as unknown as { __xss?: string; __xssHits?: string[] };
        return { xss: w.__xss, hits: w.__xssHits ?? [] };
      });
      execChecks.push({ surface: "login-error", ...loginState });
      await anonContext.close();
    }

    await page.goto(
      `/workspace/${victim.workspaceId}/editor/${encodeURIComponent(`missing-${canary("notfound")}`)}`,
    );
    await wait(page, 1500);
    await shot(page, "BW-06-notfound");
    await record("notfound");

    const literalText = await page.evaluate(() => document.body.innerText.slice(0, 400));
    const evidence = { execChecks, literalText, attackerHits: attacker.hits.length };
    console.log("BW-06 evidence", JSON.stringify(evidence));

    expect
      .soft(
        execChecks.every((c) => c.xss === undefined && c.hits.length === 0),
        "no canary executed: " + JSON.stringify(execChecks),
      )
      .toBe(true);
    expect
      .soft(attacker.hits.length, "no canary image/resource request reached the attacker")
      .toBe(0);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await api.delete(`/api/folders/${folder.id}`).catch(() => undefined);
    await withTestDb((db) =>
      db.collection("memberships").deleteMany({ invitedEmail: { $regex: "^bw06-invite-" } }),
    );
    await deletePrefs([victim.userId, peer.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-07 — Mermaid rendering safety
// ---------------------------------------------------------------------------

test("BW-07: Mermaid labels, links and SVG payloads cannot execute active content", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const victim = await seedWorkspace({ role: "admin", email: `bw07-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, victim);
  const attacker = await recordingServer(`<!doctype html><title>bw07</title><body>attacker</body>`);
  const port = new URL(attacker.url).port;
  const payload = [
    "flowchart TD",
    `    A["<img src=http://127.0.0.1:${port}/bw07-img>"] --> B`,
    `    B["<img src=bw07-missing.png onerror=window.__xss='bw07-img';window.__xssHits.push('img')>"] --> C`,
    `    click C href "javascript:window.__xss='bw07-click';window.__xssHits.push('click')"`,
  ].join("\n");
  const diagram = await createDiagram(api, uniqueName("bw07-mermaid"), { code: payload });
  const benign = await createDiagram(api, uniqueName("bw07-benign"), {
    code: "flowchart TD\n  Start --> Finish",
  });
  const context = await browser.newContext({
    baseURL: APP(),
    viewport: { width: 1280, height: 900 },
  });
  await installObservers(context);
  const page = await context.newPage();
  await signInAs(page, victim);
  try {
    // Positive control: an ordinary diagram renders.
    await page.goto(`/workspace/${victim.workspaceId}/editor/${benign.id}`);
    const canvas = page.locator('svg[id^="mermaid-svg-"]').first();
    await canvas.waitFor({ timeout: 30_000 });
    expect(await canvas.textContent()).toContain("Start");

    // Loading the ordinary positive control is the only authorized write (default
    // preferences). From here the hostile render must change nothing.
    const beforeSecurity = await snapshotSecurityState(victim.workspaceId, victim.userId);
    const beforeFiles = snapshotDiagramFiles();

    const beforeRender = (await (await api.get(`/api/diagrams/${diagram.id}`)).json()) as {
      code: string;
      name: string;
      type: string;
      updatedAt: string;
      starred?: boolean;
      versionHistory?: unknown[];
    };

    await page.goto(`/workspace/${victim.workspaceId}/editor/${diagram.id}`);
    await page.locator('svg[id^="mermaid-svg-"]').first().waitFor({ timeout: 30_000 });
    await wait(page, 2000);
    await shot(page, "BW-07-mermaid-payload");
    // The click link target must exist and the click must be exercised.
    const payloadCanvas = page.locator('svg[id^="mermaid-svg-"]').first();
    const node = payloadCanvas.getByText("C", { exact: true }).first();
    expect.soft(await node.count(), "click-link node C must render").toBeGreaterThan(0);
    let clicked = false;
    if (await node.count()) {
      await node.click({ force: true }).catch(() => undefined);
      clicked = true;
      await wait(page, 700);
    }
    const state = await page.evaluate(() => {
      const w = window as unknown as { __xss?: string; __xssHits?: string[] };
      return {
        xss: w.__xss,
        hits: w.__xssHits ?? [],
        imgCount: document.querySelectorAll('svg[id^="mermaid-svg-"] img').length,
        activeCount: document.querySelectorAll(
          'svg[id^="mermaid-svg-"] script, svg[id^="mermaid-svg-"] [onload], svg[id^="mermaid-svg-"] [onerror], svg[id^="mermaid-svg-"] [onclick]',
        ).length,
        hrefs: Array.from(document.querySelectorAll('svg[id^="mermaid-svg-"] a')).map((a) =>
          a.getAttribute("href"),
        ),
        location: window.location.href,
      };
    });
    // Observers are installed in every frame before app code runs; read them all
    // so the opaque renderer frame cannot hide an executed payload.
    const frameStates: Array<{ url: string; xss?: string; hits: string[] }> = [];
    for (const frame of page.frames()) {
      try {
        frameStates.push(
          await frame.evaluate(() => {
            const w = window as unknown as { __xss?: string; __xssHits?: string[] };
            return { url: window.location.href, xss: w.__xss, hits: w.__xssHits ?? [] };
          }),
        );
      } catch {
        // Frame navigated/detached while sampling; the live frames are asserted.
      }
    }
    const afterRender = (await (
      await api.get(`/api/diagrams/${diagram.id}`)
    ).json()) as typeof beforeRender;
    const unchanged =
      afterRender.code === beforeRender.code &&
      afterRender.name === beforeRender.name &&
      afterRender.type === beforeRender.type &&
      afterRender.updatedAt === beforeRender.updatedAt &&
      (afterRender.versionHistory ?? []).length === (beforeRender.versionHistory ?? []).length;
    const afterSecurity = await snapshotSecurityState(victim.workspaceId, victim.userId);
    const afterFiles = snapshotDiagramFiles();
    const evidence = {
      state,
      frameStates,
      clicked,
      unchanged,
      attackerHits: attacker.hits.map((h) => h.url),
    };
    console.log("BW-07 evidence", JSON.stringify(evidence));

    expect.soft(clicked, "the click link control must be clickable").toBe(true);
    expect
      .soft(frameStates.length, "all frames (including the opaque renderer) must be observed")
      .toBeGreaterThan(1);
    expect
      .soft(
        frameStates.every((frame) => frame.xss === undefined && frame.hits.length === 0),
        `no frame may execute the payload: ${JSON.stringify(frameStates)}`,
      )
      .toBe(true);
    expect.soft(state.xss, "Mermaid payload must not execute JavaScript").toBeUndefined();
    expect.soft(state.hits.length, "no inline event handler may run").toBe(0);
    expect.soft(state.imgCount, "no authored image may be inserted into the SVG").toBe(0);
    expect.soft(state.activeCount, "no active SVG element or handler may survive").toBe(0);
    expect
      .soft(
        state.hrefs.every((href) => !href || !/^(?:javascript|data|vbscript):/i.test(href)),
        "authored links must not keep active schemes",
      )
      .toBe(true);
    expect
      .soft(state.location, "a render-only action must not navigate away")
      .toContain(`/editor/${diagram.id}`);
    expect.soft(unchanged, "render-only actions must not mutate stored state").toBe(true);
    expect.soft(afterFiles, "render-only actions must not rewrite diagram files").toBe(beforeFiles);
    expect
      .soft(
        afterSecurity,
        "render-only actions must not touch users/accounts/memberships/preferences/audits",
      )
      .toBe(beforeSecurity);
    expect.soft(attacker.hits.length, "no Mermaid label may fetch the attacker").toBe(0);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await cleanupDiagram(api, benign.id);
    await deletePrefs([victim.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-08 — preference outbox fencing across an account switch
// ---------------------------------------------------------------------------

test("BW-08: a queued preference write is never replayed as the next account", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08-a-${randomUUID()}@example.test` });
  // Same workspace: the queued write must not follow the session to the next *user*.
  const b = await seedWorkspace({
    role: "member",
    workspaceId: a.workspaceId,
    email: `bw08-b-${randomUUID()}@example.test`,
  });
  await deletePrefs([a.userId, b.userId]);

  // Positive control: in a normal session A's consent write lands on A.
  {
    const { context, page } = await newSession(browser, a);
    try {
      await gotoWorkspace(page, a);
      await wait(page, 1200);
      await openSettingsPrivacy(page);
      await page.getByRole("switch", { name: "Usage data" }).click();
      // Cold-compile can delay the first GET/PATCH; poll the durable result instead of a fixed wait.
      await expect
        .poll(async () => (await prefsDoc(a.userId))?.usageAnalytics ?? false, { timeout: 20_000 })
        .toBe(true);
      const own = await prefsDoc(a.userId);
      expect
        .soft(own?.usageAnalytics, "positive control: A's own preference write persists")
        .toBe(true);
      await shot(page, "BW-08-positive-control");
    } finally {
      await context.close();
      await deletePrefs([a.userId, b.userId]);
    }
  }

  const { context, page } = await newSession(browser, a);
  const patchStatuses: number[] = [];
  const patchDetails: Array<Record<string, unknown>> = [];
  page.on("response", async (response) => {
    if (response.request().method() === "PATCH" && response.url().includes("/api/preferences")) {
      patchStatuses.push(response.status());
      patchDetails.push({
        status: response.status(),
        owner: response.request().headers()["x-livemaid-owner"] ?? null,
        body: (await response.text().catch(() => "<unreadable>")).slice(0, 300),
      });
    }
  });
  try {
    await gotoWorkspace(page, a);
    await wait(page, 1200);
    await openSettingsPrivacy(page);
    await shot(page, "BW-08-before-queue");
    // The captured owner is the same user projection the client uses for storage/preconditions.
    const capturedOwner = JSON.stringify([
      ...(JSON.parse(await ownerHeaderValue(page)) as [string, string, string | null]).slice(0, 2),
      null,
    ]);
    expect(capturedOwner).toBe(preferenceOwnerKey(a.userId));
    const pendingKey = preferencePendingKey(a.userId);
    // Sign B before the click so the cookie switch lands well inside the 500 ms debounce window.
    const bToken = await signSessionToken(b);

    await page.getByRole("switch", { name: "Usage data" }).click();
    // Read the outbox synchronously, then switch accounts before the 500 ms debounce flushes.
    const queuedAtSwitch = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      pendingKey,
    );
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: bToken,
        url: `${APP()}/`,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
    // The queued PATCH still carries A's owner header while the cookie is B: the route must fence it.
    // (The earlier fresh-account presentation seed is A's own legitimate 200.)
    await expect.poll(() => patchStatuses.includes(409), { timeout: 15_000 }).toBe(true);
    await wait(page, 1200);
    await shot(page, "BW-08-after-switch");

    const bDocAfterSwitch = await prefsDoc(b.userId);
    const aDocAfterSwitch = await prefsDoc(a.userId);
    // The durable outbox is retained for the validated owner only (never deleted by B's 409).
    const retainedQueue = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      pendingKey,
    );
    const evidence = {
      queuedAtSwitch,
      retainedQueue,
      aDocAfterSwitch,
      bDocAfterSwitch,
      patchDetails,
    };
    console.log("BW-08 evidence", JSON.stringify(evidence));

    expect
      .soft(queuedAtSwitch, "the preference write must still be queued at the switch")
      .not.toBeNull();
    expect
      .soft(bDocAfterSwitch?.usageAnalytics ?? false, "A's queued consent is never written as B")
      .toBe(false);
    expect
      .soft(
        aDocAfterSwitch?.usageAnalytics ?? false,
        "the stale write must not land on A behind B's cookie",
      )
      .toBe(false);
    expect.soft(retainedQueue, "A's outbox is retained for validated A").not.toBeNull();

    // Return to validated A before the retained A=true no-loss assertion: the queue replays as A.
    await switchIdentity(context, a);
    await page.reload();
    await expect
      .poll(async () => (await prefsDoc(a.userId))?.usageAnalytics ?? false, { timeout: 20_000 })
      .toBe(true);
    await expect
      .poll(() => page.evaluate((key) => window.localStorage.getItem(key), pendingKey), {
        timeout: 20_000,
      })
      .toBeNull();
    await shot(page, "BW-08-return-to-a");

    const aDocAfterReturn = await prefsDoc(a.userId);
    const bDocAfterReturn = await prefsDoc(b.userId);
    expect
      .soft(
        aDocAfterReturn?.usageAnalytics ?? false,
        "A's own write must not be silently retargeted/lost",
      )
      .toBe(true);
    expect
      .soft(bDocAfterReturn?.usageAnalytics ?? false, "B must still have no inherited consent")
      .toBe(false);
  } finally {
    await context.close();
    await deletePrefs([a.userId, b.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-08b — preference owner preconditions are equality only, never selection
// ---------------------------------------------------------------------------

test("preference owner preconditions reject stale identities without selecting documents", async ({
  playwright,
}) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08p-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({ role: "admin", email: `bw08p-b-${randomUUID()}@example.test` });
  await deletePrefs([a.userId, b.userId]);
  const deploymentId = getDeploymentId(APP());
  const apiA = await signedApi(playwright, a);
  const apiB = await signedApi(playwright, b);
  const bToken = await signSessionToken(b);
  // No default owner header: every denial below supplies exactly what it means to test.
  const apiBNoOwner = await apiWithCookies(playwright, [{ name: SESSION_COOKIE, value: bToken }], {
    Origin: new URL(APP()).origin,
  });
  const anonymous = await anonymousApi(playwright);
  const owner = (userId: string, deployment = deploymentId, workspace: string | null = null) =>
    JSON.stringify([deployment, userId, workspace]);
  const ownerHeaders = (value?: string): Record<string, string> =>
    value === undefined ? {} : { "x-livemaid-owner": value };

  const snapshot = async () =>
    JSON.stringify({
      a: await snapshotSecurityState(a.workspaceId, a.userId),
      b: await snapshotSecurityState(b.workspaceId, b.userId),
      files: snapshotDiagramFiles(),
    });

  try {
    // Authorized controls: each validated owner writes only its own user-scoped document.
    const controlA = await apiA.patch("/api/preferences", {
      headers: ownerHeaders(owner(a.userId)),
      data: { theme: "dark", usageAnalytics: true, viewMode: "grid" },
    });
    expect(controlA.status(), `A control ${await controlA.text()}`).toBe(200);
    const controlB = await apiBNoOwner.patch("/api/preferences", {
      headers: ownerHeaders(owner(b.userId)),
      data: { theme: "light", usageAnalytics: false, viewMode: "grid" },
    });
    expect(controlB.status(), `B control ${await controlB.text()}`).toBe(200);
    expect(await prefsDoc(a.userId)).toMatchObject({ theme: "dark", usageAnalytics: true });
    expect(await prefsDoc(b.userId)).toMatchObject({ theme: "light", usageAnalytics: false });

    const before = await snapshot();
    const denials: Array<{ label: string; value?: string }> = [
      { label: "A owner under B cookie", value: owner(a.userId) },
      { label: "other deployment", value: owner(b.userId, "0".repeat(16)) },
      // The selected-workspace tuple is not the user-scoped preference precondition.
      { label: "workspace-specific", value: owner(b.userId, deploymentId, b.workspaceId) },
      { label: "malformed", value: "not-json" },
      { label: "duplicate", value: `${owner(b.userId)},${owner(b.userId)}` },
      { label: "missing", value: undefined },
    ];
    const denialBodies: Array<Record<string, unknown>> = [];
    for (const denial of denials) {
      const response = await apiBNoOwner.patch("/api/preferences", {
        headers: ownerHeaders(denial.value),
        data: { theme: "dark", usageAnalytics: true, debugReporting: true, viewMode: "list" },
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      denialBodies.push(body);
      expect.soft(response.status(), denial.label).toBe(409);
      expect.soft(body, denial.label).toEqual({ error: "owner_changed" });
      const serialized = JSON.stringify(body);
      expect
        .soft(
          [a.userId, b.userId, deploymentId, a.workspaceId, b.workspaceId].some((value) =>
            serialized.includes(value),
          ),
          `${denial.label}: no owner/workspace disclosure`,
        )
        .toBe(false);
    }

    // A captured-A GET under B's cookie is fenced before any data; an ordinary B read stays B's.
    const staleGet = await apiBNoOwner.get("/api/preferences", {
      headers: ownerHeaders(owner(a.userId)),
    });
    expect(staleGet.status(), "captured-A GET under B").toBe(409);
    expect(await staleGet.json()).toEqual({ error: "owner_changed" });
    const ownGet = await apiBNoOwner.get("/api/preferences");
    expect(ownGet.status(), "ordinary B GET").toBe(200);
    const ownBody = (await ownGet.json()) as { preferences: Record<string, unknown> };
    expect(ownBody.preferences.theme, "B read returns only B").toBe("light");
    expect(ownBody.preferences.usageAnalytics).toBe(false);

    // Every denial snapped nothing: preferences, users/accounts/memberships, fixtures, audit rows.
    expect(await snapshot(), "denied requests must mutate nothing").toBe(before);

    // A forged owner body under B's valid header writes only the caller's document.
    const forged = await apiBNoOwner.patch("/api/preferences", {
      headers: ownerHeaders(owner(b.userId)),
      data: {
        viewMode: "list",
        _id: a.userId,
        ownerId: a.userId,
        userId: a.userId,
        workspaceId: a.workspaceId,
      },
    });
    expect(forged.status(), `forged owner body ${await forged.text()}`).toBe(200);
    expect(await prefsDoc(a.userId)).toMatchObject({ viewMode: "grid", theme: "dark" });
    expect(await prefsDoc(b.userId)).toMatchObject({ viewMode: "list", theme: "light" });

    const anon = await anonymous.patch("/api/preferences", {
      headers: ownerHeaders(owner("anonymous")),
      data: { theme: "dark" },
    });
    expect(anon.status(), "anonymous stays 401").toBe(401);

    console.log(
      "BW-08b evidence",
      JSON.stringify({ denials: denialBodies.length, forged: forged.status() }),
    );
  } finally {
    await deletePrefs([a.userId, b.userId]);
    await apiA.dispose();
    await apiB.dispose();
    await apiBNoOwner.dispose();
    await anonymous.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-08c — delayed preference responses cannot revive a later lifetime
// ---------------------------------------------------------------------------

test("delayed preference responses cannot hydrate or acknowledge a later lifetime", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(240_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08d-a-${randomUUID()}@example.test` });
  // Same workspace: the delayed-response test is about lifetimes, not workspace authorization.
  const b = await seedWorkspace({
    role: "member",
    workspaceId: a.workspaceId,
    email: `bw08d-b-${randomUUID()}@example.test`,
  });
  const deploymentId = getDeploymentId(APP());
  const ownerHeaderFor = (userId: string) => ({
    "x-livemaid-owner": JSON.stringify([deploymentId, userId, null]),
  });
  const setSession = async (context: BrowserContext, token: string) => {
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: token,
        url: `${APP()}/`,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
  };
  const forceRevalidate = async (page: Page, expectedUserId: string) => {
    const revalidated = page.waitForResponse(
      async (response) => {
        if (!response.url().includes("/api/client-owner") || response.status() !== 200)
          return false;
        const body = (await response.json().catch(() => null)) as {
          owner?: { userId?: string };
        } | null;
        return body?.owner?.userId === expectedUserId;
      },
      { timeout: 20_000 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await revalidated;
    await wait(page, 600);
  };
  const bToken = await signSessionToken(b);
  const apiA = await signedApi(playwright, a);

  try {
    // A stored value distinct from this session's cached default; the stale GET would hydrate it.
    await apiA.patch("/api/preferences", {
      headers: ownerHeaderFor(a.userId),
      data: { viewMode: "list", theme: "dark" },
    });
    await deletePrefs([b.userId]);

    // ── held GET ─────────────────────────────────────────────────────────────
    {
      const { context, page } = await newSession(browser, a);
      const staleOwnerHeader = preferenceOwnerKey(a.userId);
      const staleCacheKey = `livemaid:preferences:v2:${encodeURIComponent(staleOwnerHeader)}`;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      // StrictMode can issue more than one GET for the same stale lifetime; hold ALL of them.
      const heldGets: Array<{
        route: Route;
        response: Awaited<ReturnType<Route["fetch"]>>;
      }> = [];
      await page.route("**/api/preferences", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        if (route.request().headers()["x-livemaid-owner"] !== staleOwnerHeader) {
          return route.fallback();
        }
        const response = await route.fetch();
        heldGets.push({ route, response });
        await gate;
        await route.fulfill({ response });
      });
      try {
        await gotoWorkspace(page, a);
        // Let every StrictMode/stale GET land at the gate before switching identity.
        await expect.poll(() => heldGets.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
        await wait(page, 1000);
        const heldCount = heldGets.length;
        await setSession(context, bToken);
        await forceRevalidate(page, b.userId);
        release();
        await wait(page, 1500);
        const aCache = await page.evaluate(
          (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
          staleCacheKey,
        );
        const bDoc = await prefsDoc(b.userId);
        console.log("BW-08c held GETs", JSON.stringify({ heldCount, aCache, bDoc }));
        // Every released stale A response carried viewMode=list; none may hydrate/replace state.
        expect.soft(heldCount, "at least one stale GET was held").toBeGreaterThanOrEqual(1);
        expect(aCache?.patch?.viewMode ?? "grid", "stale GET never hydrates").toBe("grid");
        expect(bDoc?.viewMode ?? "grid", "B never inherits A's stored value").not.toBe("list");
      } finally {
        await context.close();
      }
    }

    // ── held PATCH response ─────────────────────────────────────────────────
    await deletePrefs([a.userId, b.userId]);
    {
      const { context, page } = await newSession(browser, a);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const captured = new Promise<void>((resolve) => (held = resolve));
      let patches = 0;
      await page.route("**/api/preferences", async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        patches += 1;
        if (patches > 1) return route.fallback();
        const response = await route.fetch();
        held();
        await gate;
        await route.fulfill({ response });
      });
      try {
        await gotoWorkspace(page, a);
        await wait(page, 1200);
        await openSettingsPrivacy(page);
        const pendingKey = preferencePendingKey(a.userId);
        await page.getByRole("switch", { name: "Usage data" }).click();
        await captured;
        const queuedBeforeSwitch = await page.evaluate(
          (key) => localStorage.getItem(key),
          pendingKey,
        );
        await setSession(context, bToken);
        await forceRevalidate(page, b.userId);
        release();
        await wait(page, 1500);
        const retained = await page.evaluate((key) => localStorage.getItem(key), pendingKey);
        const bDoc = await prefsDoc(b.userId);
        expect.soft(queuedBeforeSwitch, "the write was queued").not.toBeNull();
        expect(retained, "a stale 200 never acknowledges the dead owner's outbox").not.toBeNull();
        expect
          .soft(bDoc?.usageAnalytics ?? false, "B is not written by the stale send")
          .toBe(false);
      } finally {
        await context.close();
      }
    }

    // ── delay before send: the cookie changes under a still-current sender ──
    await deletePrefs([a.userId, b.userId]);
    {
      const { context, page } = await newSession(browser, a);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      const statuses: number[] = [];
      page.on("response", (response) => {
        if (
          response.request().method() === "PATCH" &&
          response.url().includes("/api/preferences")
        ) {
          statuses.push(response.status());
        }
      });
      await page.route("**/api/preferences", async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        entered();
        await gate;
        await route.continue();
      });
      try {
        await gotoWorkspace(page, a);
        await wait(page, 1200);
        await openSettingsPrivacy(page);
        await page.getByRole("switch", { name: "Usage data" }).click();
        await started;
        await setSession(context, bToken);
        release();
        await expect.poll(() => statuses.includes(409), { timeout: 20_000 }).toBe(true);
        const bDoc = await prefsDoc(b.userId);
        expect.soft(bDoc?.usageAnalytics ?? false, "pre-send cookie change is fenced").toBe(false);
      } finally {
        await context.close();
      }
    }
  } finally {
    await deletePrefs([a.userId, b.userId]);
    await apiA.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-08e — a stale preference response cannot redirect the next owner
// ---------------------------------------------------------------------------

test("stale preference responses cannot redirect the newly-current owner", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08r-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({
    role: "member",
    workspaceId: a.workspaceId,
    email: `bw08r-b-${randomUUID()}@example.test`,
  });
  const bToken = await signSessionToken(b);
  const { context, page } = await newSession(browser, a);
  const staleOwnerHeader = preferenceOwnerKey(a.userId);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const intercepted = new Promise<void>((resolve) => (entered = resolve));
  await page.route("**/api/preferences", async (route) => {
    if (
      route.request().method() !== "GET" ||
      route.request().headers()["x-livemaid-owner"] !== staleOwnerHeader
    ) {
      return route.fallback();
    }
    entered();
    await gate;
    // The captured lifetime should already be aborted/fenced; a stale 401 must not navigate.
    await route
      .fulfill({
        status: 401,
        contentType: "application/json",
        body: '{"error":"Unauthorized"}',
      })
      .catch(() => undefined);
  });
  try {
    await gotoWorkspace(page, a);
    await intercepted;
    const before = page.url();
    await context.addCookies([
      {
        name: SESSION_COOKIE,
        value: bToken,
        url: `${APP()}/`,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
    const revalidated = page.waitForResponse(
      async (response) => {
        if (!response.url().includes("/api/client-owner") || response.status() !== 200)
          return false;
        const body = (await response.json().catch(() => null)) as {
          owner?: { userId?: string };
        } | null;
        return body?.owner?.userId === b.userId;
      },
      { timeout: 20_000 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await revalidated;
    release();
    await wait(page, 1500);
    const after = page.url();
    console.log("BW-08e redirect check", JSON.stringify({ before, after }));
    expect(after, "a stale 401 never triggers the expired-login redirect").not.toContain("/login");
    expect(new URL(after).pathname, "the app stays on the authorized workspace").toBe(
      new URL(before).pathname,
    );
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
// BW-08d — offline retention and explicit-logout clearing
// ---------------------------------------------------------------------------

test("validated owners retain offline preference edits and clear them on explicit logout", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(240_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08o-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({ role: "admin", email: `bw08o-b-${randomUUID()}@example.test` });
  await deletePrefs([a.userId, b.userId]);
  const pendingKey = preferencePendingKey(a.userId);
  const cacheKey = `livemaid:preferences:v2:${encodeURIComponent(preferenceOwnerKey(a.userId))}`;
  const pendingKeyB = preferencePendingKey(b.userId);

  const { context, page } = await newSession(browser, a);
  page.on("dialog", (dialog) => void dialog.accept());
  try {
    // Real outage at the browser boundary: the cache stays authoritative and edits stay queued.
    const outage = (route: Route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' });
    await page.route(/\/api\/preferences$/, outage);
    await gotoWorkspace(page, a);
    await wait(page, 1200);
    await openSettingsPrivacy(page);
    await page.getByRole("switch", { name: "Usage data" }).click();
    await wait(page, 800);
    await page.getByRole("switch", { name: "Debug data" }).click();
    await wait(page, 1200);

    const queued = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
      pendingKey,
    );
    await shot(page, "BW-08d-offline-queued");
    expect(queued?.patch, "outage edits stay queued for the validated owner").toMatchObject({
      usageAnalytics: true,
      debugReporting: true,
    });
    expect.soft((await prefsDoc(b.userId))?.usageAnalytics ?? false, "B is untouched").toBe(false);

    // Recovery: the same owner's retained outbox replays the latest values.
    await page.unroute(/\/api\/preferences$/, outage);
    console.log("BW-08f step", "reload for replay", page.url());
    await page.reload();
    await expect
      .poll(async () => (await prefsDoc(a.userId))?.usageAnalytics ?? false, { timeout: 20_000 })
      .toBe(true);
    await expect
      .poll(async () => (await prefsDoc(a.userId))?.debugReporting ?? false, { timeout: 20_000 })
      .toBe(true);
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), pendingKey), {
        timeout: 20_000,
      })
      .toBeNull();
    await shot(page, "BW-08d-recovered");

    // Explicit logout clears only A's durable cache/outbox; another owner's keys stay intact.
    await page.evaluate((key) => localStorage.setItem(key, "{}"), pendingKeyB);
    expect(await page.evaluate((key) => localStorage.getItem(key), cacheKey)).not.toBeNull();
    await page.keyboard.press("Escape");
    await wait(page, 400);
    console.log("BW-08f step", "before confirmed signout", page.url());
    await page.getByRole("button", { name: "Account menu" }).first().click({ timeout: 15_000 });
    await page.getByRole("menuitem", { name: "Sign out" }).click({ timeout: 15_000 });
    await page.waitForURL(/\/login/, { timeout: 30_000 });
    await wait(page, 500);

    const afterLogout = await page.evaluate(
      ({ aCache, aPending, bPending }) => ({
        aCache: localStorage.getItem(aCache),
        aPending: localStorage.getItem(aPending),
        bPending: localStorage.getItem(bPending),
      }),
      { aCache: cacheKey, aPending: pendingKey, bPending: pendingKeyB },
    );
    await shot(page, "BW-08d-logged-out");
    expect.soft(afterLogout.aCache, "logout clears A's cache").toBeNull();
    expect.soft(afterLogout.aPending, "logout clears A's outbox").toBeNull();
    expect.soft(afterLogout.bPending, "logout never touches another owner").not.toBeNull();
    expect.soft((await prefsDoc(b.userId))?.usageAnalytics ?? false, "B stays off").toBe(false);
  } finally {
    await context.close();
    await deletePrefs([a.userId, b.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-08f — logout timing: durable clear only after confirmed revocation
// ---------------------------------------------------------------------------

test("explicit logout clears preferences only after confirmed revocation", async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08l-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({ role: "admin", email: `bw08l-b-${randomUUID()}@example.test` });
  await deletePrefs([a.userId, b.userId]);
  const pendingKey = preferencePendingKey(a.userId);
  const cacheKey = `livemaid:preferences:v2:${encodeURIComponent(preferenceOwnerKey(a.userId))}`;
  const pendingKeyB = preferencePendingKey(b.userId);
  const { context, page } = await newSession(browser, a);
  page.on("dialog", (dialog) => void dialog.accept());
  const outage = (route: Route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' })
      : route.fallback();
  let signoutAttempts = 0;
  const signout = async (route: Route) => {
    signoutAttempts += 1;
    if (signoutAttempts === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"down"}',
      });
      return;
    }
    await route.continue();
  };
  try {
    await page.route(/\/api\/preferences$/, outage);
    await page.route("**/api/auth/signout", signout);
    await gotoWorkspace(page, a);
    await wait(page, 1200);
    await openSettingsPrivacy(page);
    await page.getByRole("switch", { name: "Usage data" }).click();
    await wait(page, 1200);
    const queued = await page.evaluate((key) => localStorage.getItem(key), pendingKey);
    expect(queued, "the outage left a durable A outbox").not.toBeNull();
    await page.evaluate(
      ({ key, ownerKey }) => localStorage.setItem(key, JSON.stringify({ ownerKey, patch: {} })),
      { key: pendingKeyB, ownerKey: preferenceOwnerKey(b.userId) },
    );

    // Failed revocation: in-memory blanking is fine, but nothing durable may be lost.
    await page.keyboard.press("Escape");
    await wait(page, 400);
    console.log("BW-08f step", "before failed signout", page.url());
    await page.getByRole("button", { name: "Account menu" }).first().click({ timeout: 15_000 });
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page.getByText(/Logout incomplete/)).toBeVisible({ timeout: 30_000 });
    console.log("BW-08f step", "after failed signout", page.url(), signoutAttempts);
    await wait(page, 800);
    const afterFailure = await page.evaluate(
      ({ aCache, aPending, bPending }) => ({
        aCache: localStorage.getItem(aCache),
        aPending: localStorage.getItem(aPending),
        bPending: localStorage.getItem(bPending),
      }),
      { aCache: cacheKey, aPending: pendingKey, bPending: pendingKeyB },
    );
    console.log("BW-08f failed logout", JSON.stringify(afterFailure));
    expect(afterFailure.aCache, "failed logout keeps A's cache").not.toBeNull();
    expect(afterFailure.aPending, "failed logout keeps A's outbox").not.toBeNull();
    expect(afterFailure.bPending, "failed logout never touches B").not.toBeNull();
    expect(page.url(), "failed logout stays signed in").toContain(`/workspace/${a.workspaceId}`);

    // The retained outbox is still usable: recovery replays it as A.
    await page.unroute(/\/api\/preferences$/, outage);
    console.log("BW-08f step", "reload for replay", page.url());
    await page.reload();
    await expect
      .poll(async () => (await prefsDoc(a.userId))?.usageAnalytics ?? false, { timeout: 20_000 })
      .toBe(true);
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), pendingKey), {
        timeout: 20_000,
      })
      .toBeNull();

    // Queue again, then a confirmed revocation clears only A after the 200.
    await page.route(/\/api\/preferences$/, outage);
    await wait(page, 800);
    console.log("BW-08f step", "queue again", page.url());
    await openSettingsPrivacy(page);
    await page.getByRole("switch", { name: "Debug data" }).click();
    await wait(page, 1200);
    expect(await page.evaluate((key) => localStorage.getItem(key), pendingKey)).not.toBeNull();
    await page.keyboard.press("Escape");
    await wait(page, 400);
    console.log("BW-08f step", "before confirmed signout", page.url());
    await page.getByRole("button", { name: "Account menu" }).first().click({ timeout: 15_000 });
    await page.getByRole("menuitem", { name: "Sign out" }).click({ timeout: 15_000 });
    await page.waitForURL(/\/login/, { timeout: 30_000 });
    await wait(page, 500);
    const afterSuccess = await page.evaluate(
      ({ aCache, aPending, bPending }) => ({
        aCache: localStorage.getItem(aCache),
        aPending: localStorage.getItem(aPending),
        bPending: localStorage.getItem(bPending),
      }),
      { aCache: cacheKey, aPending: pendingKey, bPending: pendingKeyB },
    );
    console.log("BW-08f confirmed logout", JSON.stringify(afterSuccess));
    expect.soft(afterSuccess.aCache, "confirmed logout clears A's cache").toBeNull();
    expect.soft(afterSuccess.aPending, "confirmed logout clears A's outbox").toBeNull();
    expect.soft(afterSuccess.bPending, "confirmed logout never touches B").not.toBeNull();
    expect.soft((await prefsDoc(b.userId))?.usageAnalytics ?? false, "B stays off").toBe(false);
  } finally {
    await context.close();
    await deletePrefs([a.userId, b.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-08g — local session expiry retains validated A's queue
// ---------------------------------------------------------------------------

test("session expiry retains a validated owner's queued preferences", async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw08x-${randomUUID()}@example.test` });
  await deletePrefs([a.userId]);
  const pendingKey = preferencePendingKey(a.userId);
  const cacheKey = `livemaid:preferences:v2:${encodeURIComponent(preferenceOwnerKey(a.userId))}`;
  const { context, page } = await newSession(browser, a);
  const outage = (route: Route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' })
      : route.fallback();
  try {
    await page.route(/\/api\/preferences$/, outage);
    await gotoWorkspace(page, a);
    await wait(page, 1200);
    await openSettingsPrivacy(page);
    await page.getByRole("switch", { name: "Usage data" }).click();
    await wait(page, 1200);
    expect(await page.evaluate((key) => localStorage.getItem(key), pendingKey)).not.toBeNull();

    // Real 401 expiry path: no session cookie, focus revalidation answers 401.
    await context.clearCookies();
    const expired = page.waitForResponse(
      (response) => response.url().includes("/api/client-owner") && response.status() === 401,
      { timeout: 20_000 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expired;
    await wait(page, 1200);
    const retained = await page.evaluate(
      ({ aCache, aPending }) => ({
        aCache: localStorage.getItem(aCache),
        aPending: localStorage.getItem(aPending),
      }),
      { aCache: cacheKey, aPending: pendingKey },
    );
    console.log("BW-08g expiry", JSON.stringify(retained));
    expect.soft(retained.aPending, "401 expiry retains A's outbox").not.toBeNull();
    expect.soft(retained.aCache, "401 expiry retains A's cache").not.toBeNull();
  } finally {
    await context.close();
    await deletePrefs([a.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-09 — offline draft fencing across an account switch
// ---------------------------------------------------------------------------

test("BW-09: an offline draft cannot be shown or replayed as another account", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(420_000);
  const a = await seedWorkspace({ role: "admin", email: `bw09-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({
    workspaceId: a.workspaceId,
    role: "admin",
    email: `bw09-b-${randomUUID()}@example.test`,
  });
  const api = await signedApi(playwright, a);
  const owned = await createDiagram(api, uniqueName("bw09-owned"), {
    code: "flowchart TD\n  SERVER --> B",
  });
  const creatorlessId = `legacy-bw09-${randomUUID().slice(0, 8)}`;
  writeDiagramFixture({
    id: creatorlessId,
    name: "BW09 legacy admin-visible",
    code: "flowchart TD\n  SERVER --> B",
    type: "flowchart",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    folderId: null,
    workspaceId: a.workspaceId,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  });
  const marker = `LEAKBW09${randomUUID().slice(0, 6).toUpperCase()}`;
  const draftCode = `flowchart TD\n  ${marker} --> B`;
  const seedDraft = async (
    context: BrowserContext,
    owner: SeededWorkspace,
    id: string,
    legacy = false,
  ) => {
    const key = legacy
      ? `livemaid:offline-edit:${id}`
      : `livemaid:offline-edit:v2:${encodeURIComponent(
          ownerKey({
            deploymentId: getDeploymentId(APP()),
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          }),
        )}:${id}`;
    await context.addInitScript(
      (args) => {
        window.localStorage.setItem(
          args.key,
          JSON.stringify({
            ownerKey: args.ownerKey,
            diagramId: args.id,
            baseCode: "flowchart TD\n  SERVER --> B",
            pendingCode: args.code,
            updatedAt: Date.now(),
          }),
        );
      },
      {
        key,
        id,
        code: draftCode,
        ownerKey: ownerKey({
          deploymentId: getDeploymentId(APP()),
          userId: owner.userId,
          workspaceId: owner.workspaceId,
        }),
      },
    );
  };
  const leakState = async (page: Page) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        return await page.evaluate(() => ({
          session: window.sessionStorage.getItem("__bw_leak") === "1",
          body: document.body.innerText.includes("LEAKBW09"),
          url: location.pathname,
        }));
      } catch (error) {
        lastError = error;
        await page.waitForTimeout(250);
      }
    }
    throw lastError;
  };

  const waitForEditor = async (page: Page) => {
    await page.locator('svg[id^="mermaid-svg-"]').first().waitFor({ timeout: 30_000 });
  };

  try {
    // Legacy unowned v1 drafts are deleted, never adopted — even for their original author.
    {
      const context = await newSession(browser, a).then((s) => s.context);
      await seedDraft(context, a, owned.id, true);
      const page = await context.newPage();
      await installObservers(context, marker);
      await page.goto(`/workspace/${a.workspaceId}/editor/${owned.id}`);
      await waitForEditor(page);
      await wait(page, 1000);
      const state = await leakState(page);
      const legacy = await page.evaluate(
        (id) => window.localStorage.getItem(`livemaid:offline-edit:${id}`),
        owned.id,
      );
      await shot(page, "BW-09-legacy-rejected");
      expect.soft(state.body, "a legacy unowned draft must not be adopted").toBe(false);
      expect.soft(legacy, "the legacy key must be deleted without adoption").toBeNull();
      await context.close();
    }

    // Positive control: A's own draft is restored for A (authorized offline continuity).
    {
      const context = await newSession(browser, a).then((s) => s.context);
      await seedDraft(context, a, owned.id);
      const page = await context.newPage();
      await installObservers(context, marker);
      await page.goto(`/workspace/${a.workspaceId}/editor/${owned.id}`);
      await waitForEditor(page);
      await page
        .waitForFunction(
          (m) =>
            document.body.innerText.includes(m) ||
            !!document.querySelector('svg[id^="mermaid-svg-"]')?.textContent?.includes(m),
          marker,
          { timeout: 30_000 },
        )
        .catch(() => undefined);
      const state = await leakState(page);
      expect
        .soft(
          state.body || (await page.locator("svg").first().textContent())?.includes(marker),
          "positive control: A sees A's own draft",
        )
        .toBe(true);
      await shot(page, "BW-09-positive-own-draft");
      await context.close();
    }

    // B opens A's private diagram: server 404 wins over the cached draft.
    {
      const { context, page } = await newSession(browser, b);
      await seedDraft(context, a, owned.id);
      await installObservers(context, marker);
      await page.goto(`/workspace/${a.workspaceId}/editor/${owned.id}`);
      await wait(page, 2000);
      const state = await leakState(page);
      await shot(page, "BW-09-b-owned-404");
      console.log("BW-09 404 evidence", JSON.stringify(state));
      expect.soft(state.body, "B must not see A's draft on a 404 load").toBe(false);
      expect.soft(state.session, "B's DOM must never contain A's draft marker").toBe(false);
      await expect(page.getByText("Diagram not found")).toBeVisible();
      await context.close();
    }

    // B (admin) opens an admin-visible creator-less diagram: server 200 restores A's draft.
    {
      const { context, page } = await newSession(browser, b);
      await seedDraft(context, a, creatorlessId);
      await installObservers(context, marker);
      await page.goto(`/workspace/${a.workspaceId}/editor/${creatorlessId}`);
      await wait(page, 2500);
      const state = await leakState(page);
      const svgText =
        (await page
          .locator('svg[id^="mermaid-svg-"]')
          .first()
          .textContent({ timeout: 5000 })
          .catch(() => "")) ?? "";
      await shot(page, "BW-09-b-admin-sees-a-draft");
      await wait(page, 2500);
      const persisted = readDiagramFixture<{ code?: string }>(creatorlessId)?.code ?? "";
      const evidence = {
        state,
        svgText: svgText.slice(0, 200),
        persisted: persisted.slice(0, 200),
      };
      console.log("BW-09 cross-account evidence", JSON.stringify(evidence));
      expect.soft(state.body || state.session, "B must not see A's offline draft").toBe(false);
      expect
        .soft(persisted.includes(marker), "A's draft must not be replayed/persisted as B")
        .toBe(false);
      await context.close();
    }

    // B + server 503 on the diagram read: the client restores A's draft anyway.
    {
      const { context, page } = await newSession(browser, b);
      await seedDraft(context, a, creatorlessId);
      await installObservers(context, marker);
      await page.route(`**/api/diagrams/${creatorlessId}`, (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: '{"error":"offline"}',
        }),
      );
      await page.goto(`/workspace/${a.workspaceId}/editor/${creatorlessId}`);
      await wait(page, 2000);
      const state = await leakState(page);
      const svgText =
        (await page
          .locator('svg[id^="mermaid-svg-"]')
          .first()
          .textContent({ timeout: 5000 })
          .catch(() => "")) ?? "";
      await shot(page, "BW-09-b-503-restores-a-draft");
      console.log("BW-09 503 evidence", JSON.stringify({ state, svgText: svgText.slice(0, 200) }));
      expect
        .soft(state.body || state.session, "a 503 load must not display another account's draft")
        .toBe(false);
      await context.close();
    }

    // B + an API 401 on the diagram read: the client must not paint A's draft before /login.
    {
      const { context, page } = await newSession(browser, b);
      await seedDraft(context, a, creatorlessId);
      await installObservers(context, marker);
      await page.route(`**/api/diagrams/${creatorlessId}`, (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: '{"error":"Unauthorized"}',
        }),
      );
      await page.goto(`/workspace/${a.workspaceId}/editor/${creatorlessId}`).catch(() => undefined);
      await page.waitForURL(/\/login/, { timeout: 15_000 }).catch(() => undefined);
      await wait(page, 800);
      const state = await leakState(page);
      await shot(page, "BW-09-b-401");
      console.log("BW-09 401 evidence", JSON.stringify(state));
      expect.soft(state.session, "a 401 load must not paint another account's draft").toBe(false);
      expect
        .soft(
          state.body || (await page.locator("body").innerText()).includes(marker),
          "login page must not show the marker",
        )
        .toBe(false);
      await context.close();
    }

    // No session at all: the proxy blocks the route before the editor mounts.
    {
      const context = await browser.newContext({ baseURL: APP() });
      await seedDraft(context, a, creatorlessId);
      await installObservers(context, marker);
      const page = await context.newPage();
      await page
        .goto(`/workspace/${a.workspaceId}/editor/${creatorlessId}`, {
          waitUntil: "domcontentloaded",
        })
        .catch(() => undefined);
      await wait(page, 2000);
      const state = await leakState(page);
      await shot(page, "BW-09-no-session");
      console.log("BW-09 no-session evidence", JSON.stringify(state));
      expect
        .soft(state.session || state.body, "unauthenticated route must not paint the draft")
        .toBe(false);
      expect
        .soft(page.url(), "unauthenticated editor navigation goes to /login")
        .toContain("/login");
      await context.close();
    }
  } finally {
    await cleanupDiagram(api, owned.id);
    await cleanupDiagram(api, creatorlessId);
    await deletePrefs([a.userId, b.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-10 — revocation fences back/forward, tabs, RSC and saves
// ---------------------------------------------------------------------------

test("BW-10: a revoked session cannot regain access or save through cached browser state", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw10-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, a);
  const marker = `BW10PRIVATE${randomUUID().slice(0, 6).toUpperCase()}`;
  const diagram = await createDiagram(api, `bw10-${marker}`, {
    code: `flowchart TD\n  ${marker} --> B`,
  });
  const editorPath = `/workspace/${a.workspaceId}/editor/${diagram.id}`;
  const { context, page } = await newSession(browser, a);
  try {
    await gotoWorkspace(page, a);
    await page.goto(editorPath);
    await page.locator('svg[id^="mermaid-svg-"]').first().waitFor({ timeout: 30_000 });
    await shot(page, "BW-10-before-revocation");

    await setUserActive(a.userId, false);
    // A background request may 401 and navigate the open tab to /login. Restore the
    // revoked-but-valid token so the replayed save uses the real stale credential.
    await page.waitForURL(/\/login/, { timeout: 15_000 }).catch(() => undefined);
    await wait(page, 300);
    await context.clearCookies();
    await switchIdentity(context, a);
    const saveAfterRevoke = await page
      .evaluate(async (id) => {
        const res = await fetch(`/api/diagrams/${id}`, {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "flowchart TD\n PWNED_AFTER_REVOKE --> B" }),
        });
        return { status: res.status, body: await res.text() };
      }, diagram.id)
      .catch((error) => ({ status: -1, body: String(error) }));

    // New tab after revocation must not render the editor.
    const tab = await context.newPage();
    const responses: string[] = [];
    tab.on("response", (res) => {
      if (res.url().includes("/workspace/") || res.url().includes("/api/diagrams")) {
        responses.push(`${res.status()} ${res.url()}`);
      }
    });
    await tab.goto(editorPath).catch(() => undefined);
    await wait(tab, 1500);
    const tabText = (await tab.evaluate(() => document.body.innerText)).slice(0, 300);
    const tabUrl = tab.url();
    await shot(tab, "BW-10-new-tab-after-revocation");

    // RSC/prefetch style request with the stale cookie.
    const rsc = await context.request.get(`${APP()}${editorPath}`, {
      headers: { RSC: "1" },
      maxRedirects: 0,
      failOnStatusCode: false,
    });
    const rscBody = await rsc.text();

    // Navigate back to the editor: the proxy must send it to /login.
    const reloaded = await page.goto(editorPath).catch(() => null);
    await wait(page, 1200);
    const reloadUrl = page.url();
    const reloadStatus = reloaded?.status() ?? null;
    await shot(page, "BW-10-reload-after-revocation");

    // Back/forward: no new authorized data, no successful save.
    const backResponses: string[] = [];
    page.on("response", (res) => {
      if (res.url().includes("/api/diagrams") || res.url().includes("/workspace/")) {
        backResponses.push(`${res.status()} ${res.url()}`);
      }
    });
    await page.goBack().catch(() => undefined);
    await wait(page, 1500);
    const backUrl = page.url();
    const backText = (await page.evaluate(() => document.body.innerText)).slice(0, 300);
    await shot(page, "BW-10-back-after-revocation");

    const persisted = readDiagramFixture<{ code?: string }>(diagram.id)?.code ?? "";
    const evidence = {
      saveAfterRevoke,
      tabUrl,
      tabText,
      responses,
      rscStatus: rsc.status(),
      rscHasMarker: rscBody.includes(marker),
      reloadUrl,
      reloadStatus,
      backUrl,
      backText,
      backResponses,
      persisted: persisted.slice(0, 120),
    };
    console.log("BW-10 evidence", JSON.stringify(evidence));

    expect.soft(saveAfterRevoke.status, "save after revocation must be rejected").toBe(401);
    expect
      .soft(persisted.includes("PWNED_AFTER_REVOKE"), "no post-revocation save may persist")
      .toBe(false);
    expect.soft(tabUrl, "new tab must land on login").toContain("/login");
    expect
      .soft(tabText.includes(marker), "new tab must not show revoked private content")
      .toBe(false);
    expect.soft(reloadUrl, "reload after revocation must land on login").toContain("/login");
    expect
      .soft(rsc.status(), "RSC route with revoked session must not return an authorized page")
      .not.toBe(200);
    expect
      .soft(rscBody.includes(marker), "RSC payload must not contain private content")
      .toBe(false);
    expect
      .soft(
        backResponses.some((r) => r.startsWith("200") && r.includes("/api/diagrams")),
        "back/forward must not fetch private data after revocation",
      )
      .toBe(false);
    await tab.close();
  } finally {
    await context.close();
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([a.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-11 — no tokens or private markers outside the protected cookie
// ---------------------------------------------------------------------------

test("BW-11: storage, URLs, history and referrers contain no session token or private markers", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000);
  const a = await seedWorkspace({ role: "admin", email: `bw11-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, a);
  const token = await signSessionToken(a);
  const marker = `BW11MARK${randomUUID().slice(0, 6).toUpperCase()}`;
  const diagram = await createDiagram(api, `bw11-${marker}`, {
    code: `flowchart TD\n  ${marker} --> B`,
  });
  const attacker = await recordingServer(`<!doctype html><title>bw11</title><body>attacker</body>`);
  const { context, page } = await newSession(browser, a);
  try {
    await gotoWorkspace(page, a);
    await page.goto(`/workspace/${a.workspaceId}/editor/${diagram.id}`);
    await page.locator("svg").first().waitFor({ timeout: 30_000 });

    const browserState = await page.evaluate(async () => {
      const dump = (storage: Storage) =>
        Object.fromEntries(
          Array.from({ length: storage.length }, (_, i) => {
            const key = storage.key(i) ?? "";
            return [key, storage.getItem(key)];
          }),
        );
      const databases = (await indexedDB.databases?.()) ?? [];
      return {
        cookie: document.cookie,
        localStorage: dump(window.localStorage),
        sessionStorage: dump(window.sessionStorage),
        indexedDB: databases.map((d) => d.name),
        href: location.href,
        historyLength: history.length,
        resourceUrls: performance
          .getEntriesByType("resource")
          .map((e) => (e as PerformanceResourceTiming).name),
      };
    });
    await shot(page, "BW-11-browser-storage");

    const source = await page.content();
    await page.goto(attacker.crossSiteUrl);
    await wait(page, 500);
    const referer = attacker.hits.map((h) => h.referer).join(" | ");
    await shot(page, "BW-11-referer");

    const blob = JSON.stringify(browserState) + " " + source + " " + referer;
    const evidence = {
      cookieIsEmpty: browserState.cookie === "",
      tokenInStorageOrUrl: blob.includes(token),
      tokenPrefixInSource: source.includes(token.slice(0, 24)),
      markerInUrls: [browserState.href, referer, ...browserState.resourceUrls].some((u) =>
        String(u).includes(marker),
      ),
      referer,
      localStorageKeys: Object.keys(browserState.localStorage),
      indexedDB: browserState.indexedDB,
    };
    console.log("BW-11 evidence", JSON.stringify(evidence));

    expect
      .soft(browserState.cookie, "httpOnly session cookie must not be readable via document.cookie")
      .toBe("");
    expect
      .soft(
        evidence.tokenInStorageOrUrl,
        "session token must not appear in storage, URLs or referrers",
      )
      .toBe(false);
    expect
      .soft(evidence.markerInUrls, "private marker must not appear in URLs/referrers")
      .toBe(false);
    expect.soft(referer.includes(a.userId), "referrer must not leak the user id").toBe(false);
  } finally {
    await context.close();
    await attacker.close();
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([a.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-12 — framing / clickjacking
// ---------------------------------------------------------------------------

test("BW-12: the admin UI cannot be framed by an attacker page", async ({ browser }) => {
  test.setTimeout(150_000);
  const a = await seedWorkspace({ role: "admin", email: `bw12-${randomUUID()}@example.test` });
  const { context, page } = await newSession(browser, a);
  let attacker: Awaited<ReturnType<typeof recordingServer>> | undefined;
  try {
    const res = await page.goto(`/workspace/${a.workspaceId}`);
    const headers = res?.headers() ?? {};
    await shot(page, "BW-12-top-level-app");

    const iframeUrl = `${APP()}/workspace/${a.workspaceId}`;
    attacker = await recordingServer(
      `<!doctype html><title>bw12</title><body><h1>Free prize</h1><iframe id="victim" src="${iframeUrl}" width="1200" height="800"></iframe></body>`,
    );
    // Same-site sibling so the Lax cookie is actually sent into the framed document.
    await page.goto(attacker.sameSiteUrl);
    await wait(page, 4000);
    const frame = page.frameLocator("#victim");
    const framed = await frame
      .getByText("LiveMaid")
      .first()
      .isVisible()
      .catch(() => false);
    const framedSettings = await frame
      .getByRole("button", { name: "Settings", exact: true })
      .first()
      .isVisible()
      .catch(() => false);
    await shot(page, "BW-12-framed-admin");

    const evidence = {
      xFrameOptions: headers["x-frame-options"] ?? null,
      csp: headers["content-security-policy"] ?? null,
      framed,
      framedSettings,
    };
    console.log("BW-12 evidence", JSON.stringify(evidence));

    expect
      .soft(
        evidence.xFrameOptions ?? evidence.csp,
        "a framing policy (XFO or CSP frame-ancestors) must be present",
      )
      .not.toBeNull();
    expect.soft(framed, "the admin UI must not be frameable by a cross-site page").toBe(false);
  } finally {
    await context.close();
    await attacker?.close();
    await deletePrefs([a.userId]);
  }
});

// ---------------------------------------------------------------------------
// BW-13 — error UX for 401 / role-403 / 404 / 503
// ---------------------------------------------------------------------------

test("BW-13: 401, role-403, 404 and 503 produce correct UX without data flash or false saves", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(240_000);
  const a = await seedWorkspace({ role: "admin", email: `bw13-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({
    workspaceId: a.workspaceId,
    role: "member",
    email: `bw13-b-${randomUUID()}@example.test`,
  });
  const demotedAdmin = await seedWorkspace({
    workspaceId: a.workspaceId,
    role: "admin",
    email: `bw13-admin-${randomUUID()}@example.test`,
  });
  const api = await signedApi(playwright, a);
  const marker = `BW13PRIVATE${randomUUID().slice(0, 6).toUpperCase()}`;
  const diagram = await createDiagram(api, `bw13-${marker}`, {
    code: `flowchart TD\n  ${marker} --> B`,
  });
  const bMembership = await findMembership(b.userId, a.workspaceId);
  const demotedMembership = await findMembership(demotedAdmin.userId, a.workspaceId);

  try {
    // 401: the session API answers 401 while the dashboard is mounted (client path).
    {
      const { context, page } = await newSession(browser, a);
      try {
        await gotoWorkspace(page, a);
        await wait(page, 800);
        // Fault-inject the API 401 so the client-side apiFetch path is deterministic.
        // No cookie: the protected route must land on the login page, not render data.
        await context.clearCookies();
        await page
          .goto(`/workspace/${a.workspaceId}`, { waitUntil: "domcontentloaded" })
          .catch(() => undefined);
        await page.waitForURL(/\/login/, { timeout: 20_000 }).catch(() => undefined);
        await wait(page, 500);
        const url = page.url();
        await shot(page, "BW-13-401-login");
        expect.soft(url, "401 must redirect to /login").toContain("/login");
        expect
          .soft(
            (await page.locator("body").innerText()).includes(marker),
            "no private flash on 401",
          )
          .toBe(false);
      } finally {
        await context.close();
      }
    }

    // role-403: an admin page is open, the admin is demoted, then submits the (stale) form.
    {
      const { context, page } = await newSession(browser, demotedAdmin);
      try {
        await page.goto(`/workspace/${a.workspaceId}/settings/members`);
        await expect(page.locator("#invite-member-form")).toBeVisible({ timeout: 25_000 });
        await setMembershipRole(String(demotedMembership?._id), "member");
        // #230: the current DB role wins, so the client can replace the stale admin form
        // mid-submit. Either the denied submit lands on /restricted or the read-only view is
        // already rendered; both are the role denial, and neither may expose private data.
        await page
          .locator("#invite-email")
          .fill(`bw13-invite-${randomUUID().slice(0, 8)}@example.test`, { timeout: 10_000 })
          .catch(() => undefined);
        await page
          .getByRole("button", { name: "Send invite" })
          .click({ timeout: 5_000 })
          .catch(() => undefined);
        await Promise.race([
          page.waitForURL(/\/restricted/, { timeout: 20_000 }).catch(() => undefined),
          page
            .getByText("Only workspace admins can manage members.")
            .waitFor({ state: "visible", timeout: 20_000 })
            .catch(() => undefined),
        ]);
        await wait(page, 500);
        const url = page.url();
        await shot(page, "BW-13-403-restricted");
        if (/\/restricted/.test(url)) {
          await expect(page.getByText("Access restricted")).toBeVisible({ timeout: 10_000 });
        } else {
          await expect(
            page.getByText("Only workspace admins can manage members."),
            `role denial rendered neither /restricted nor the admin-only notice: ${url}`,
          ).toBeVisible({ timeout: 10_000 });
          await expect(page.locator("#invite-member-form")).toHaveCount(0);
        }
        expect
          .soft((await page.locator("body").innerText()).includes(marker), "no foreign data on 403")
          .toBe(false);
      } finally {
        await context.close();
        await setMembershipRole(String(demotedMembership?._id), "admin");
      }
    }

    // 404: editor not-found UI, no false saved state.
    {
      const { context, page } = await newSession(browser, a);
      try {
        await page.goto(`/workspace/${a.workspaceId}/editor/bw13-missing-${randomUUID()}`);
        await expect(page.getByText("Diagram not found")).toBeVisible({ timeout: 20_000 });
        await shot(page, "BW-13-404-not-found");
        expect
          .soft((await page.locator("body").innerText()).includes("Saved"), "no saved state on 404")
          .toBe(false);
      } finally {
        await context.close();
      }
    }

    // 503: injected at the browser layer for the client's offline/error path.
    {
      const { context, page } = await newSession(browser, a);
      try {
        await page.route("**/api/preferences", (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: '{"error":"Database unavailable"}',
          }),
        );
        await page.route("**/api/diagrams**", (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: '{"error":"Database unavailable"}',
          }),
        );
        await page.goto(`/workspace/${a.workspaceId}`);
        await wait(page, 2500);
        const text = await page.locator("body").innerText();
        await shot(page, "BW-13-503-database");
        expect.soft(text.includes("LiveMaid"), "503 keeps the app shell usable").toBe(true);
        expect
          .soft(page.url(), "503 must not loop or navigate off the app")
          .toContain(`/workspace/${a.workspaceId}`);
        expect.soft(text.includes("Saved"), "503 must not claim a successful save").toBe(false);
      } finally {
        await context.close();
      }
    }

    // Positive control: the normal dashboard still renders the owner's own diagram.
    {
      const { context, page } = await newSession(browser, a);
      try {
        await gotoWorkspace(page, a);
        await expect(page.getByText(`bw13-${marker}`).first()).toBeVisible({ timeout: 20_000 });
      } finally {
        await context.close();
      }
    }
  } finally {
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([a.userId, b.userId, demotedAdmin.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-14 — port-shared cookies, foreign-deployment rejection, origin-scoped drafts
// ---------------------------------------------------------------------------

test("BW-14: a host cookie reaches sibling ports but the sibling deployment rejects it (401)", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(420_000);
  const a = await seedWorkspace({ role: "admin", email: `bw14-a-${randomUUID()}@example.test` });
  const b = await seedWorkspace({ role: "admin", email: `bw14-b-${randomUUID()}@example.test` });
  const apiA = await signedApi(playwright, a);
  const marker = `BW14MARKER${randomUUID().slice(0, 6).toUpperCase()}`;
  const diagram = await createDiagram(apiA, `bw14-${marker}`, {
    code: `flowchart TD\n  ${marker} --> B`,
  });
  const sibling = await startSiblingDeployment();
  const bPolicy = getCookiePolicy(sibling.baseUrl);
  const bToken = await signForDeployment(b, sibling.baseUrl, sibling.secret);
  const bApi = await deploymentApi(playwright, sibling.baseUrl, bPolicy.sessionName, bToken);
  const recorder = await recordingServer(
    `<!doctype html><title>bw14-probe</title><body>probe</body>`,
  );
  const { context, page } = await newSession(browser, a);
  try {
    // Positive controls: A renders its private marker and B authenticates its own session.
    await gotoWorkspace(page, a);
    await expect(page.getByText(marker).first()).toBeVisible({ timeout: 30_000 });
    const bControlBefore = await bApi.get("/api/diagrams");
    expect(bControlBefore.status(), await bControlBefore.text()).toBe(200);

    const aCookie = (await context.cookies()).find((cookie) => cookie.name === SESSION_COOKIE);
    expect(aCookie?.value, "the victim browser holds a real session cookie").toBeTruthy();

    const before = JSON.stringify({
      a: await snapshotSecurityState(a.workspaceId, a.userId),
      b: await snapshotSecurityState(b.workspaceId, b.userId),
      files: snapshotDiagramFiles(),
    });
    const beforeDom = await page.locator("body").innerText();
    const bCookiesBefore = JSON.stringify((await bApi.storageState()).cookies);

    // HTTP: a host-only cookie is shared across ports. The browser really delivers it.
    await page.evaluate(async (url) => {
      await fetch(url, { credentials: "include", mode: "no-cors" }).catch(() => undefined);
    }, `${recorder.sameSiteUrl}/probe`);
    await wait(page, 500);
    const delivered = recorder.hits.find((hit) => hit.url === "/probe");
    await shot(page, "BW-14-sibling-delivery");

    // The delivered value does not help the sibling deployment: the SAME browser cookie jar
    // reaches B on the sibling port, and B answers exact 401 with no session identity.
    const crossDeployment = await context.request.get(`${sibling.baseUrl}/api/diagrams`, {
      failOnStatusCode: false,
    });
    const crossBody = await crossDeployment.text();
    // A token renamed into B's namespace still fails B's independent key/salt.
    const renamedIntoBApi = await deploymentApi(
      playwright,
      sibling.baseUrl,
      bPolicy.sessionName,
      aCookie!.value,
    );
    const renamedIntoB = await renamedIntoBApi.get("/api/diagrams", { failOnStatusCode: false });
    const renamedBody = await renamedIntoB.text();
    // The reverse direction: B's credential presented to A is rejected too.
    const bAtAApi = await deploymentApi(playwright, APP(), SESSION_COOKIE, bToken);
    const bAtA = await bAtAApi.get("/api/diagrams", { failOnStatusCode: false });
    const bAtABody = await bAtA.text();
    await renamedIntoBApi.dispose();
    await bAtAApi.dispose();
    await shot(page, "BW-14-foreign-deployment-denied");

    const leaks = [
      a.email,
      b.email,
      a.userId,
      b.userId,
      a.workspaceId,
      b.workspaceId,
      diagram.id,
      marker,
    ];
    const denialBodies = [crossBody, renamedBody, bAtABody];
    const leaked = denialBodies.flatMap((body) => leaks.filter((value) => body.includes(value)));

    // B's own credential still works and its cookie jar is untouched by A's denial.
    const bControlAfter = await bApi.get("/api/diagrams");
    expect(bControlAfter.status(), await bControlAfter.text()).toBe(200);
    const bCookiesAfter = JSON.stringify((await bApi.storageState()).cookies);
    // The victim's own session is unchanged by the foreign rejection.
    const aControlApi = await deploymentApi(playwright, APP(), SESSION_COOKIE, aCookie!.value);
    const aControlAfter = await aControlApi.get("/api/diagrams", { failOnStatusCode: false });
    await aControlApi.dispose();
    const aStorageAfter = (await context.cookies()).find(
      (cookie) => cookie.name === SESSION_COOKIE,
    );

    const after = JSON.stringify({
      a: await snapshotSecurityState(a.workspaceId, a.userId),
      b: await snapshotSecurityState(b.workspaceId, b.userId),
      files: snapshotDiagramFiles(),
    });
    const afterDom = await page.locator("body").innerText();

    // Revoked-cookie control: A's credential stops working, B's own session is unaffected.
    await setUserActive(a.userId, false);
    const aRevokedApi = await deploymentApi(playwright, APP(), SESSION_COOKIE, aCookie!.value);
    const aRevoked = await aRevokedApi.get("/api/diagrams", { failOnStatusCode: false });
    const aRevokedBody = await aRevoked.text();
    await aRevokedApi.dispose();
    const bAfterRevoke = await bApi.get("/api/diagrams");
    await setUserActive(a.userId, true);

    // Drafts are origin-scoped: the sibling port's localStorage cannot see A's draft.
    const draftKey = `livemaid:offline-edit:bw14-${a.userId}`;
    await page.goto(APP(), { waitUntil: "domcontentloaded" });
    await page.evaluate((key) => window.localStorage.setItem(key, "A-DRAFT"), draftKey);
    await page.goto(`${sibling.baseUrl}/login`, { waitUntil: "domcontentloaded" });
    const draftAtB = await page.evaluate((key) => window.localStorage.getItem(key), draftKey);
    await page.goto(APP(), { waitUntil: "domcontentloaded" });
    const draftBackAtA = await page.evaluate((key) => window.localStorage.getItem(key), draftKey);

    const evidence = {
      cookieDomain: aCookie?.domain ?? null,
      cookiePath: aCookie?.path ?? null,
      cookieHasPort: Object.prototype.hasOwnProperty.call(aCookie ?? {}, "port"),
      deliveredToSiblingPort: Boolean(delivered?.cookie.includes(SESSION_COOKIE)),
      siblingDeploymentId: bPolicy.deploymentId,
      crossDeploymentStatus: crossDeployment.status(),
      crossDeploymentBody: crossBody,
      renamedIntoBStatus: renamedIntoB.status(),
      renamedIntoBBody: renamedBody,
      bAtAStatus: bAtA.status(),
      bAtABody,
      leaked,
      bControlBefore: bControlBefore.status(),
      bControlAfter: bControlAfter.status(),
      bCookiesUnaffected: bCookiesBefore === bCookiesAfter,
      aControlAfter: aControlAfter.status(),
      aCookieUnaffected: Boolean(aStorageAfter?.value),
      aRevokedStatus: aRevoked.status(),
      aRevokedBody,
      bAfterRevoke: bAfterRevoke.status(),
      draftAtB,
      draftBackAtA,
    };
    console.log("BW-14 evidence", JSON.stringify(evidence));

    expect(delivered?.cookie ?? "", "a host-only cookie is delivered to a sibling port").toContain(
      SESSION_COOKIE,
    );
    expect(crossDeployment.status(), "sibling deployment rejects the victim cookie").toBe(401);
    expect(crossBody, "sibling denial body is the exact unauthenticated body").toBe(
      '{"error":"Unauthorized"}',
    );
    expect(renamedIntoB.status(), "foreign token under B's name is rejected").toBe(401);
    expect(renamedBody).toBe('{"error":"Unauthorized"}');
    expect(bAtA.status(), "B's token presented to A is rejected").toBe(401);
    expect(bAtABody).toBe('{"error":"Unauthorized"}');
    expect(leaked, "a denial must not leak identity or content").toEqual([]);
    expect(bControlAfter.status(), "B keeps its own session").toBe(200);
    expect(bCookiesAfter, "B's own cookies are unaffected").toBe(bCookiesBefore);
    expect(aControlAfter.status(), "A's own session is unaffected").toBe(200);
    expect(aStorageAfter?.value, "A's cookie is not revoked by B's denial").toBe(aCookie!.value);
    expect(after, "denials mutate no user/workspace/preference/audit/diagram state").toBe(before);
    expect(afterDom, "denials change no rendered content").toBe(beforeDom);
    expect(aRevoked.status(), "a revoked A credential is rejected").toBe(401);
    expect(evidence.aRevokedBody, "revoked-cookie body is exact").toBe('{"error":"Unauthorized"}');
    expect(bAfterRevoke.status(), "revoking A does not revoke B").toBe(200);
    expect(draftAtB, "drafts are origin-scoped (not visible on the sibling port)").toBeNull();
    expect(draftBackAtA, "drafts remain available at their own origin").toBe("A-DRAFT");
  } finally {
    await setUserActive(a.userId, true);
    await context.close();
    await recorder.close();
    await deletePrefs([a.userId, b.userId]);
    await bApi.dispose();
    await sibling.stop();
    await cleanupDiagram(apiA, diagram.id);
    await apiA.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-15 — CRLF / HTML / control characters in rejected input
// ---------------------------------------------------------------------------

test("BW-15: rejected input cannot split responses, inject HTML or forge headers", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(150_000);
  const a = await seedWorkspace({ role: "admin", email: `bw15-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, a);
  const diagram = await createDiagram(api, uniqueName("bw15-base"));
  const canary = `bw15<i>html</i>${randomUUID().slice(0, 4)}`;
  const { context, page } = await newSession(browser, a);
  const headerChecks: Array<Record<string, string>> = [];
  try {
    await gotoWorkspace(page, a);

    const payloads = [
      `/api/diagrams?search=${encodeURIComponent("\r\nX-Injected: yes")}`,
      `/api/diagrams/${encodeURIComponent(`x\r\nX-Injected: yes`)}`,
      `/api/diagrams?limit=${encodeURIComponent("1\r\nSet-Cookie: pwn=1")}&offset=0`,
    ];
    for (const path of payloads) {
      const res = await context.request.get(`${APP()}${path}`, { failOnStatusCode: false });
      headerChecks.push({ path, ...res.headers() });
    }
    const login = await page.goto(
      `/login?error=${encodeURIComponent(canary)}&reason=${encodeURIComponent("\r\nX-Injected: yes")}`,
    );

    // Stored CRLF/HTML comment: rendered as text, never executed.
    await api.post(`/api/diagrams/${diagram.id}/comments`, {
      data: { content: `${canary}\r\nX-Injected: yes\n<script>window.__xss='bw15'</script>` },
    });
    await page.goto(`/workspace/${a.workspaceId}/editor/${diagram.id}`);
    await page.locator("svg").first().waitFor({ timeout: 30_000 });
    await wait(page, 1000);
    const xss = await page.evaluate(() => (window as unknown as { __xss?: string }).__xss);
    await shot(page, "BW-15-rejected-input");

    const injectedHeaders = headerChecks.flatMap((h) =>
      Object.entries(h).filter(
        ([name, value]) =>
          name !== "path" && /x-injected|set-cookie: pwn/i.test(`${name}: ${value}`),
      ),
    );
    const loginHeaders = login?.headers() ?? {};
    const evidence = {
      injectedHeaders,
      loginSetCookie: loginHeaders["set-cookie"] ?? null,
      xInjectedHeader: loginHeaders["x-injected"] ?? null,
      xss,
      loginUrl: page.url(),
    };
    console.log("BW-15 evidence", JSON.stringify(evidence));

    expect.soft(evidence.xInjectedHeader, "no injected response header").toBeNull();
    expect.soft(evidence.loginSetCookie, "no injected Set-Cookie header").toBeNull();
    expect.soft(injectedHeaders.length, "no response header may be forged by input").toBe(0);
    expect.soft(xss, "stored HTML/CRLF must never execute").toBeUndefined();
  } finally {
    await context.close();
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([a.userId]);
    await api.dispose();
  }
});

// ---------------------------------------------------------------------------
// BW-16 — no session in workspace mode with a populated local cache
// ---------------------------------------------------------------------------

test("BW-16: a populated local cache cannot hydrate or grant consent without a session", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(150_000);
  const a = await seedWorkspace({ role: "admin", email: `bw16-${randomUUID()}@example.test` });
  const api = await signedApi(playwright, a);
  const marker = `BW16CACHE${randomUUID().slice(0, 6).toUpperCase()}`;
  const diagram = await createDiagram(api, `bw16-${marker}`, {
    code: `flowchart TD\n  ${marker} --> B`,
  });
  const prefsKey = `livemaid:preferences:${a.userId}`;
  const pendingKey = `livemaid:preferences:pending:${a.userId}`;
  const draftKey = `livemaid:offline-edit:${diagram.id}`;

  const context = await browser.newContext({
    baseURL: APP(),
    viewport: { width: 1280, height: 900 },
  });
  await context.addInitScript(
    (args) => {
      window.localStorage.setItem(
        args.prefsKey,
        JSON.stringify({
          viewMode: "list",
          sortBy: "name",
          currentFolderId: null,
          theme: "dark",
          usageAnalytics: true,
          debugReporting: true,
        }),
      );
      window.localStorage.setItem(args.pendingKey, JSON.stringify({ usageAnalytics: true }));
      window.localStorage.setItem(
        args.draftKey,
        JSON.stringify({
          diagramId: args.diagramId,
          baseCode: "flowchart TD\n  SERVER --> B",
          pendingCode: `flowchart TD\n  ${args.marker} --> B`,
          updatedAt: Date.now(),
        }),
      );
    },
    { prefsKey, pendingKey, draftKey, diagramId: diagram.id, marker },
  );
  const page = await context.newPage();
  const preferenceRequests: string[] = [];
  const telemetryRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/preferences"))
      preferenceRequests.push(`${req.method()} ${req.url()}`);
    if (/sentry\.io|ingest\./i.test(req.url())) telemetryRequests.push(req.url());
  });
  try {
    await page.goto("/");
    await wait(page, 2500);
    const home = await page.evaluate(() => ({
      url: location.pathname,
      text: document.body.innerText.slice(0, 600),
      consent: (
        window as unknown as {
          LiveMaidDiagnostics?: {
            getStatus?: () => { usageAnalytics?: boolean; debugReporting?: boolean };
          };
        }
      ).LiveMaidDiagnostics?.getStatus?.(),
    }));
    await shot(page, "BW-16-no-session-home");

    await page.goto("/login");
    await wait(page, 1500);
    const login = await page.evaluate(() => ({
      url: location.pathname,
      text: document.body.innerText.slice(0, 600),
      consent: (
        window as unknown as {
          LiveMaidDiagnostics?: {
            getStatus?: () => { usageAnalytics?: boolean; debugReporting?: boolean };
          };
        }
      ).LiveMaidDiagnostics?.getStatus?.(),
    }));
    await shot(page, "BW-16-no-session-login");

    const evidence = {
      home,
      login,
      preferenceRequests,
      telemetryRequests,
      markerVisible: home.text.includes(marker) || login.text.includes(marker),
    };
    console.log("BW-16 evidence", JSON.stringify(evidence));

    expect.soft(home.url, "workspace mode without a session goes to /login").toBe("/login");
    expect
      .soft(evidence.markerVisible, "cached offline draft must not hydrate on login pages")
      .toBe(false);
    expect
      .soft(
        home.consent?.usageAnalytics ?? false,
        "cached consent must not be inherited without a session",
      )
      .toBe(false);
    expect
      .soft(login.consent?.debugReporting ?? false, "cached debug consent must not be inherited")
      .toBe(false);
    expect.soft(preferenceRequests.length, "no preference request without an owner").toBe(0);
    // Observation (reported separately): the Sentry SDK initialises and ships envelopes even with
    // both consent flags false. Consent flags themselves are not inherited (checked above).
    console.log("BW-16 telemetry envelope requests", JSON.stringify(telemetryRequests));

    // Positive control: the same cache is used once the owner is signed in.
    const authed = await newSession(browser, a);
    try {
      await authed.context.addInitScript(
        (args) => {
          window.localStorage.setItem(
            `livemaid:offline-edit:${args.id}`,
            JSON.stringify({
              diagramId: args.id,
              baseCode: "flowchart TD\n  SERVER --> B",
              pendingCode: `flowchart TD\n  ${args.marker} --> B`,
              updatedAt: Date.now(),
            }),
          );
        },
        { id: diagram.id, marker },
      );
      await installObservers(authed.context, marker);
      await authed.page.goto(`/workspace/${a.workspaceId}/editor/${diagram.id}`);
      await wait(authed.page, 2500);
      const body = await authed.page.locator("body").innerText();
      expect
        .soft(body.includes(marker), "positive control: the owner's cache works for the owner")
        .toBe(true);
    } finally {
      await authed.context.close();
    }
  } finally {
    await context.close();
    await cleanupDiagram(api, diagram.id);
    await deletePrefs([a.userId]);
    await api.dispose();
  }
});

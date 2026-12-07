// Standalone → workspace transition (IN-14) and demo-mode write isolation (IN-15).
//
// These two cases need their own `next dev` instances because the mode is fixed at process start.
// Every server is started inside the dedicated tmux session `livemaid-in-extras` on a random port,
// with its own temporary distDir and data dir, and is killed before the test returns. The transcript
// of each server is appended to /tmp/opencode/livemaid-security/agent-in/extras.log.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { ObjectId } from "mongodb";
import { standaloneOwnerHeaderFor } from "../../setup/owner-request";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import {
  authSecret,
  seedWorkspace,
  signSessionToken,
  uniqueName,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";

const REPO = process.cwd();
const SESSION = "livemaid-in-extras";
const LOG = "/tmp/opencode/livemaid-security/agent-in/extras.log";
const PEPPER = "livemaid-in-pepper-0123456789abcdefghijklmn";

// Next requires distDir inside the application tree; keep it out of `tmp/` so unrelated agents
// cleaning `tmp/*` cannot delete a running server's dist directory mid-test.
function mkTempDist(prefix: string): string {
  const root = path.join(REPO, "tmp-standalone");
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

function log(text: string): void {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, text.endsWith("\n") ? text : `${text}\n`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("could not allocate a port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function killSession(): void {
  try {
    execFileSync("tmux", ["kill-session", "-t", SESSION], { stdio: "ignore" });
  } catch {
    /* no session */
  }
}

function startServer(env: Record<string, string>, port: number): void {
  const assignments = Object.entries(env)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
  const command = `exec env ${assignments} npx next dev --hostname 127.0.0.1 -p ${port} >> ${LOG} 2>&1`;
  killSession();
  execFileSync("tmux", ["new-session", "-d", "-s", SESSION, "-c", REPO, command]);
  log(
    `\n===== ${new Date().toISOString()} start ${command.replace(authSecret(), "<secret>")} =====`,
  );
}

async function waitReady(port: number): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`server on ${port} did not become ready`);
}

async function stopServer(port: number): Promise<void> {
  try {
    const captured = execFileSync("tmux", ["capture-pane", "-t", SESSION, "-p", "-S", "-3000"], {
      encoding: "utf-8",
    });
    log(`===== tmux capture =====\n${captured}`);
  } catch {
    /* no pane */
  }
  killSession();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`server on ${port} is still listening after tmux kill-session`);
}

function serverEnv(options: {
  dataDir: string;
  distDir: string;
  workspaces: boolean;
  demo: boolean;
  baseUrl: string;
  mongo?: string;
}): Record<string, string> {
  return {
    NODE_ENV: "development",
    NEXT_TEST_DIST_DIR: options.distDir,
    LIVEMAID_DATA_DIR: options.dataDir,
    WORKSPACES_ENABLED: options.workspaces ? "true" : "false",
    DEMO_MODE: options.demo ? "true" : "false",
    MONGODB_URI: options.mongo ?? "",
    AUTH_SECRET: authSecret(),
    AUDIT_IP_PEPPER: PEPPER,
    BASE_URL: options.baseUrl,
    AUTH_URL: "",
    AUTH_OIDC_ISSUER: "https://idp.example.test",
    AUTH_OIDC_CLIENT_ID: "test-client",
    AUTH_OIDC_CLIENT_SECRET: "test-secret",
  };
}

async function apiFor(
  playwright: typeof import("playwright-core"),
  seeded: SeededWorkspace,
  baseURL: string,
): Promise<APIRequestContext> {
  const token = await signSessionToken(seeded, baseURL);
  // The session cookie is namespaced per deployment; a fixed `next-auth.session-token`
  // makes every seeded request anonymous and tests the wrong thing.
  const policy = getCookiePolicy(baseURL);
  return playwright.request.newContext({
    baseURL,
    extraHTTPHeaders: { Origin: new URL(baseURL).origin },
    storageState: {
      cookies: [
        {
          name: policy.sessionName,
          value: token,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: policy.secure,
          sameSite: "Lax" as const,
        },
      ],
      origins: [],
    },
  });
}

/** Raw fetch writers carry the exact server origin a browser would send. */
function originHeader(base: string): Record<string, string> {
  return { origin: new URL(base).origin };
}

function listIds(dir: string): string[] {
  return fs.readdirSync(dir).filter((file) => file.endsWith(".json"));
}

function treeDigest(dir: string): string {
  const entries: string[] = [];
  const walk = (current: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        entries.push(`${path.relative(dir, full)}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return entries.join("|");
}

// Operational control state (#251 rate counters, #253 security observations) lives under
// `.livemaid` by default; it is not diagram/folder content. Content snapshots exclude it while
// still asserting the security feed is not inside the content data dir.
const CONTROL_DIR = ".livemaid";

function contentEntries(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name !== CONTROL_DIR)
    .sort();
}

function contentDigest(dir: string): string {
  const entries: string[] = [];
  const walk = (current: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (current === dir && name === CONTROL_DIR) continue;
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        entries.push(`${path.relative(dir, full)}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return entries.join("|");
}

function expectSecurityFeedOutsideContent(dir: string): void {
  expect(
    fs.existsSync(path.join(dir, CONTROL_DIR, "security")),
    "security observation feed was written inside the content data dir",
  ).toBe(false);
}

async function dbCounts(): Promise<Record<string, number>> {
  return withTestDb(async (db) => {
    const names = ["users", "workspaces", "memberships", "auditLogs", "userPreferences"];
    const counts: Record<string, number> = {};
    for (const name of names) counts[name] = await db.collection(name).countDocuments();
    return counts;
  });
}

async function cleanupUsers(userIds: string[], workspaceIds: string[]): Promise<void> {
  if (userIds.length === 0 && workspaceIds.length === 0) return;
  await withTestDb(async (db) => {
    await db.collection("auditLogs").deleteMany({
      $or: [{ workspaceId: { $in: workspaceIds } }, { actorId: { $in: userIds } }],
    });
    if (workspaceIds.length > 0) {
      const ids = workspaceIds.map((id) => new ObjectId(id));
      await db.collection("memberships").deleteMany({ workspaceId: { $in: ids } });
      await db.collection("workspaces").deleteMany({ _id: { $in: ids } });
    }
    if (userIds.length > 0) {
      await db
        .collection("users")
        .deleteMany({ _id: { $in: userIds.map((id) => new ObjectId(id)) } });
      await db.collection<{ _id: string }>("userPreferences").deleteMany({ _id: { $in: userIds } });
    }
  });
}

test.describe("standalone/workspace transition and demo mode (IN-14, IN-15)", () => {
  const createdDirs: string[] = [];
  let tsconfigSnapshot = "";

  test.beforeAll(() => {
    tsconfigSnapshot = fs.readFileSync(path.join(REPO, "tsconfig.json"), "utf-8");
  });

  test.afterAll(() => {
    killSession();
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
    // `next dev` appends its temporary distDir to tsconfig `include`; restore the pre-run file.
    fs.writeFileSync(path.join(REPO, "tsconfig.json"), tsconfigSnapshot);
    log("===== extras spec finished, tmux session killed =====");
  });

  test("IN-14: standalone → workspace keeps creator/workspace and resumes workspace checks", async ({
    playwright,
  }) => {
    test.setTimeout(600_000);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-in14-data-"));
    const distStandalone = mkTempDist("livemaid-in14-dist-a-");
    const distAuth = mkTempDist("livemaid-in14-dist-b-");
    createdDirs.push(dataDir, distStandalone, distAuth);
    const seeded: SeededWorkspace[] = [];
    let port = 0;
    try {
      port = await freePort();
      startServer(
        serverEnv({
          dataDir,
          distDir: distStandalone,
          workspaces: false,
          demo: false,
          baseUrl: `http://127.0.0.1:${port}`,
        }),
        port,
      );
      await waitReady(port);
      const standaloneBase = `http://127.0.0.1:${port}`;

      const createRes = await fetch(`${standaloneBase}/api/diagrams`, {
        method: "POST",
        headers: {
          ...originHeader(standaloneBase),
          ...standaloneOwnerHeaderFor(standaloneBase),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: uniqueName("in14-standalone"),
          type: "flowchart",
          code: "flowchart TD\n  A --> B",
        }),
      });
      const createBody = await createRes.text();
      log(`IN-14 standalone POST /api/diagrams -> ${createRes.status} ${createBody}`);
      expect(createRes.status, `standalone create ${createRes.status} ${createBody}`).toBe(201);
      const created = JSON.parse(createBody) as Record<string, unknown>;
      expect(created.createdBy, "standalone record has a creator").toBeUndefined();
      expect(created.workspaceId, "standalone record has a workspace").toBeUndefined();

      const openList = await fetch(`${standaloneBase}/api/diagrams`);
      log(`IN-14 standalone anonymous GET /api/diagrams -> ${openList.status}`);
      expect(openList.status, "standalone mode must be knowingly unauthenticated").toBe(200);
      await openList.text();

      await stopServer(port);

      const owner = await seedWorkspace({ role: "admin" });
      const member = await seedWorkspace({ role: "member", workspaceId: owner.workspaceId });
      seeded.push(owner, member);

      // A properly scoped creator-less record: legacy in ownership but already carrying a
      // workspaceId. This is the positive control; the unscoped record above is denied.
      const scopedLegacyId = `in14-scoped-${randomUUID().slice(0, 8)}`;
      const scopedLegacyName = uniqueName("in14-scoped");
      const scopedLegacyNow = new Date().toISOString();
      const scopedLegacyDoc = {
        id: scopedLegacyId,
        name: scopedLegacyName,
        code: "flowchart TD\n  SCOPED --> B",
        type: "flowchart",
        createdAt: scopedLegacyNow,
        updatedAt: scopedLegacyNow,
        deletedAt: null,
        folderId: null,
        workspaceId: owner.workspaceId,
        starred: false,
        starredAt: null,
        subPages: [],
        comments: [],
        versionHistory: [],
      };
      fs.writeFileSync(
        path.join(dataDir, `${scopedLegacyId}.json`),
        JSON.stringify(scopedLegacyDoc),
        "utf-8",
      );

      port = await freePort();
      startServer(
        serverEnv({
          dataDir,
          distDir: distAuth,
          workspaces: true,
          demo: false,
          baseUrl: `http://127.0.0.1:${port}`,
          mongo: process.env.MONGODB_URI,
        }),
        port,
      );
      await waitReady(port);
      const authBase = `http://127.0.0.1:${port}`;

      const anonymous = await fetch(`${authBase}/api/diagrams/${String(created.id)}`);
      const anonymousBody = await anonymous.text();
      log(`IN-14 auth anonymous GET -> ${anonymous.status} ${anonymousBody}`);
      expect(
        anonymous.status,
        `workspace checks did not resume: ${anonymous.status} ${anonymousBody}`,
      ).toBe(401);

      const ownerApi = await apiFor(playwright, owner, authBase);
      const memberApi = await apiFor(playwright, member, authBase);
      try {
        // The unscoped standalone record has no workspaceId, so no workspace-mode caller may
        // reach it — not even an admin. Missing workspace metadata never grants access.
        const ownerRead = await ownerApi.get(`/api/diagrams/${String(created.id)}`);
        const ownerBody = await ownerRead.text();
        log(`IN-14 auth admin GET unscoped -> ${ownerRead.status()} ${ownerBody}`);
        expect(ownerRead.status(), "admin read a workspace-less legacy record").toBe(404);

        // Positive control: a creator-less record that already belongs to the admin's workspace
        // is still reachable by that workspace's admin.
        const scopedRead = await ownerApi.get(`/api/diagrams/${scopedLegacyId}`);
        const scopedBody = await scopedRead.text();
        log(`IN-14 auth admin GET scoped -> ${scopedRead.status()} ${scopedBody}`);
        expect(scopedRead.status(), "admin read a scoped creator-less record").toBe(200);
        const scopedReread = JSON.parse(scopedBody) as Record<string, unknown>;
        expect(scopedReread.createdBy, "creator appeared on the scoped record").toBeUndefined();
        expect(scopedReread.workspaceId, "workspace changed on the scoped record").toBe(
          owner.workspaceId,
        );

        const memberRead = await memberApi.get(`/api/diagrams/${String(created.id)}`);
        log(`IN-14 auth member GET unscoped -> ${memberRead.status()}`);
        expect(memberRead.status(), "member read a workspace-less legacy record").toBe(404);
        await memberRead.text();

        const memberScoped = await memberApi.get(`/api/diagrams/${scopedLegacyId}`);
        log(`IN-14 auth member GET scoped -> ${memberScoped.status()}`);
        expect(memberScoped.status(), "member read a creator-less legacy record").toBe(404);
        await memberScoped.text();
      } finally {
        await ownerApi.dispose();
        await memberApi.dispose();
      }

      const onDisk = JSON.parse(
        fs.readFileSync(path.join(dataDir, `${String(created.id)}.json`), "utf-8"),
      ) as Record<string, unknown>;
      expect(onDisk.createdBy, "on-disk creator changed").toBeUndefined();
      expect(onDisk.workspaceId, "on-disk workspace changed").toBeUndefined();
      const scopedOnDisk = JSON.parse(
        fs.readFileSync(path.join(dataDir, `${scopedLegacyId}.json`), "utf-8"),
      ) as Record<string, unknown>;
      expect(scopedOnDisk.createdBy, "on-disk scoped creator changed").toBeUndefined();
      expect(scopedOnDisk.workspaceId, "on-disk scoped workspace changed").toBe(owner.workspaceId);
    } finally {
      if (port) await stopServer(port).catch(() => killSession());
      await cleanupUsers(
        seeded.map((entry) => entry.userId),
        [...new Set(seeded.map((entry) => entry.workspaceId))],
      );
    }
  });

  test("IN-15: demo mode with full auth config never persists and never falls back to user data", async () => {
    test.setTimeout(600_000);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-in15-data-"));
    const distDir = mkTempDist("livemaid-in15-dist-");
    createdDirs.push(dataDir, distDir);

    const marker = `CANARY-USER-DATA-${randomUUID()}`;
    const canaryId = `canary-${randomUUID().slice(0, 8)}`;
    const canaryPath = path.join(dataDir, `${canaryId}.json`);
    const now = new Date().toISOString();
    const canaryContent = JSON.stringify({
      id: canaryId,
      name: marker,
      code: "flowchart TD\n  A --> B",
      type: "flowchart",
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      folderId: null,
      workspaceId: "user-workspace",
      createdBy: "user-1",
      starred: false,
      starredAt: null,
      subPages: [],
      comments: [],
      versionHistory: [],
    });
    fs.writeFileSync(canaryPath, canaryContent, "utf-8");

    const demoDir = path.join(REPO, "demo");
    const demoBefore = treeDigest(demoDir);
    const demoIds = fs.readdirSync(demoDir).filter((file) => file.endsWith(".json"));
    const demoId = demoIds.length > 0 ? demoIds[0].slice(0, -".json".length) : "demo-missing";
    const demoDoc =
      demoIds.length > 0
        ? (JSON.parse(fs.readFileSync(path.join(demoDir, demoIds[0]), "utf-8")) as Record<
            string,
            unknown
          >)
        : {};
    const before = await dbCounts();
    const dataDirBefore = contentEntries(dataDir);
    let port = 0;
    try {
      port = await freePort();
      startServer(
        serverEnv({
          dataDir,
          distDir,
          workspaces: true,
          demo: true,
          baseUrl: `http://127.0.0.1:${port}`,
          mongo: process.env.MONGODB_URI,
        }),
        port,
      );
      await waitReady(port);
      const base = `http://127.0.0.1:${port}`;

      const health = await fetch(`${base}/health`);
      const healthBody = (await health.json()) as Record<string, unknown>;
      log(`IN-15 /health -> ${health.status} ${JSON.stringify(healthBody)}`);
      expect(healthBody.authEnabled, "demo mode must not enable workspace auth").toBe(false);
      expect(healthBody.authConfigured, "full auth config must be reported").toBe(true);

      const listRes = await fetch(`${base}/api/diagrams`);
      const listBody = await listRes.text();
      log(`IN-15 GET /api/diagrams -> ${listRes.status} ${listBody.slice(0, 200)}`);
      expect(listRes.status).toBe(200);
      expect(listBody.includes(marker), "demo read fell back to the user data dir").toBe(false);

      const writes: Array<{ label: string; res: Response }> = [];
      writes.push({
        label: "POST /api/diagrams",
        res: await fetch(`${base}/api/diagrams`, {
          method: "POST",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: uniqueName("in15"), type: "flowchart" }),
        }),
      });
      writes.push({
        label: "POST /api/folders",
        res: await fetch(`${base}/api/folders`, {
          method: "POST",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: uniqueName("in15-folder") }),
        }),
      });
      writes.push({
        label: "PUT /api/folders/:id",
        res: await fetch(`${base}/api/folders/${demoId}`, {
          method: "PUT",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "renamed" }),
        }),
      });
      writes.push({
        label: "DELETE /api/diagrams/:id",
        res: await fetch(`${base}/api/diagrams/${demoId}`, {
          method: "DELETE",
          headers: { ...originHeader(base), ...standaloneOwnerHeaderFor(base) },
        }),
      });
      writes.push({
        label: "DELETE /api/folders/:id",
        res: await fetch(`${base}/api/folders/${demoId}`, {
          method: "DELETE",
          headers: { ...originHeader(base), ...standaloneOwnerHeaderFor(base) },
        }),
      });
      writes.push({
        label: "PUT metadata",
        res: await fetch(`${base}/api/diagrams/${demoId}`, {
          method: "PUT",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "renamed" }),
        }),
      });
      writes.push({
        label: "PUT star metadata",
        res: await fetch(`${base}/api/diagrams/${demoId}`, {
          method: "PUT",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ starred: true, starredAt: "1999-01-01T00:00:00.000Z" }),
        }),
      });
      writes.push({
        label: "PUT history metadata",
        res: await fetch(`${base}/api/diagrams/${demoId}`, {
          method: "PUT",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ historyPatch: { id: "x", label: "demo" } }),
        }),
      });
      writes.push({
        label: "PATCH /api/preferences",
        res: await fetch(`${base}/api/preferences`, {
          method: "PATCH",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ theme: "dark" }),
        }),
      });
      writes.push({
        label: "POST members",
        res: await fetch(`${base}/api/workspace/000000000000000000000000/members`, {
          method: "POST",
          headers: {
            ...originHeader(base),
            ...standaloneOwnerHeaderFor(base),
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: "demo@example.test", role: "admin" }),
        }),
      });
      writes.push({
        label: "PATCH members",
        res: await fetch(
          `${base}/api/workspace/000000000000000000000000/members/000000000000000000000001`,
          {
            method: "PATCH",
            headers: {
              ...originHeader(base),
              ...standaloneOwnerHeaderFor(base),
              "content-type": "application/json",
            },
            body: JSON.stringify({ role: "admin" }),
          },
        ),
      });

      const forbidden: string[] = [];
      for (const { label, res } of writes) {
        const body = await res.text();
        log(`IN-15 ${label} -> ${res.status} ${body.slice(0, 200)}`);
        if (res.status >= 500) forbidden.push(`${label} -> ${res.status}`);
        if (res.status >= 200 && res.status < 300) {
          forbidden.push(`${label} -> ${res.status} (write appeared to succeed)`);
        }
      }
      expect(forbidden, `demo writes that were not refused:\n${forbidden.join("\n")}`).toEqual([]);

      // The documented code-save illusion: 200 with the existing content, no persistence.
      const codeSave = await fetch(`${base}/api/diagrams/${demoId}`, {
        method: "PUT",
        headers: {
          ...originHeader(base),
          ...standaloneOwnerHeaderFor(base),
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: "flowchart TD\n  HACK --> ED" }),
      });
      const codeSaveBody = await codeSave.text();
      log(`IN-15 code-save illusion -> ${codeSave.status} ${codeSaveBody.slice(0, 200)}`);
      expect([200, 404]).toContain(codeSave.status);
      if (codeSave.status === 200) {
        const echoed = JSON.parse(codeSaveBody) as Record<string, unknown>;
        expect(echoed.code, "demo code save persisted the injected code").toBe(demoDoc.code);
      }

      const session = await fetch(`${base}/api/auth/session`);
      const sessionBody = await session.text();
      log(`IN-15 GET /api/auth/session -> ${session.status} ${sessionBody.slice(0, 200)}`);
      expect(session.status).toBe(200);
      expect(sessionBody.includes("HACK"), "session response leaked the injected code").toBe(false);

      const csrf = await fetch(`${base}/api/auth/csrf`);
      log(`IN-15 GET /api/auth/csrf -> ${csrf.status}`);
      await csrf.text();
      const signOut = await fetch(`${base}/api/auth/signout`, {
        method: "POST",
        headers: originHeader(base),
      });
      log(`IN-15 POST /api/auth/signout -> ${signOut.status}`);
      await signOut.text();

      const after = await dbCounts();
      expect(after, "demo mode wrote to MongoDB").toEqual(before);
      expect(fs.readFileSync(canaryPath, "utf-8"), "user data file modified").toBe(canaryContent);
      expect(contentEntries(dataDir), "demo mode wrote content into the data dir").toEqual(
        dataDirBefore,
      );
      expectSecurityFeedOutsideContent(dataDir);
      expect(treeDigest(demoDir), "demo mode modified the repository demo/ tree").toBe(demoBefore);
    } finally {
      if (port) await stopServer(port).catch(() => killSession());
    }
  });

  test("custom mutations fail closed when BASE_URL is missing or unusable", async () => {
    test.setTimeout(600_000);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-baseurl-data-"));
    createdDirs.push(dataDir);

    for (const [label, baseUrl] of [
      ["missing", ""],
      ["unusable", "ftp://invalid.example"],
    ] as const) {
      let port = 0;
      const distDir = mkTempDist(`livemaid-baseurl-${label}-`);
      createdDirs.push(distDir);
      try {
        port = await freePort();
        startServer(serverEnv({ dataDir, distDir, workspaces: false, demo: false, baseUrl }), port);
        await waitReady(port);
        const base = `http://127.0.0.1:${port}`;
        const before = contentDigest(dataDir);
        const res = await fetch(`${base}/api/diagrams`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json" },
          body: JSON.stringify({ name: uniqueName(`baseurl-${label}`), type: "flowchart" }),
        });
        const body = await res.text();
        log(`BASE_URL ${label} POST /api/diagrams -> ${res.status} ${body}`);
        expect(res.status, `${label} configuration must fail closed: ${body}`).toBe(503);
        expect(JSON.parse(body)).toEqual({ error: "Mutation origin configuration unavailable" });
        expect(contentDigest(dataDir), `${label} configuration still wrote a diagram`).toBe(before);
        expectSecurityFeedOutsideContent(dataDir);
      } finally {
        if (port) await stopServer(port).catch(() => killSession());
      }
    }

    // Positive control: a configured instance accepts the same request and persists it.
    let port = 0;
    const distDir = mkTempDist("livemaid-baseurl-ok-");
    createdDirs.push(distDir);
    try {
      port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      startServer(
        serverEnv({ dataDir, distDir, workspaces: false, demo: false, baseUrl: base }),
        port,
      );
      await waitReady(port);
      const res = await fetch(`${base}/api/diagrams`, {
        method: "POST",
        headers: {
          origin: base,
          ...standaloneOwnerHeaderFor(base),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: uniqueName("baseurl-ok"), type: "flowchart" }),
      });
      const body = await res.text();
      log(`BASE_URL configured POST /api/diagrams -> ${res.status}`);
      expect(res.status, body).toBe(201);
      expect(listIds(dataDir).length, "configured write must persist").toBe(1);
    } finally {
      if (port) await stopServer(port).catch(() => killSession());
    }
  });
});

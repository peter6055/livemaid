// Global setup for the production deployment security suite (#227).
//
// Owns two real production builds served over HTTPS behind an in-process reverse
// proxy (root deployment and a `/livemaid` sub-path deployment), a disposable local
// OIDC provider, and the disposable `*_e2e_auth` database. It refuses any database
// name without the test suffix, snapshots/restores tsconfig.json bytes and kills
// every process it starts.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { MongoClient } from "mongodb";
import { getRandomPort } from "./get-random-port.mjs";
import { startHttpsProxy } from "./deploy-proxy.mjs";
import { startSecurityAlertReceiver } from "./security-alert-receiver.mjs";

const DB_SUFFIX = "_e2e_auth";
const COLLECTIONS = [
  "users",
  "workspaces",
  "memberships",
  "auditLogs",
  "rateLimitBuckets",
  "accounts",
  "userPreferences",
  "securityEvents",
];

const AUTH_SECRET = "livemaid-deploy-e2e-secret-0123456789abcdefghijklmn";
const AUDIT_IP_PEPPER = "livemaid-deploy-e2e-pepper-0123456789abcdefghijklmn";
const OIDC_CLIENT_ID = "livemaid-test-client";
const OIDC_CLIENT_SECRET = "livemaid-test-secret";

const EVIDENCE_DIR =
  process.env.DEPLOY_EVIDENCE_DIR || "/tmp/opencode/livemaid-security/agent-op/evidence";

function openClient(uri) {
  return new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
}

async function verifyDatabase(uri) {
  const client = openClient(uri);
  try {
    await client.connect();
    const name = client.db().databaseName;
    if (!name.endsWith(DB_SUFFIX)) {
      throw new Error(
        `Refusing to reset database "${name}": the deployment suite requires a database name ending in "${DB_SUFFIX}".`,
      );
    }
  } finally {
    await client.close().catch(() => {});
  }
}

async function resetDatabase(uri) {
  const client = openClient(uri);
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(DB_SUFFIX)) {
      throw new Error(`Refusing to reset database "${db.databaseName}"`);
    }
    for (const collection of COLLECTIONS) {
      await db
        .collection(collection)
        .drop()
        .catch(() => {
          /* collection does not exist yet */
        });
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function prepareStandalone(label, distDir) {
  const relativeDist = relative(process.cwd(), distDir);
  const standaloneRoot = join(distDir, "standalone");
  const serverEntry = join(standaloneRoot, "server.js");
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`[${label}] standalone server entry missing: ${serverEntry}`);
  }
  // The production image strips .env files; do the same here so a cold instance cannot inherit
  // the repository's local configuration for a deliberately missing-value case.
  for (const entry of fs.readdirSync(standaloneRoot)) {
    if (entry === ".env" || entry.startsWith(".env.")) {
      rmSync(join(standaloneRoot, entry), { force: true });
    }
  }
  // Next standalone does not copy client assets; place them where the baked
  // distDir expects them (`standalone/<distDir>/static`) and mirror public/.
  const staticSource = join(distDir, "static");
  const staticTarget = join(standaloneRoot, relativeDist, "static");
  if (fs.existsSync(staticSource)) {
    fs.cpSync(staticSource, staticTarget, { recursive: true });
  }
  const publicSource = join(process.cwd(), "public");
  if (fs.existsSync(publicSource)) {
    fs.cpSync(publicSource, join(standaloneRoot, "public"), { recursive: true });
  }
  return serverEntry;
}

function killProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    /* already dead */
  }
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    proc.once("exit", resolve);
    proc.once("error", resolve);
  });
  killProcess(proc);
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      resolve(undefined);
    }, 5000);
    timer.unref?.();
  });
  await Promise.race([exited, timeout]);
}

async function waitForListener(url, label) {
  const deadline = Date.now() + 120_000;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.status > 0) return res.status;
      lastError = `status ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} did not become ready at ${url}: ${lastError}`);
}

/** Listener startup is separate from readiness: only a real 200/ok proves the deployment. */
async function waitForReady(url, label) {
  const deadline = Date.now() + 120_000;
  let last = "no attempt";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      last = `status ${res.status}`;
      if (res.status === 200) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} did not report ready at ${url}: ${last}`);
}

export default async function globalSetup() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error(
      "MONGODB_URI is required (database name must end in _e2e_auth, e.g. mongodb://127.0.0.1:27017/livemaid_sec7_e2e_auth).",
    );
  }
  await verifyDatabase(mongoUri);
  await resetDatabase(mongoUri);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const tsconfigSnapshot = readFileSync(tsconfigPath, "utf8");

  const prebuiltRoot = process.env.DEPLOY_PREBUILT_ROOT;
  const prebuiltSub = process.env.DEPLOY_PREBUILT_SUB;
  const reuseRoot = Boolean(prebuiltRoot && fs.existsSync(join(prebuiltRoot, "BUILD_ID")));
  const reuseSub = Boolean(prebuiltSub && fs.existsSync(join(prebuiltSub, "BUILD_ID")));
  const rootDist = reuseRoot
    ? prebuiltRoot
    : mkdtempSync(join(process.cwd(), "tmp", "deploy-root-next-"));
  const subDist = reuseSub
    ? prebuiltSub
    : mkdtempSync(join(process.cwd(), "tmp", "deploy-sub-next-"));
  const dataRoot = mkdtempSync(join(tmpdir(), "livemaid-deploy-root-data-"));
  const dataSub = mkdtempSync(join(tmpdir(), "livemaid-deploy-sub-data-"));

  // Disposable local IdP so the real authorization-code flow (and its redirect
  // URI / cookie handling) is exercised instead of bypassed with a seeded JWT.

  const rootPort = await getRandomPort();
  const subPort = await getRandomPort();
  const rootProxyPort = await getRandomPort();
  const subProxyPort = await getRandomPort();
  const alertReceiverPort = await getRandomPort();

  const rootDirect = `http://127.0.0.1:${rootPort}`;
  const subDirect = `http://127.0.0.1:${subPort}`;
  const rootUrl = `https://localhost:${rootProxyPort}`;
  const subUrl = `https://localhost:${subProxyPort}/livemaid`;

  const certDir = mkdtempSync(join(tmpdir(), "livemaid-deploy-cert-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  const openssl = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { cwd: certDir, encoding: "utf8" },
  );
  if (openssl.status !== 0) {
    throw new Error(`openssl certificate generation failed: ${openssl.stderr || openssl.stdout}`);
  }
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);

  // The fake IdP terminates TLS with the same disposable cert, so the production
  // HTTPS-only issuer rule holds under test. The app trusts this CA via
  // NODE_EXTRA_CA_CERTS; only this harness certificate is trusted.
  process.env.OIDC_CLIENT_ID = OIDC_CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = OIDC_CLIENT_SECRET;
  process.env.OIDC_IDP_TLS_KEY = keyPath;
  process.env.OIDC_IDP_TLS_CERT = certPath;
  process.env.NODE_EXTRA_CA_CERTS = certPath;
  const { fakeOidc } = await import("./fake-oidc-idp.mjs");

  // Dedicated authenticated security-alert sink. The server SDK verifies the receiver's TLS
  // certificate through NODE_EXTRA_CA_CERTS; the receiver verifies the Sentry key.
  const ALERT_PUBLIC_KEY = "0123456789abcdef0123456789abcdef";
  const alertCaptureFile = join(EVIDENCE_DIR, "security-alerts.jsonl");
  const alertDsn = `https://${ALERT_PUBLIC_KEY}@127.0.0.1:${alertReceiverPort}/42`;
  const alertReceiver = await startSecurityAlertReceiver({
    key,
    cert,
    port: alertReceiverPort,
    captureFile: alertCaptureFile,
    publicKey: ALERT_PUBLIC_KEY,
    projectId: 42,
  });

  // The tsconfig rewrite below is process-global, so concurrent harness runs must
  // build one at a time or they restore each other's transient excludes/includes.
  function withBuildLock(run) {
    const tmpRoot = join(process.cwd(), "tmp");
    const lockPath = join(tmpRoot, "deploy-build.lock");
    mkdirSync(tmpRoot, { recursive: true });
    for (let waited = 0; ; waited += 1) {
      try {
        closeSync(openSync(lockPath, "wx"));
        break;
      } catch (error) {
        const stale =
          Date.now() - fs.statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs > 1_200_000;
        if (stale) rmSync(lockPath, { force: true });
        if (error.code !== "EEXIST" || waited >= 1800) throw error;
        spawnSync("sleep", ["1"]);
      }
    }
    try {
      return run();
    } finally {
      rmSync(lockPath, { force: true });
    }
  }

  function build(label, distDir, baseUrl) {
    return withBuildLock(() => {
      const logPath = join(EVIDENCE_DIR, `build-${label}.log`);
      const fd = openSync(logPath, "w");
      // Other agents' in-progress E2E specs live under tsconfig's `**/*.ts` include and
      // can break `next build` type-checking. Exclude the test tree only for this build
      // (app source is still fully type-checked) and restore the exact bytes afterwards.
      const tsconfigBeforeBuild = readFileSync(tsconfigPath, "utf8");
      try {
        const parsed = JSON.parse(tsconfigBeforeBuild);
        parsed.exclude = Array.from(
          new Set([...(Array.isArray(parsed.exclude) ? parsed.exclude : []), "tests"]),
        );
        writeFileSync(tsconfigPath, `${JSON.stringify(parsed, null, 2)}\n`);
      } catch {
        // Non-JSON tsconfig: leave it alone rather than risk corrupting it.
      }
      const result = spawnSync("npm", ["run", "build"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NEXT_TEST_DIST_DIR: distDir,
          BASE_URL: baseUrl,
          MONGODB_URI: mongoUri,
          WORKSPACES_ENABLED: "true",
          AUTH_OIDC_ISSUER: fakeOidc.issuer,
          AUTH_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
          AUTH_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
          AUTH_SECRET,
          AUDIT_IP_PEPPER,
          DEMO_MODE: "false",
          AUTH_URL: "",
          NODE_EXTRA_CA_CERTS: certPath,
        },
        stdio: ["ignore", fd, fd],
        timeout: 900_000,
      });
      closeSync(fd);
      writeFileSync(tsconfigPath, tsconfigBeforeBuild);
      if (result.status !== 0) {
        throw new Error(`Next.js ${label} build failed (see ${logPath})`);
      }
      console.log(`[deploy-global-setup] built ${label} -> ${distDir}`);
    });
  }

  const servers = [];

  // No audit collector here. The standard deploy suite exercises the pre-#256 (legacy) audit
  // write path; the anchored #256 path is provisioned only by its dedicated harness
  // (playwright.audit.config.ts / audit-integrity.spec.ts, which starts its own collector).

  function startServer({ label, distDir, dataDir, port, baseUrl, logFile, authUrl }) {
    const logPath = join(EVIDENCE_DIR, logFile);
    const fd = openSync(logPath, "w");
    const env = {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      WORKSPACES_ENABLED: "true",
      MONGODB_URI: mongoUri,
      AUTH_OIDC_ISSUER: fakeOidc.issuer,
      AUTH_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
      AUTH_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
      AUTH_SECRET,
      AUDIT_IP_PEPPER,
      AUTH_URL: authUrl,
      DEMO_MODE: "false",
      BASE_URL: baseUrl,
      NEXT_TEST_DIST_DIR: distDir,
      LIVEMAID_DATA_DIR: dataDir,
      NODE_EXTRA_CA_CERTS: certPath,
      ALERT_SECURITY_SENTRY_DSN: alertDsn,
    };
    const serverEntry = prepareStandalone(label, distDir);
    const proc = spawn(process.execPath, [serverEntry], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", fd, fd],
    });
    // The child owns the descriptor; this process can close its copy.
    closeSync(fd);
    servers.push(proc);
    console.log(`[deploy-global-setup] ${label} starting on ${baseUrl || `port ${port}`}`);
    return proc;
  }

  let rootProxy;
  let subProxy;
  try {
    if (reuseRoot) {
      console.log(`[deploy-global-setup] reusing prebuilt root -> ${rootDist}`);
    } else {
      build("root", rootDist, rootUrl);
    }
    if (reuseSub) {
      console.log(`[deploy-global-setup] reusing prebuilt sub -> ${subDist}`);
    } else {
      build("sub", subDist, `https://localhost:${subProxyPort}/livemaid`);
    }

    startServer({
      label: "root",
      distDir: rootDist,
      dataDir: dataRoot,
      port: rootPort,
      baseUrl: rootUrl,
      authUrl: `${rootUrl}/api/auth`,
      logFile: "server-root.log",
    });
    await waitForListener(`${rootDirect}/health`, "root deployment");
    await waitForReady(`${rootDirect}/health`, "root deployment");

    startServer({
      label: "sub",
      distDir: subDist,
      dataDir: dataSub,
      port: subPort,
      baseUrl: `https://localhost:${subProxyPort}/livemaid`,
      authUrl: `${subUrl}/api/auth`,
      logFile: "server-sub.log",
    });
    await waitForListener(`${subDirect}/livemaid/health`, "sub-path deployment");
    await waitForReady(`${subDirect}/livemaid/health`, "sub-path deployment");

    rootProxy = await startHttpsProxy({
      key,
      cert,
      targetPort: rootPort,
      port: rootProxyPort,
    });
    subProxy = await startHttpsProxy({
      key,
      cert,
      targetPort: subPort,
      port: subProxyPort,
    });
    console.log(
      `[deploy-global-setup] proxies listening on ${rootProxyPort} (root) and ${subProxyPort} (sub)`,
    );
  } catch (error) {
    for (const proc of servers) await stopProcess(proc);
    writeFileSync(tsconfigPath, tsconfigSnapshot);
    throw error;
  }

  const version = spawnSync(process.execPath, ["scripts/resolve-version.mjs"], {
    cwd: process.cwd(),
    encoding: "utf8",
  }).stdout?.trim();

  // Workers are forked after global setup and inherit process.env.
  process.env.DEPLOY_ROOT_URL = rootUrl;
  process.env.DEPLOY_ROOT_DIRECT = rootDirect;
  process.env.DEPLOY_SUB_URL = subUrl;
  process.env.DEPLOY_SUB_DIRECT = subDirect;
  process.env.DEPLOY_ROOT_DATA_DIR = dataRoot;
  process.env.DEPLOY_SUB_DATA_DIR = dataSub;
  process.env.DEPLOY_ROOT_DIST = rootDist;
  process.env.DEPLOY_SUB_DIST = subDist;
  process.env.DEPLOY_EVIDENCE_DIR = EVIDENCE_DIR;
  process.env.DEPLOY_SERVER_LOG_ROOT = join(EVIDENCE_DIR, "server-root.log");
  process.env.DEPLOY_SERVER_LOG_SUB = join(EVIDENCE_DIR, "server-sub.log");
  process.env.DEPLOY_OIDC_ISSUER = fakeOidc.issuer;
  process.env.DEPLOY_OIDC_CLIENT_ID = OIDC_CLIENT_ID;
  process.env.DEPLOY_OIDC_CLIENT_SECRET = OIDC_CLIENT_SECRET;
  process.env.DEPLOY_IP_PEPPER = AUDIT_IP_PEPPER;
  process.env.DEPLOY_VERSION = version || "unknown";
  process.env.DEPLOY_SECURITY_ALERT_CAPTURE = alertCaptureFile;
  process.env.DEPLOY_SECURITY_ALERT_RECEIVER_URL = `https://127.0.0.1:${alertReceiverPort}`;
  process.env.DEPLOY_SECURITY_ALERT_PROJECT = "42";
  // Workers inherit the runner env; the AU-08 precondition and receiver assertions read it at
  // runtime, not at module load.
  process.env.ALERT_SECURITY_SENTRY_DSN = alertDsn;
  process.env.MONGODB_URI = mongoUri;
  process.env.AUTH_SECRET = AUTH_SECRET;
  process.env.AUDIT_IP_PEPPER = AUDIT_IP_PEPPER;
  process.env.LIVEMAID_DATA_DIR = dataRoot;
  process.env.PLAYWRIGHT_AUTH_BASE_URL = rootUrl;
  process.env.BASE_URL = rootUrl;

  console.log(`[deploy-global-setup] root: ${rootUrl} (direct ${rootDirect})`);
  console.log(`[deploy-global-setup] sub:  ${subUrl} (direct ${subDirect})`);
  console.log(`[deploy-global-setup] evidence: ${EVIDENCE_DIR}`);

  return async () => {
    for (const proc of servers) await stopProcess(proc);
    await rootProxy?.close().catch(() => {});
    await subProxy?.close().catch(() => {});
    await alertReceiver.close().catch(() => {});
    await fakeOidc.close().catch(() => {});
    await resetDatabase(mongoUri).catch(() => {});
    writeFileSync(tsconfigPath, tsconfigSnapshot);
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(dataSub, { recursive: true, force: true });
    rmSync(certDir, { recursive: true, force: true });
    if (!reuseRoot) rmSync(rootDist, { recursive: true, force: true });
    if (!reuseSub) rmSync(subDist, { recursive: true, force: true });
    console.log("[deploy-global-setup] teardown complete");
  };
}

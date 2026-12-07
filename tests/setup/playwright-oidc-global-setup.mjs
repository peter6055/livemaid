// Global setup for the real-OIDC protocol suite (#227).
//
// Owns a disposable Mongo database, a disposable OIDC identity provider and one
// `next dev` server. Same safety contract as the stock auth setup: refuse any
// database not ending `_e2e_auth`, snapshot/restore tsconfig.json, remove the
// throwaway data directory, and never touch the user's dev server on 3434.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { getRandomPort } from "./get-random-port.mjs";

const TEST_SECRET = "livemaid-e2e-oidc-secret-0123456789abcdefghijklm";
const TEST_PEPPER = "livemaid-e2e-oidc-pepper-0123456789abcdefghijklmn";
const OIDC_CLIENT_ID = "livemaid-test-client";
const OIDC_CLIENT_SECRET = "livemaid-test-secret";

const TEST_DB_SUFFIX = "_e2e_auth";
const TEST_COLLECTIONS = [
  "users",
  "workspaces",
  "memberships",
  "auditLogs",
  "rateLimitBuckets",
  "accounts",
  "authConfiguration",
  "mutationJournal",
  "securityLocks",
  "userPreferences",
  "sessions",
  "verificationTokens",
];

function openClient(uri) {
  return new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
}

async function resetDatabase(uri) {
  const client = openClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const name = db.databaseName;
    if (!name.endsWith(TEST_DB_SUFFIX)) {
      throw new Error(
        `Refusing to drop database "${name}": OIDC E2E requires a database name ending in "${TEST_DB_SUFFIX}" (set MONGODB_URI, e.g. mongodb://localhost:27017/livemaid_sec2${TEST_DB_SUFFIX}).`,
      );
    }
    for (const collection of TEST_COLLECTIONS) {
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

function killServer(proc, signal) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill(signal);
  } catch {
    /* already dead */
  }
}

export default async function globalSetup() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error(
      "MONGODB_URI is required for the OIDC E2E suite (database name must end in _e2e_auth).",
    );
  }

  try {
    await resetDatabase(mongoUri);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to drop database")) throw err;
    throw new Error(
      `MongoDB is required for OIDC E2E tests. Start MongoDB locally or set MONGODB_URI. Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  process.env.OIDC_CLIENT_ID = OIDC_CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = OIDC_CLIENT_SECRET;

  const port = await getRandomPort();
  const tmpRoot = join(process.cwd(), "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const distDir = mkdtempSync(join(tmpRoot, "livemaid-oidc-next-"));
  const dataDir = mkdtempSync(join(tmpRoot, "livemaid-oidc-data-"));
  const certDir = mkdtempSync(join(tmpRoot, "livemaid-oidc-cert-"));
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
  // Same HTTPS-only issuer rule as production; the app trusts this disposable CA.
  process.env.OIDC_IDP_TLS_KEY = keyPath;
  process.env.OIDC_IDP_TLS_CERT = certPath;
  process.env.NODE_EXTRA_CA_CERTS = certPath;
  const { fakeOidc } = await import("./fake-oidc-idp.mjs");

  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const tsconfigSnapshot = readFileSync(tsconfigPath, "utf8");
  const baseURL = `http://localhost:${port}`;

  process.env.PLAYWRIGHT_OIDC_BASE_URL = baseURL;
  // security-fixtures/signedApi reads the stock auth variable; keep both in sync.
  process.env.PLAYWRIGHT_AUTH_BASE_URL = baseURL;
  // Workers are forked after globalSetup; the app under test derives its deployment
  // identity from BASE_URL, and Foundation-2 refuses to mint sessions without it.
  process.env.BASE_URL = baseURL;
  process.env.FAKE_OIDC_URL = fakeOidc.issuer;
  process.env.MONGODB_URI = mongoUri;
  process.env.AUTH_SECRET = TEST_SECRET;
  process.env.LIVEMAID_DATA_DIR = dataDir;

  console.log(`[oidc-global-setup] baseURL: ${baseURL}`);
  console.log(`[oidc-global-setup] fake IdP: ${fakeOidc.issuer}`);
  console.log(`[oidc-global-setup] distDir: ${distDir}`);

  const spawnServer = () =>
    spawn("npx", ["next", "dev", "--hostname", "localhost", "-p", String(port)], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WORKSPACES_ENABLED: "true",
        MONGODB_URI: mongoUri,
        AUTH_OIDC_ISSUER: fakeOidc.issuer,
        AUTH_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
        AUTH_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
        AUTH_SECRET: TEST_SECRET,
        AUDIT_IP_PEPPER: TEST_PEPPER,
        BASE_URL: baseURL,
        AUTH_URL: "",
        DEMO_MODE: "false",
        NODE_ENV: "development",
        NEXT_TEST_DIST_DIR: distDir,
        LIVEMAID_DATA_DIR: dataDir,
        NODE_EXTRA_CA_CERTS: certPath,
      },
    });

  const waitForReady = (server) =>
    new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error(`Server did not start in time. Output:\n${output}`)),
        180000,
      );
      timer.unref?.();
      const settle = (fn, value) => {
        clearTimeout(timer);
        fn(value);
      };
      server.stdout.on("data", (data) => {
        output += data.toString();
        process.stdout.write(`[next] ${data.toString()}`);
        if (output.includes("Ready in") || output.includes("Local:")) settle(resolve);
      });
      server.stderr.on("data", (data) => {
        output += data.toString();
        process.stderr.write(`[next:err] ${data.toString()}`);
      });
      server.on("exit", () =>
        settle(reject, new Error(`Server exited before it was ready. Output:\n${output}`)),
      );
    });

  let proc = spawnServer();

  try {
    await waitForReady(proc);

    const warmRoutes = ["/login", "/api/auth/session", "/api/auth/providers", "/"];
    const warmUp = async () => {
      const results = await Promise.all(
        warmRoutes.map(async (path) => {
          try {
            const res = await fetch(`${baseURL}${path}`, {
              signal: AbortSignal.timeout(180000),
            });
            console.log(`[oidc-global-setup] warm-up ${path} -> ${res.status}`);
            return true;
          } catch (err) {
            console.warn(`[oidc-global-setup] warm-up ${path} failed: ${err.message}`);
            return false;
          }
        }),
      );
      return results.every(Boolean);
    };

    // Next 16 stops `next dev` once per distDir to show its agent upgrade
    // reminder. The retry receipt lives inside distDir, so restarting with the
    // same distDir continues normally.
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (await warmUp()) break;
      if (attempt === 2) throw new Error("OIDC test dev server is not responding");
      console.log(
        "[oidc-global-setup] Server stopped for the Next.js upgrade reminder; restarting.",
      );
      killServer(proc, "SIGKILL");
      proc = spawnServer();
      await waitForReady(proc);
    }
  } catch (err) {
    killServer(proc, "SIGKILL");
    await fakeOidc.close().catch(() => {});
    rmSync(certDir, { recursive: true, force: true });
    throw err;
  }

  return async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
        await new Promise((resolve) => {
          const forceKill = setTimeout(() => {
            killServer(proc, "SIGKILL");
            resolve(undefined);
          }, 5000);
          proc.on("exit", () => {
            clearTimeout(forceKill);
            resolve(undefined);
          });
          proc.on("error", () => {
            clearTimeout(forceKill);
            resolve(undefined);
          });
        });
      } catch {
        // Process already exited.
      }
    }

    await fakeOidc.close().catch(() => {});
    await resetDatabase(mongoUri);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(certDir, { recursive: true, force: true });
    writeFileSync(tsconfigPath, tsconfigSnapshot);
  };
}

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { getRandomPort } from "./get-random-port.mjs";

const TEST_SECRET = "livemaid-e2e-auth-secret-0123456789abcdefghijklm";
const TEST_PEPPER = "livemaid-e2e-audit-pepper-0123456789abcdefghijklmn";

const TEST_DB_SUFFIX = "_e2e_auth";
const TEST_COLLECTIONS = [
  "users",
  "workspaces",
  "memberships",
  "auditLogs",
  // Durable auth state must not leak between runs: a retained bootstrap lock or an applied
  // revocation journal would otherwise block the next run's logout.
  "securityLocks",
  "mutationJournal",
  "oidcLogoutEvents",
  "rateLimitBuckets",
  "authConfiguration",
  "accounts",
];

function openClient(uri) {
  return new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
}

/** Connects, refuses non-test databases, then drops the auth collections. */
async function resetDatabase(uri) {
  const client = openClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const name = db.databaseName;
    if (!name.endsWith(TEST_DB_SUFFIX)) {
      throw new Error(
        `Refusing to drop database "${name}": auth E2E requires a database name ending in "${TEST_DB_SUFFIX}" (set MONGODB_URI, e.g. mongodb://localhost:27017/livemaid${TEST_DB_SUFFIX}).`,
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
    // The spawn is detached, so kill the whole process group; killing npx alone leaves
    // the Next server holding the port.
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      /* already dead */
    }
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.setTimeout(300);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForPortFree(port) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await isPortFree(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export default async function globalSetup() {
  const mongoUri = process.env.MONGODB_URI || "mongodb://localhost:27017/livemaid_e2e_auth";

  try {
    await resetDatabase(mongoUri);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to drop database")) throw err;
    throw new Error(
      `MongoDB is required for auth E2E tests. Start MongoDB locally or set MONGODB_URI. Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const port = await getRandomPort();
  const tmpRoot = join(process.cwd(), "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const distDir = mkdtempSync(join(tmpRoot, "livemaid-auth-next-"));
  // Auth mode stores diagrams in MongoDB, but preferences/secrets still use the FS data dir.
  const dataDir = mkdtempSync(join(tmpRoot, "livemaid-auth-data-"));
  // next dev appends this run's temporary distDir to tsconfig `include`; restore it afterwards.
  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const tsconfigSnapshot = readFileSync(tsconfigPath, "utf8");
  const baseURL = `http://127.0.0.1:${port}`;

  // Workers are forked after globalSetup, so these reach the app under test — and the
  // security fixtures, which assert real on-disk record state, need the same data root.
  process.env.PLAYWRIGHT_AUTH_BASE_URL = baseURL;
  process.env.BASE_URL = baseURL;
  process.env.MONGODB_URI = mongoUri;
  process.env.AUTH_SECRET = TEST_SECRET;
  process.env.LIVEMAID_DATA_DIR = dataDir;

  console.log(`[auth-global-setup] baseURL: ${baseURL}`);
  console.log(`[auth-global-setup] distDir: ${distDir}`);

  const spawnServer = () =>
    spawn("npx", ["next", "dev", "--hostname", "127.0.0.1", "-p", String(port)], {
      cwd: process.cwd(),
      // Own process group so a restart kills the Next server, not only the npx wrapper.
      detached: true,
      env: {
        ...process.env,
        // Explicit overrides so a local `.env` cannot redirect the auth suite.
        WORKSPACES_ENABLED: "true",
        MONGODB_URI: mongoUri,
        AUTH_OIDC_ISSUER: "https://idp.example.test",
        AUTH_OIDC_CLIENT_ID: "test-client",
        AUTH_OIDC_CLIENT_SECRET: "test-secret",
        AUTH_SECRET: TEST_SECRET,
        AUDIT_IP_PEPPER: TEST_PEPPER,
        BASE_URL: baseURL,
        AUTH_URL: "",
        DEMO_MODE: "false",
        NODE_ENV: "development",
        NEXT_TEST_DIST_DIR: distDir,
        LIVEMAID_DATA_DIR: dataDir,
      },
    });

  const waitForReady = (server) =>
    new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error(`Server did not start in time. Output:\n${output}`)),
        120000,
      );
      timer.unref?.();
      const settle = (fn, value) => {
        clearTimeout(timer);
        fn(value);
      };
      server.stdout.on("data", (data) => {
        output += data.toString();
        if (output.includes("Ready in") || output.includes("Local:")) settle(resolve);
      });
      server.stderr.on("data", (data) => {
        output += data.toString();
      });
      server.on("exit", () =>
        settle(reject, new Error(`Server exited before it was ready. Output:\n${output}`)),
      );
    });

  let proc = spawnServer();

  try {
    await waitForReady(proc);

    const warmRoutes = ["/login", "/api/auth/session", "/", "/workspace/000000000000000000000000"];
    const warmUp = async () => {
      const results = await Promise.all(
        warmRoutes.map(async (path) => {
          try {
            const res = await fetch(`${baseURL}${path}`, {
              signal: AbortSignal.timeout(120000),
            });
            console.log(`[auth-global-setup] warm-up ${path} -> ${res.status}`);
            return true;
          } catch (err) {
            console.warn(`[auth-global-setup] warm-up ${path} failed: ${err.message}`);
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
      if (attempt === 2) throw new Error("Auth test dev server is not responding");
      console.log(
        "[auth-global-setup] Server stopped for the Next.js upgrade reminder; restarting.",
      );
      killServer(proc, "SIGKILL");
      // Next may keep the listener for a moment after SIGKILL; binding again too early
      // loses the whole run to EADDRINUSE.
      await waitForPortFree(port);
      proc = spawnServer();
      await waitForReady(proc);
    }
  } catch (err) {
    killServer(proc, "SIGKILL");
    throw err;
  }

  return async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        killServer(proc, "SIGTERM");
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

    await resetDatabase(mongoUri);
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(tsconfigPath, tsconfigSnapshot);
  };
}

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRandomPort } from "./get-random-port.mjs";

export default async function globalSetup() {
  const port = await getRandomPort();
  const tmpRoot = join(process.cwd(), "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const distDir = mkdtempSync(join(tmpRoot, "livemaid-test-next-"));
  // File-system storage backend: keep every seeded diagram/ folder out of the repo's real `data/`.
  const dataDir = mkdtempSync(join(tmpRoot, "livemaid-test-data-"));
  // next dev appends this run's temporary distDir to tsconfig `include`; restore it afterwards.
  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const tsconfigSnapshot = readFileSync(tsconfigPath, "utf8");
  const baseURL = `http://localhost:${port}`;
  process.env.PLAYWRIGHT_BASE_URL = baseURL;
  // Custom mutations require the exact canonical origin in every mode, standalone included.
  process.env.BASE_URL = baseURL;
  process.env.NEXT_TEST_DIST_DIR = distDir;
  process.env.LIVEMAID_DATA_DIR = dataDir;
  console.log(`[globalSetup] Starting test dev server on ${baseURL}`);
  console.log(`[globalSetup] Using distDir: ${distDir}`);

  const spawnServer = () =>
    spawn("npx", ["next", "dev", "--hostname", "0.0.0.0", "-p", String(port)], {
      cwd: process.cwd(),
      // Own process group so SIGKILL reaches the whole `npx` → `next dev` tree on restart.
      detached: true,
      env: {
        ...process.env,
        BASE_URL: baseURL,
        AUTH_URL: "",
        WORKSPACES_ENABLED: "false",
        AUTH_OIDC_ISSUER: "",
        AUTH_OIDC_CLIENT_ID: "",
        AUTH_OIDC_CLIENT_SECRET: "",
        // Force an isolated test database: a shell configured for the real one must never
        // receive preference writes from tests. Callers may override with an owned *_e2e_auth DB.
        MONGODB_URI: process.env.MONGODB_URI ?? "mongodb://localhost:27017/livemaid_test",
        NEXT_TEST_DIST_DIR: distDir,
        LIVEMAID_DATA_DIR: dataDir,
      },
    });

  const waitForReady = (server) =>
    new Promise((resolve, reject) => {
      let output = "";
      server.stdout.on("data", (data) => {
        output += data.toString();
        if (output.includes("Ready in") || output.includes("Local:")) {
          resolve();
        }
      });
      server.stderr.on("data", (data) => {
        output += data.toString();
      });
      server.on("exit", () => {
        reject(new Error(`Server exited before it was ready. Output:\n${output}`));
      });
      setTimeout(
        () => reject(new Error(`Server did not start in time. Output:\n${output}`)),
        120000,
      );
    });

  let proc = spawnServer();
  await waitForReady(proc);

  // Warm up the key routes so the first test doesn't pay the Next.js dev
  // on-demand compile cost (which can exceed the per-test timeout). The editor
  // and dashboard pull in Monaco/Mermaid and can take 30-60s to compile cold.
  const warmRoutes = ["/", "/api/diagrams", "/editor/warmup"];
  const warmUp = async () => {
    const results = await Promise.all(
      warmRoutes.map(async (path) => {
        try {
          const res = await fetch(`${baseURL}${path}`, {
            signal: AbortSignal.timeout(180000),
          });
          console.log(`[globalSetup] warm-up ${path} -> ${res.status}`);
          return true;
        } catch (err) {
          console.warn(`[globalSetup] warm-up ${path} failed: ${err.message}`);
          return false;
        }
      }),
    );
    return results.every(Boolean);
  };

  // Next 16 stops `next dev` once per distDir to show its agent upgrade reminder.
  // The retry receipt it writes lives inside distDir, so restarting with the same
  // distDir continues normally. Only restart when the process actually exited — a
  // slow cold compile under load is not a reason to kill a healthy server.
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (await warmUp()) break;
    if (proc.exitCode === null) throw new Error("Test dev server is not responding");
    if (attempt === 2) throw new Error("Test dev server exited on restart");
    console.log("[globalSetup] Server exited for the Next.js upgrade reminder; restarting.");
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* already dead */
    }
    proc = spawnServer();
    await waitForReady(proc);
  }

  return async () => {
    // Graceful shutdown: try SIGTERM first, then SIGKILL after a short delay. Signal the whole
    // process group (`detached` above) so the inner `next dev` process cannot keep the port.
    try {
      process.kill(-proc.pid, "SIGTERM");
      await new Promise((resolve) => {
        const forceKill = setTimeout(() => {
          try {
            process.kill(-proc.pid, "SIGKILL");
          } catch {
            /* already dead */
          }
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
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(tsconfigPath, tsconfigSnapshot);
  };
}

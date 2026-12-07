// Two real Next dev processes sharing one isolated data root + Mongo database, fronted by a
// test-only gateway on a single canonical origin. Each request is routed deterministically to a
// named worker so a race can be split across independent adapter/lock instances.
//
// Next 16 stops `next dev` once per distDir for its agent-upgrade reminder; the retry receipt lives
// in distDir, so a second start with the same distDir continues normally.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRandomPort } from "./get-random-port.mjs";

export const RACE_WORKER_HEADER = "x-livemaid-race-worker";

const START_TIMEOUT_MS = 240_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

async function fetchOrNull(url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) });
  } catch {
    return null;
  }
}

function createWorker(name, port, distDir, env) {
  const state = { name, port, distDir, env, child: null, stopped: false };
  const spawnServer = () => {
    state.child = spawn("npx", ["next", "dev", "--hostname", "127.0.0.1", "-p", String(port)], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...env,
        NEXT_TEST_DIST_DIR: distDir,
      },
    });
    state.child.stdout.on("data", () => {});
    state.child.stderr.on("data", () => {});
  };

  state.restartIfDead = () => {
    if (state.stopped) return;
    if (state.child && state.child.exitCode === null && state.child.signalCode === null) return;
    killTree(state.child);
    spawnServer();
  };
  state.start = async () => {
    spawnServer();
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      state.restartIfDead();
      const res = await fetchOrNull(`http://127.0.0.1:${port}/api/auth/session`, {
        headers: { accept: "application/json" },
      });
      if (res) return;
      await sleep(500);
    }
    throw new Error(`race worker ${name} did not start on port ${port}`);
  };
  state.request = async (path, init) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      state.restartIfDead();
      const res = await fetchOrNull(`http://127.0.0.1:${port}${path}`, init);
      if (res) return res;
      await sleep(500);
    }
    throw new Error(`race worker ${name} is unreachable`);
  };
  state.stop = () => {
    state.stopped = true;
    killTree(state.child);
  };
  return state;
}

const WARM_REQUESTS = [
  ["GET", "/api/diagrams"],
  ["POST", "/api/diagrams"],
  ["GET", "/api/diagrams/000000000000000000000000"],
  ["PUT", "/api/diagrams/000000000000000000000000"],
  ["DELETE", "/api/diagrams/000000000000000000000000"],
  ["GET", "/api/diagrams/000000000000000000000000/comments"],
  ["POST", "/api/diagrams/000000000000000000000000/comments"],
  ["PATCH", "/api/diagrams/000000000000000000000000/comments"],
  ["GET", "/api/folders"],
  ["POST", "/api/folders"],
];

async function warm(worker) {
  for (const [method, path] of WARM_REQUESTS) {
    await worker.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" || method === "DELETE" ? undefined : "{}",
    });
  }
}

export async function startStorageRaceCluster({ dataDir, mongoUri }) {
  const gatewayPort = await getRandomPort();
  const baseURL = `http://127.0.0.1:${gatewayPort}`;
  const tmpRoot = join(process.cwd(), "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const tsconfigSnapshot = readFileSync(tsconfigPath, "utf8");

  const env = {
    BASE_URL: baseURL,
    AUTH_URL: "",
    WORKSPACES_ENABLED: "true",
    DEMO_MODE: "false",
    NODE_ENV: "development",
    MONGODB_URI: mongoUri,
    LIVEMAID_DATA_DIR: dataDir,
  };

  const workers = [];
  try {
    // Start sequentially so concurrent Next startups cannot race on tsconfig's `include` array.
    for (const name of ["a", "b"]) {
      const port = await getRandomPort();
      const distDir = mkdtempSync(join(tmpRoot, `livemaid-race-${name}-next-`));
      const worker = createWorker(name, port, distDir, env);
      await worker.start();
      workers.push(worker);
    }
    for (const worker of workers) await warm(worker);
  } catch (error) {
    for (const worker of workers) worker.stop();
    writeFileSync(tsconfigPath, tsconfigSnapshot);
    throw error;
  }

  const gateway = createServer(async (req, res) => {
    const requested = req.headers[RACE_WORKER_HEADER];
    const worker = workers.find((candidate) => candidate.name === requested) ?? workers[0];
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || key === RACE_WORKER_HEADER) continue;
      if (key === "host" || key === "connection" || key === "content-length") continue;
      headers.set(key, Array.isArray(value) ? value.join(", ") : value);
    }
    try {
      const upstream = await fetch(`http://127.0.0.1:${worker.port}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
        redirect: "manual",
      });
      const responseHeaders = {};
      upstream.headers.forEach((value, key) => {
        if (key === "content-encoding" || key === "content-length" || key === "transfer-encoding")
          return;
        responseHeaders[key] = value;
      });
      res.writeHead(upstream.status, responseHeaders);
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `race gateway: ${error.message}` }));
    }
  });
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(gatewayPort, "127.0.0.1", resolve);
  });

  return {
    url: baseURL,
    workerHeaders: (name) => ({ [RACE_WORKER_HEADER]: name }),
    stop: async () => {
      for (const worker of workers) worker.stop();
      await new Promise((resolve) => {
        gateway.closeAllConnections?.();
        gateway.close(() => resolve(undefined));
      });
      writeFileSync(tsconfigPath, tsconfigSnapshot);
    },
  };
}

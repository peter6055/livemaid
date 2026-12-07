// Real signed-ingress acceptance harness (#254). Starts the actual NGINX njs signer image and
// the actual replay-gate image (Docker), with the production Next standalone server as upstream.
// It fails loudly when Docker, TLS material or Mongo are unavailable; it never skips.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { MongoClient } from "mongodb";
import { getRandomPort } from "./get-random-port.mjs";
import { deploymentAudience } from "../../src/lib/security/ingressProtocol.mjs";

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
const AUTH_SECRET = "livemaid-ingress-e2e-secret-0123456789abcdefghijklmn";
const AUDIT_IP_PEPPER = "livemaid-ingress-e2e-pepper-0123456789abcdefghijkl";
const OIDC_CLIENT_ID = "livemaid-ingress-test-client";
const OIDC_CLIENT_SECRET = "livemaid-ingress-test-secret";
const EVIDENCE_DIR = "/tmp/opencode/livemaid-fix/evidence/254-ingress-e2e";
const RUN = `${process.pid}-${Date.now()}`;
const NGINX_IMAGE = "livemaid-ingress-nginx:e2e";
const GATE_IMAGE = "livemaid-ingress-gate:e2e";

function fail(message) {
  throw new Error(`[ingress-global-setup] ${message}`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    ...options,
  });
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result;
}

async function verifyDatabase(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    if (!client.db().databaseName.endsWith(DB_SUFFIX)) {
      fail(`MONGODB_URI database must end with ${DB_SUFFIX}`);
    }
  } finally {
    await client.close().catch(() => {});
  }
}

async function resetDatabase(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(DB_SUFFIX)) fail(`refusing to reset ${db.databaseName}`);
    for (const collection of COLLECTIONS) {
      await db
        .collection(collection)
        .drop()
        .catch(() => {});
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function prepareStandalone(label, distDir) {
  const relativeDist = relative(process.cwd(), distDir);
  const standaloneRoot = join(distDir, "standalone");
  const serverEntry = join(standaloneRoot, "server.js");
  if (!fs.existsSync(serverEntry)) fail(`${label} standalone entry missing: ${serverEntry}`);
  const staticSource = join(distDir, "static");
  if (fs.existsSync(staticSource)) {
    fs.cpSync(staticSource, join(standaloneRoot, relativeDist, "static"), { recursive: true });
  }
  const publicSource = join(process.cwd(), "public");
  if (fs.existsSync(publicSource)) {
    fs.cpSync(publicSource, join(standaloneRoot, "public"), { recursive: true });
  }
  return serverEntry;
}

function build(label, distDir, baseUrl, mongoUri) {
  const logPath = join(EVIDENCE_DIR, `build-${label}.log`);
  const fd = openSync(logPath, "w");
  const tsconfigPath = join(process.cwd(), "tsconfig.json");
  const before = readFileSync(tsconfigPath, "utf8");
  try {
    const parsed = JSON.parse(before);
    parsed.exclude = Array.from(
      new Set([...(Array.isArray(parsed.exclude) ? parsed.exclude : []), "tests"]),
    );
    writeFileSync(tsconfigPath, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch {
    /* leave non-JSON tsconfig untouched */
  }
  const result = spawnSync("npm", ["run", "build"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXT_TEST_DIST_DIR: distDir,
      BASE_URL: baseUrl,
      MONGODB_URI: mongoUri,
      WORKSPACES_ENABLED: "true",
      AUTH_OIDC_ISSUER: "https://idp.invalid",
      AUTH_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
      AUTH_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
      AUTH_SECRET,
      AUDIT_IP_PEPPER,
      DEMO_MODE: "false",
      AUTH_URL: "",
    },
    stdio: ["ignore", fd, fd],
    timeout: 900_000,
  });
  closeSync(fd);
  writeFileSync(tsconfigPath, before);
  if (result.status !== 0) fail(`${label} Next build failed (see ${logPath})`);
}

function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once("exit", resolve);
    try {
      proc.kill("SIGTERM");
    } catch {
      /* already dead */
    }
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      resolve();
    }, 5000).unref();
  });
}

async function waitForHttp(url, label, options = {}) {
  const deadline = Date.now() + 180_000;
  let last = "no attempt";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(3000),
        ...options,
      });
      if (response.status > 0) return response.status;
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  fail(`${label} did not become ready at ${url}: ${last}`);
}

function startRelay(targetPort, countFile) {
  // HTTP relay: counts upstream requests exactly (not keep-alive connections), so a rejected
  // assertion proves zero application calls.
  const server = http.createServer((request, response) => {
    fs.appendFileSync(countFile, "1\n");
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.on("aborted", () => upstream.destroy());
    request.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function startApp({ label, distDir, dataDir, port, baseUrl, prefix, keyPath, audience, mongoUri }) {
  const logPath = join(EVIDENCE_DIR, `app-${label}.log`);
  const fd = openSync(logPath, "w");
  const serverEntry = prepareStandalone(label, distDir);
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      WORKSPACES_ENABLED: "true",
      MONGODB_URI: mongoUri,
      AUTH_OIDC_ISSUER: "https://idp.invalid",
      AUTH_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
      AUTH_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
      AUTH_SECRET,
      AUDIT_IP_PEPPER,
      AUTH_URL: `${baseUrl}/api/auth`,
      DEMO_MODE: "false",
      BASE_URL: baseUrl,
      NEXT_TEST_DIST_DIR: distDir,
      LIVEMAID_DATA_DIR: dataDir,
      LIVEMAID_INGRESS_MODE: "signed",
      LIVEMAID_INGRESS_KEY_FILE: keyPath,
      LIVEMAID_INGRESS_AUDIENCE: audience,
      LIVEMAID_INGRESS_PREFIX: prefix,
    },
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  return proc;
}

function gatewayContainer({ name, socketDir, replayDir, keyPath, audience, prefix, upstream }) {
  run("docker", [
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "-v",
    `${keyPath}:/run/secrets/ingress_key:ro`,
    "-v",
    `${replayDir}:/var/lib/livemaid-ingress/replay`,
    "-v",
    `${socketDir}:/run/livemaid-ingress`,
    "-e",
    "LIVEMAID_INGRESS_SOCKET=/run/livemaid-ingress/gate.sock",
    "-e",
    "LIVEMAID_INGRESS_SOCKET_GID=101",
    "-e",
    `LIVEMAID_INGRESS_UPSTREAM=${upstream}`,
    "-e",
    "LIVEMAID_INGRESS_KEY_FILE=/run/secrets/ingress_key",
    "-e",
    `LIVEMAID_INGRESS_AUDIENCE=${audience}`,
    "-e",
    `LIVEMAID_INGRESS_PREFIX=${prefix}`,
    "-e",
    "LIVEMAID_INGRESS_REPLAY_DIR=/var/lib/livemaid-ingress/replay",
    GATE_IMAGE,
  ]);
  const socketPath = join(socketDir, "gate.sock");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) return socketPath;
    spawnSync("sleep", ["0.1"]);
  }
  const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  fail(`gate ${name} did not create its socket: ${logs.stderr || logs.stdout}`);
}

function nginxContainer({ name, nginxPort, tlsDir, keyPath, socketDir, audience, prefix }) {
  run("docker", [
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "-v",
    `${tlsDir}:/etc/livemaid/tls:ro`,
    "-v",
    `${keyPath}:/run/secrets/ingress_key:ro`,
    "-v",
    `${socketDir}:/run/livemaid-ingress`,
    "-e",
    "LIVEMAID_SERVER_NAME=localhost",
    "-e",
    `LIVEMAID_HOST_HEADER=localhost:${nginxPort}`,
    "-e",
    "LIVEMAID_UPSTREAM=unix:/run/livemaid-ingress/gate.sock",
    "-e",
    `LIVEMAID_INGRESS_AUDIENCE=${audience}`,
    "-e",
    `LIVEMAID_INGRESS_PREFIX=${prefix}`,
    "-e",
    `LIVEMAID_LISTEN=127.0.0.1:${nginxPort}`,
    NGINX_IMAGE,
  ]);
}

function httpsStatus(url) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        rejectUnauthorized: false,
        servername: "localhost",
        headers: { host: parsed.host },
        agent: false,
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.on("error", reject);
    request.setTimeout(3000, () => request.destroy(new Error("timeout")));
    request.end();
  });
}

async function waitForHttps(url, label) {
  const deadline = Date.now() + 90_000;
  let last = "no attempt";
  while (Date.now() < deadline) {
    try {
      const status = await httpsStatus(url);
      if (status > 0) return status;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  fail(`${label} did not become ready at ${url}: ${last}`);
}

export default async function globalSetup() {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) fail("MONGODB_URI is required (database name must end in _e2e_auth)");
  await verifyDatabase(mongoUri);
  await resetDatabase(mongoUri);

  const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    encoding: "utf8",
  });
  if (docker.status !== 0) fail("Docker daemon is unavailable; the real ingress suite cannot run");

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const rootDist = mkdtempSync(join(process.cwd(), "tmp", "ingress-root-next-"));
  const subDist = mkdtempSync(join(process.cwd(), "tmp", "ingress-sub-next-"));
  const rootData = mkdtempSync(join(tmpdir(), "ingress-root-data-"));
  const subData = mkdtempSync(join(tmpdir(), "ingress-sub-data-"));
  const material = mkdtempSync(join(tmpdir(), "ingress-material-"));

  const rootAppPort = await getRandomPort();
  const subAppPort = await getRandomPort();
  const rootNginxPort = await getRandomPort();
  const subNginxPort = await getRandomPort();
  const rootUrl = `https://localhost:${rootNginxPort}`;
  const subUrl = `https://localhost:${subNginxPort}/livemaid`;
  const rootAudience = deploymentAudience(rootUrl);
  const subAudience = deploymentAudience(subUrl);

  build("root", rootDist, rootUrl, mongoUri);
  build("sub", subDist, subUrl, mongoUri);

  run("docker", ["build", "-q", "-f", "deploy/Dockerfile.nginx", "-t", NGINX_IMAGE, "."]);
  run("docker", ["build", "-q", "-f", "deploy/Dockerfile.ingress-gate", "-t", GATE_IMAGE, "."]);

  const keyPath = join(material, "ingress.key");
  fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o444 });
  const tlsDir = join(material, "tls");
  mkdirSync(tlsDir);
  const openssl = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(tlsDir, "privkey.pem"),
      "-out",
      join(tlsDir, "fullchain.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { cwd: tlsDir, encoding: "utf8" },
  );
  if (openssl.status !== 0) fail(`openssl failed: ${openssl.stderr || openssl.stdout}`);

  const rootCount = join(material, "root-upstream.log");
  const subCount = join(material, "sub-upstream.log");
  fs.writeFileSync(rootCount, "");
  fs.writeFileSync(subCount, "");

  const apps = [];
  const containers = [];
  let rootRelay;
  let subRelay;

  try {
    apps.push(
      startApp({
        label: "root",
        distDir: rootDist,
        dataDir: rootData,
        port: rootAppPort,
        baseUrl: rootUrl,
        prefix: "",
        keyPath,
        audience: rootAudience,
        mongoUri,
      }),
    );
    apps.push(
      startApp({
        label: "sub",
        distDir: subDist,
        dataDir: subData,
        port: subAppPort,
        baseUrl: subUrl,
        prefix: "/livemaid",
        keyPath,
        audience: subAudience,
        mongoUri,
      }),
    );
    await waitForHttp(`http://127.0.0.1:${rootAppPort}/health`, "root app");
    await waitForHttp(`http://127.0.0.1:${subAppPort}/livemaid/health`, "sub app");

    rootRelay = await startRelay(rootAppPort, rootCount);
    subRelay = await startRelay(subAppPort, subCount);

    const rootSocket = mkdtempSync(join(material, "root-socket-"));
    const rootSocketB = mkdtempSync(join(material, "root-socket-b-"));
    const subSocket = mkdtempSync(join(material, "sub-socket-"));
    const rootReplay = mkdtempSync(join(material, "root-replay-"));
    const subReplay = mkdtempSync(join(material, "sub-replay-"));

    const rootGate = `livemaid-gate-root-${RUN}`;
    const rootGateB = `livemaid-gate-root-b-${RUN}`;
    const subGate = `livemaid-gate-sub-${RUN}`;
    const rootNginx = `livemaid-nginx-root-${RUN}`;
    const subNginx = `livemaid-nginx-sub-${RUN}`;
    containers.push(rootGate, rootGateB, subGate, rootNginx, subNginx);

    gatewayContainer({
      name: rootGate,
      socketDir: rootSocket,
      replayDir: rootReplay,
      keyPath,
      audience: rootAudience,
      prefix: "",
      upstream: `http://127.0.0.1:${rootRelay.port}`,
    });
    gatewayContainer({
      name: rootGateB,
      socketDir: rootSocketB,
      replayDir: rootReplay,
      keyPath,
      audience: rootAudience,
      prefix: "",
      upstream: `http://127.0.0.1:${rootRelay.port}`,
    });
    gatewayContainer({
      name: subGate,
      socketDir: subSocket,
      replayDir: subReplay,
      keyPath,
      audience: subAudience,
      prefix: "/livemaid",
      upstream: `http://127.0.0.1:${subRelay.port}`,
    });

    nginxContainer({
      name: rootNginx,
      nginxPort: rootNginxPort,
      tlsDir,
      keyPath,
      socketDir: rootSocket,
      audience: rootAudience,
      prefix: "",
    });
    nginxContainer({
      name: subNginx,
      nginxPort: subNginxPort,
      tlsDir,
      keyPath,
      socketDir: subSocket,
      audience: subAudience,
      prefix: "/livemaid",
    });

    await waitForHttps(`${rootUrl}/health`, "root nginx+gate");
    await waitForHttps(`${subUrl}/health`, "sub nginx+gate");

    process.env.INGRESS_ROOT_URL = rootUrl;
    process.env.INGRESS_SUB_URL = subUrl;
    process.env.INGRESS_ROOT_AUDIENCE = rootAudience;
    process.env.INGRESS_SUB_AUDIENCE = subAudience;
    process.env.INGRESS_ROOT_PREFIX = "";
    process.env.INGRESS_SUB_PREFIX = "/livemaid";
    process.env.INGRESS_KEY_FILE = keyPath;
    process.env.INGRESS_ROOT_SOCKET = join(rootSocket, "gate.sock");
    process.env.INGRESS_ROOT_SOCKET_B = join(rootSocketB, "gate.sock");
    process.env.INGRESS_SUB_SOCKET = join(subSocket, "gate.sock");
    process.env.INGRESS_ROOT_COUNT_FILE = rootCount;
    process.env.INGRESS_SUB_COUNT_FILE = subCount;
    process.env.INGRESS_IP_PEPPER = AUDIT_IP_PEPPER;
    process.env.INGRESS_EVIDENCE_DIR = EVIDENCE_DIR;
    process.env.MONGODB_URI = mongoUri;
    process.env.AUTH_SECRET = AUTH_SECRET;
    process.env.AUDIT_IP_PEPPER = AUDIT_IP_PEPPER;

    console.log(`[ingress-global-setup] root ${rootUrl}, sub ${subUrl}`);
  } catch (error) {
    await Promise.all(apps.map(stopProcess));
    await rootRelay?.close().catch(() => {});
    await subRelay?.close().catch(() => {});
    spawnSync("docker", ["rm", "-f", ...containers], { encoding: "utf8" });
    throw error;
  }

  return async () => {
    await Promise.all(apps.map(stopProcess));
    await rootRelay?.close().catch(() => {});
    await subRelay?.close().catch(() => {});
    spawnSync("docker", ["rm", "-f", ...containers], { encoding: "utf8" });
    await resetDatabase(mongoUri).catch(() => {});
    fs.rmSync(rootDist, { recursive: true, force: true });
    fs.rmSync(subDist, { recursive: true, force: true });
    fs.rmSync(rootData, { recursive: true, force: true });
    fs.rmSync(subData, { recursive: true, force: true });
    fs.rmSync(material, { recursive: true, force: true });
    console.log("[ingress-global-setup] teardown complete");
  };
}

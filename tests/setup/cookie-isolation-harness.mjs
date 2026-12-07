// Disposable HTTPS cookie-isolation fixture (#247).
//
// Real, owned resources only: a private CA, two sibling TLS hostnames on the same host,
// two independently keyed/deployed LiveMaid workloads behind the production ingress template,
// and per-domain data/backup volumes and Mongo URIs. The application services publish no port.
//
// This harness NEVER reports success when a capability is missing: absent docker/compose,
// a missing Mongo/OIDC fixture, or a non-`_e2e_auth` database fails loudly. It owns teardown.
//
// Usage (from the repository root):
//   LIVEMAID_E2E_MONGO_A=mongodb://127.0.0.1:27017/a_e2e_auth \
//   LIVEMAID_E2E_MONGO_B=mongodb://127.0.0.1:27017/b_e2e_auth \
//   LIVEMAID_E2E_OIDC_ISSUER=http://host.docker.internal:PORT \
//   LIVEMAID_E2E_OIDC_CLIENT_ID=... LIVEMAID_E2E_OIDC_CLIENT_SECRET=... \
//   node tests/setup/cookie-isolation-harness.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const COMPOSE = join(HERE, "cookie-isolation.compose.yml");
const EVIDENCE = process.env.LIVEMAID_E2E_EVIDENCE ?? "/tmp/opencode/livemaid-fix/evidence/247";
const HOST_A = "a.livemaid.test";
const HOST_B = "b.livemaid.test";
const ADDRESS_A = process.env.LIVEMAID_E2E_A_ADDRESS ?? "127.0.0.2";
const ADDRESS_B = process.env.LIVEMAID_E2E_B_ADDRESS ?? "127.0.0.3";
const PROJECT = process.env.LIVEMAID_E2E_PROJECT ?? `livemaid-cookie-isolation-${process.pid}`;

function fail(message) {
  throw new Error(`[cookie-isolation] ${message}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeout ?? 1_800_000,
    env: { ...process.env, ...options.env },
  });
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  if (options.check !== false && result.status !== 0) {
    fail(
      `${command} ${args.join(" ")} exited ${result.status}\n${(result.stderr || result.stdout || "").slice(-4000)}`,
    );
  }
  return result;
}

function compose(args, options = {}) {
  return run("docker", ["compose", "-p", PROJECT, "-f", COMPOSE, ...args], options);
}

function requireCapabilities() {
  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
  });
  assert(docker.status === 0, `docker is required: ${docker.stderr || docker.stdout}`);
  const composeVersion = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  assert(composeVersion.status === 0, "docker compose v2 is required");
  const openssl = spawnSync("openssl", ["version"], { encoding: "utf8" });
  assert(openssl.status === 0, "openssl is required to mint the disposable CA");
}

function validateMongo(label, uri) {
  assert(Boolean(uri), `${label} is required (an owned disposable Mongo URI ending _e2e_auth)`);
  const database = uri.split("?")[0].split("/").pop() ?? "";
  assert(
    database.endsWith("_e2e_auth") && database.length > "_e2e_auth".length,
    `${label} database must end with _e2e_auth (got "${database}")`,
  );
  assert(!uri.includes("\n"), `${label} must not contain newlines`);
}

function mintCertificates() {
  const dir = fs.mkdtempSync(join(tmpdir(), "livemaid-e2e-tls-"));
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.crt");
  const serverKey = join(dir, "privkey.pem");
  const serverCsr = join(dir, "server.csr");
  const serverCert = join(dir, "server.crt");
  const ext = join(dir, "san.cnf");
  const fullchain = join(dir, "fullchain.pem");
  fs.writeFileSync(
    ext,
    `subjectAltName=DNS:${HOST_A},DNS:${HOST_B}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`,
  );
  run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    caKey,
    "-out",
    caCert,
    "-days",
    "2",
    "-subj",
    "/CN=Livemaid disposable cookie-isolation CA",
  ]);
  run("openssl", [
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    serverKey,
    "-out",
    serverCsr,
    "-subj",
    `/CN=${HOST_A}`,
  ]);
  run("openssl", [
    "x509",
    "-req",
    "-in",
    serverCsr,
    "-CA",
    caCert,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-out",
    serverCert,
    "-days",
    "2",
    "-extfile",
    ext,
  ]);
  fs.writeFileSync(
    fullchain,
    `${fs.readFileSync(serverCert, "utf8")}${fs.readFileSync(caCert, "utf8")}`,
  );
  // nginx template expects /etc/livemaid/tls/{fullchain,privkey}.pem.
  const tlsDir = join(dir, "tls");
  fs.mkdirSync(tlsDir);
  fs.copyFileSync(fullchain, join(tlsDir, "fullchain.pem"));
  fs.copyFileSync(serverKey, join(tlsDir, "privkey.pem"));
  const spki = run("sh", [
    "-c",
    `openssl x509 -in ${serverCert} -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A`,
  ]).stdout.trim();
  return { dir, tlsDir, ca: fs.readFileSync(caCert), spki };
}

function httpsProbe({ address, servername, host, path = "/health", ca }) {
  return new Promise((resolve) => {
    const request = https.request(
      {
        host: address,
        port: 443,
        servername,
        ca,
        path,
        method: "GET",
        headers: { host },
        rejectUnauthorized: true,
        timeout: 10_000,
      },
      (response) => {
        response.resume();
        resolve({ ok: true, status: response.statusCode ?? 0 });
      },
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ ok: false, error: error.message }));
    request.end();
  });
}

function httpProbe(address, port) {
  return new Promise((resolve) => {
    import("node:http").then(({ request }) => {
      const req = request({ host: address, port, path: "/health", timeout: 3000 }, (res) => {
        res.resume();
        resolve({ ok: true, status: res.statusCode ?? 0 });
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (error) => resolve({ ok: false, error: error.message }));
      req.end();
    });
  });
}

async function main() {
  requireCapabilities();
  validateMongo("LIVEMAID_E2E_MONGO_A", process.env.LIVEMAID_E2E_MONGO_A);
  validateMongo("LIVEMAID_E2E_MONGO_B", process.env.LIVEMAID_E2E_MONGO_B);
  for (const key of [
    "LIVEMAID_E2E_OIDC_ISSUER",
    "LIVEMAID_E2E_OIDC_CLIENT_ID",
    "LIVEMAID_E2E_OIDC_CLIENT_SECRET",
  ]) {
    assert(Boolean(process.env[key]), `${key} is required (real disposable IdP)`);
  }

  const tls = mintCertificates();
  const env = {
    LIVEMAID_E2E_TLS_DIR: tls.tlsDir,
    LIVEMAID_E2E_A_ADDRESS: ADDRESS_A,
    LIVEMAID_E2E_B_ADDRESS: ADDRESS_B,
  };
  const report = {
    startedAt: new Date().toISOString(),
    hosts: { [HOST_A]: ADDRESS_A, [HOST_B]: ADDRESS_B },
  };
  fs.mkdirSync(EVIDENCE, { recursive: true });

  try {
    compose(["up", "-d", "--build", "--wait"], { env });

    // Each deployment is healthy over trusted TLS at its own hostname.
    report.healthA = await httpsProbe({
      address: ADDRESS_A,
      servername: HOST_A,
      host: HOST_A,
      ca: tls.ca,
    });
    report.healthB = await httpsProbe({
      address: ADDRESS_B,
      servername: HOST_B,
      host: HOST_B,
      ca: tls.ca,
    });
    assert(
      report.healthA.ok && report.healthA.status === 200,
      `A health failed: ${JSON.stringify(report.healthA)}`,
    );
    assert(
      report.healthB.ok && report.healthB.status === 200,
      `B health failed: ${JSON.stringify(report.healthB)}`,
    );

    // Unknown SNI is rejected before HTTP; Host mismatch on a valid SNI is 421.
    report.crossSni = await httpsProbe({
      address: ADDRESS_A,
      servername: HOST_B,
      host: HOST_B,
      ca: tls.ca,
    });
    report.wrongHost = await httpsProbe({
      address: ADDRESS_A,
      servername: HOST_A,
      host: HOST_B,
      ca: tls.ca,
    });
    assert(!report.crossSni.ok, "unknown SNI at A must not complete TLS");
    assert(
      report.wrongHost.ok && report.wrongHost.status === 421,
      `wrong Host must be 421, got ${JSON.stringify(report.wrongHost)}`,
    );

    // Application ports are not published: a private origin on the host cannot be reached.
    report.privateOriginA = await httpProbe(ADDRESS_A, 3000);
    report.privateOriginB = await httpProbe(ADDRESS_B, 3000);
    assert(!report.privateOriginA.ok, "app A port 3000 must not be reachable from the host");
    assert(!report.privateOriginB.ok, "app B port 3000 must not be reachable from the host");
    const published = compose(["port", "app-a", "3000"], { check: false }).stdout.trim();
    assert(published === "", `app-a must publish no port, got "${published}"`);

    // Independent generated auth secrets and data volumes per trust domain.
    compose(["exec", "-T", "app-a", "wget", "-qO-", "http://127.0.0.1:3000/api/auth/csrf"]);
    compose(["exec", "-T", "app-b", "wget", "-qO-", "http://127.0.0.1:3000/api/auth/csrf"]);
    const secretA = compose([
      "exec",
      "-T",
      "app-a",
      "cat",
      "/app/data/.livemaid/auth-secret",
    ]).stdout.trim();
    const secretB = compose([
      "exec",
      "-T",
      "app-b",
      "cat",
      "/app/data/.livemaid/auth-secret",
    ]).stdout.trim();
    report.secretLengths = [secretA.length, secretB.length];
    assert(
      secretA.length >= 32 && secretB.length >= 32,
      "both deployments must persist a generated secret",
    );
    assert(secretA !== secretB, "A and B must not share an auth secret");

    report.env = {
      aUrl: `https://${HOST_A}`,
      bUrl: `https://${HOST_B}`,
      spki: tls.spki,
      addresses: { a: ADDRESS_A, b: ADDRESS_B },
    };
    // Runtime handoff for the Playwright isolation spec. Secrets live only in this 0600 file,
    // never in evidence logs. The spec reads it when the operator keeps the stack up.
    const caPath = join(EVIDENCE, "ca.crt");
    fs.writeFileSync(caPath, tls.ca, { mode: 0o600 });
    const runtimePath = join(EVIDENCE, "runtime.json");
    fs.writeFileSync(
      runtimePath,
      JSON.stringify(
        {
          aUrl: `https://${HOST_A}`,
          bUrl: `https://${HOST_B}`,
          caPath,
          spki: tls.spki,
          addressA: ADDRESS_A,
          addressB: ADDRESS_B,
          secretA,
          secretB,
          mongoA: process.env.LIVEMAID_E2E_MONGO_A,
          mongoB: process.env.LIVEMAID_E2E_MONGO_B,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    report.runtimePath = runtimePath;
    writeEvidence(report);
    console.log(JSON.stringify({ ok: true, ...report.env, runtime: runtimePath }, null, 2));
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    writeEvidence(report);
    throw error;
  } finally {
    if (process.env.LIVEMAID_E2E_KEEP === "1") {
      console.log(
        `[cookie-isolation] KEEP=1: stack ${PROJECT} left running. Run:\n` +
          `  LIVEMAID_E2E_RUNTIME=${join(EVIDENCE, "runtime.json")} npx playwright test --config playwright.deploy.config.ts tests/e2e/auth/cookie-isolation.spec.ts --workers=1\n` +
          `Then: docker compose -p ${PROJECT} -f ${COMPOSE} down -v --remove-orphans`,
      );
    } else {
      compose(["down", "-v", "--remove-orphans"], { check: false });
    }
    fs.rmSync(tls.dir, { recursive: true, force: true });
  }
}

function writeEvidence(report) {
  fs.writeFileSync(join(EVIDENCE, "harness.json"), `${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});

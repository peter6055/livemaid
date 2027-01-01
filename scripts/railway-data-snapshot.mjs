// TEMPORARY Railway PR-environment diagram/folder snapshot + restore.
//
// Railway's Free plan allows one volume per project, which the MongoDB service already uses.
// LiveMaid stores diagrams and folders on the container filesystem, so every `railway up`
// replaces that filesystem and loses them. Until diagram/folder storage moves to MongoDB
// (tracked in peter6055/livemaid-project#260), a GitHub Actions pull_request job archives
// /app/data from the outgoing PR deployment over SSH to the Railway relay into a job-local
// snapshot file, then extracts it into the replacement container after the new deployment
// is healthy.
//
// This script is PR-environment only. It is not a production backup, does not upload a
// GitHub artifact, and restore is not deployment-id-bound or quiesced.
//
// This is filesystem-level only and does not call any LiveMaid data API. It works in
// standalone, workspace and demo deployments alike.
//
// Known limits of this temporary workaround:
// - Writes made between snapshot and restore are lost.
// - `/app/data/.livemaid` (locks, rate-limit counters, mutation journal, local secrets,
//   local audit state) is excluded; only diagram and folder JSON records are carried over.
// - Railway SSH requires a running deployment; a sleeping service is woken with a public
//   `/health` request before the export.
// - CI registers an ephemeral SSH key for each workflow run and removes it afterwards.
// - The SSH host key is learned via ssh-keyscan on first use (trust-on-first-use), not pinned.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fetchServiceDomain,
  gql,
  listEnvironments,
  pickEnvironment,
  pickToken,
  prEnvironmentCandidates,
  requireEnv,
  resolvePrBaseUrl,
  resolveServiceId,
} from "./railway-deploy-pr.mjs";

export const SNAPSHOT_VERSION = 2;
const BEGIN_MARKER = "__LIVEMAID_SNAPSHOT_BEGIN__";
const END_MARKER = "__LIVEMAID_SNAPSHOT_END__";
const SSH_HOST = "ssh.railway.com";
const SSH_TIMEOUT_MS = 300_000;
const SNAPSHOT_MAX_BUFFER = 512 * 1024 * 1024;
const RESTORE_MAX_BUFFER = 64 * 1024 * 1024;

const defaultDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fail closed unless this process is a GitHub Actions pull_request job for a PR env. */
export function assertPrSnapshotCliContext(env = process.env) {
  if (env.GITHUB_ACTIONS !== "true") {
    throw new Error("Railway snapshot CLI requires GITHUB_ACTIONS=true");
  }
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    throw new Error("Railway snapshot CLI requires GITHUB_EVENT_NAME=pull_request");
  }
  const prNumber = env.PR_NUMBER;
  if (typeof prNumber !== "string" || !prNumber || !/^\d+$/.test(prNumber)) {
    throw new Error("Railway snapshot CLI requires PR_NUMBER as a non-empty digit string");
  }
  if (env.RAILWAY_ENVIRONMENT) {
    throw new Error("Railway snapshot CLI refuses RAILWAY_ENVIRONMENT; use a PR environment");
  }
}

function sshPaths(homeDir = os.homedir()) {
  const dir = path.join(homeDir, ".ssh");
  return {
    dir,
    keyPath: path.join(dir, "id_ed25519"),
    publicKeyPath: path.join(dir, "id_ed25519.pub"),
    knownHostsPath: path.join(dir, "known_hosts"),
  };
}

function outputOf(result) {
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return (stderr || stdout).slice(0, 300);
}

function runCommand(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", ...options });
}

function publicKeyFingerprint(publicKeyPath) {
  const result = runCommand("ssh-keygen", ["-lf", publicKeyPath], { timeout: 15_000 });
  if (result.status !== 0) return "";
  return result.stdout.trim().split(/\s+/)[1] ?? "";
}

/** Create, trust the host key for, and register an ephemeral Railway SSH key. */
export async function setupSshKey({ homeDir = os.homedir() } = {}) {
  const paths = sshPaths(homeDir);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.dir, 0o700);

  if (!fs.existsSync(paths.keyPath)) {
    const generated = runCommand(
      "ssh-keygen",
      ["-t", "ed25519", "-f", paths.keyPath, "-N", "", "-C", `livemaid-ci-${Date.now()}`],
      { timeout: 30_000 },
    );
    if (generated.status !== 0) {
      throw new Error(`ssh-keygen failed: ${outputOf(generated)}`);
    }
  }

  const scanned = runCommand("ssh-keyscan", ["-T", "10", SSH_HOST], { timeout: 20_000 });
  if (scanned.status !== 0 || !scanned.stdout.trim()) {
    throw new Error(
      `ssh-keyscan ${SSH_HOST} failed (outbound SSH port 22 may be blocked): ${outputOf(scanned)}`,
    );
  }
  fs.appendFileSync(paths.knownHostsPath, scanned.stdout, { mode: 0o600 });

  // Register through GraphQL rather than `railway ssh keys add`; the CLI path hit Railway's
  // rate-limited endpoint after a couple of workflow runs.
  const tokenInfo = pickToken();
  const publicKey = fs.readFileSync(paths.publicKeyPath, "utf8").trim();
  const data = await gql(
    tokenInfo,
    `mutation sshPublicKeyCreate($input: SshPublicKeyCreateInput!) {
      sshPublicKeyCreate(input: $input) { id fingerprint name }
    }`,
    { input: { name: `livemaid-ci-${Date.now()}`, publicKey } },
  );
  const key = data.sshPublicKeyCreate;
  fs.writeFileSync(`${paths.keyPath}.railway-id`, key.id, { mode: 0o600 });
  console.log(`Registered ephemeral Railway SSH key ${key.fingerprint ?? key.id}`);
  return paths.keyPath;
}

/** Remove the ephemeral key registered by setupSshKey. Never throws during CI cleanup. */
export async function cleanupSshKey({ homeDir = os.homedir() } = {}) {
  try {
    const paths = sshPaths(homeDir);
    const idFile = `${paths.keyPath}.railway-id`;
    let keyId = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8").trim() : "";
    const tokenInfo = pickToken();

    if (!keyId && fs.existsSync(paths.publicKeyPath)) {
      const fingerprint = publicKeyFingerprint(paths.publicKeyPath);
      if (fingerprint) {
        const data = await gql(
          tokenInfo,
          `{ sshPublicKeys(first: 50) { edges { node { id fingerprint } } } }`,
        );
        const match = data.sshPublicKeys.edges
          .map((edge) => edge.node)
          .find((key) => key.fingerprint === fingerprint);
        keyId = match?.id ?? "";
      }
    }
    if (!keyId) return;

    await gql(
      tokenInfo,
      `mutation sshPublicKeyDelete($id: String!) { sshPublicKeyDelete(id: $id) }`,
      {
        id: keyId,
      },
    );
    console.log(`Removed ephemeral Railway SSH key ${keyId}`);
  } catch (error) {
    console.warn(
      `Could not remove ephemeral Railway SSH key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function buildSshArgs({ serviceInstanceId, keyPath, remoteCommand }) {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=15",
    "-i",
    keyPath,
    `${serviceInstanceId}@${SSH_HOST}`,
    remoteCommand,
  ];
}

export function snapshotRemoteCommand() {
  return [
    "set -e",
    'D="/tmp/livemaid-snapshot-$$"',
    'rm -rf "$D"',
    'mkdir -p "$D"',
    'cp -R /app/data "$D/data"',
    'rm -rf "$D/data/.livemaid"',
    'tar czf "$D/archive.tgz" -C "$D" data',
    `echo ${BEGIN_MARKER}`,
    'base64 "$D/archive.tgz"',
    `echo ${END_MARKER}`,
    'rm -rf "$D"',
  ].join("; ");
}

export function restoreRemoteCommand() {
  // railway ssh may run as root; extraction must leave /app/data writable by the app user
  // (nextjs), not the archived/SSH uid.
  return [
    "set -e",
    "mkdir -p /app/data",
    "OWN=$(stat -c '%u:%g' /app/data)",
    "tar xzf - -C /app --no-same-owner",
    'if [ "$(id -u)" = "0" ]; then chown -R "$OWN" /app/data; fi',
  ].join("; ");
}

/** Extract the gzip archive from marker-delimited base64 output and ignore CLI noise. */
export function parseSnapshotOutput(output) {
  const begin = output.indexOf(BEGIN_MARKER);
  const end = output.indexOf(END_MARKER);
  if (begin === -1 || end === -1 || end <= begin) {
    throw new Error("railway ssh snapshot output is missing archive markers");
  }
  const encoded = output.slice(begin + BEGIN_MARKER.length, end).replace(/\s+/g, "");
  if (!encoded) throw new Error("railway ssh snapshot returned an empty archive");
  const archive = Buffer.from(encoded, "base64");
  if (archive.length < 2 || archive[0] !== 0x1f || archive[1] !== 0x8b) {
    throw new Error("railway ssh snapshot did not return a gzip archive");
  }
  return archive;
}

function defaultSshRunner(args, options) {
  return spawnSync("ssh", args, options);
}

/** Archive /app/data from the current deployment over the Railway SSH relay. */
export function captureSnapshot({
  serviceInstanceId,
  keyPath,
  env = process.env,
  runFn = defaultSshRunner,
}) {
  const result = runFn(
    buildSshArgs({
      serviceInstanceId,
      keyPath,
      remoteCommand: snapshotRemoteCommand(),
    }),
    {
      env,
      encoding: "utf8",
      maxBuffer: SNAPSHOT_MAX_BUFFER,
      timeout: SSH_TIMEOUT_MS,
    },
  );
  if (result.status !== 0) {
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    throw new Error(`SSH snapshot failed (${reason}): ${outputOf(result)}`);
  }
  return parseSnapshotOutput(typeof result.stdout === "string" ? result.stdout : "");
}

/** Extract a snapshot archive into the target deployment over the Railway SSH relay. */
export function restoreSnapshot({
  serviceInstanceId,
  keyPath,
  archive,
  env = process.env,
  runFn = defaultSshRunner,
}) {
  const result = runFn(
    buildSshArgs({
      serviceInstanceId,
      keyPath,
      remoteCommand: restoreRemoteCommand(),
    }),
    {
      env,
      input: archive,
      encoding: "utf8",
      maxBuffer: RESTORE_MAX_BUFFER,
      timeout: SSH_TIMEOUT_MS,
    },
  );
  if (result.status !== 0) {
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    throw new Error(`SSH restore failed (${reason}): ${outputOf(result)}`);
  }
  return { bytes: archive.length };
}

export async function resolveServiceInstanceId({ tokenInfo, environmentId, serviceId }) {
  const data = await gql(
    tokenInfo,
    `query serviceInstance($environmentId: String!, $serviceId: String!) {
      serviceInstance(environmentId: $environmentId, serviceId: $serviceId) { id }
    }`,
    { environmentId, serviceId },
  );
  return data.serviceInstance.id;
}

export async function resolveSnapshotTarget({
  tokenInfo,
  projectId,
  serviceName,
  prNumber,
  environmentName,
  env = process.env,
  baseUrlOverride,
  listFn = listEnvironments,
  domainFn = fetchServiceDomain,
}) {
  if (environmentName) {
    throw new Error(
      "resolveSnapshotTarget refuses environmentName; snapshot targeting is PR-environment only",
    );
  }
  if (typeof prNumber !== "string" || !prNumber || !/^\d+$/.test(prNumber)) {
    throw new Error("resolveSnapshotTarget requires prNumber as a non-empty digit string");
  }

  const candidates = prEnvironmentCandidates(prNumber);
  const environments = await listFn(tokenInfo, projectId);
  const target = pickEnvironment(environments, candidates);
  if (!target) return null;
  if (!candidates.includes(target.name)) {
    throw new Error(
      `resolveSnapshotTarget refused environment ${target.name}; expected ${candidates.join(" or ")}`,
    );
  }

  let baseUrl;
  if (baseUrlOverride && baseUrlOverride.trim()) {
    baseUrl = baseUrlOverride.trim().replace(/\/+$/, "");
  } else {
    const domain = domainFn({
      projectId,
      environmentName: target.name,
      serviceName,
      env,
    });
    baseUrl = resolvePrBaseUrl({ serviceName, environmentName: target.name, domain });
  }
  return { environmentId: target.id, environmentName: target.name, baseUrl };
}

/** Avoid CLI's rate-limited deployment endpoint; query the GraphQL API directly. */
export async function listDeployments({ tokenInfo, projectId, environmentId, serviceId }) {
  const data = await gql(
    tokenInfo,
    `query deployments($input: DeploymentListInput!) {
      deployments(input: $input, first: 20) {
        edges { node { id status createdAt } }
      }
    }`,
    {
      input: {
        projectId,
        environmentId,
        serviceId,
      },
    },
  );
  return data.deployments.edges.map((edge) => edge.node);
}

function newestDeployment(deployments) {
  return [...deployments]
    .filter((deployment) => deployment && typeof deployment.createdAt === "string")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** Waking a sleeping container needs a public request; only /health is touched. */
export async function wakeDeployment({
  baseUrl,
  fetchImpl = fetch,
  delayFn = defaultDelay,
  attempts = 3,
  timeoutMs = 15_000,
  intervalMs = 2_000,
}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetchImpl(`${baseUrl}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status < 500) return true;
    } catch {
      // The wake request may time out while the container starts.
    }
    if (attempt < attempts - 1) await delayFn(intervalMs);
  }
  return false;
}

export async function waitForNewDeployment({
  after,
  listFn,
  delayFn = defaultDelay,
  timeoutMs = 600_000,
  intervalMs = 5_000,
  nowFn = Date.now,
}) {
  const deadline = nowFn() + timeoutMs;
  for (;;) {
    const deployments = await listFn();
    const newest = newestDeployment(deployments);

    if (newest && Date.parse(newest.createdAt) > after) {
      if (newest.status === "SUCCESS") return newest;
      if (["FAILED", "CRASHED", "REMOVED", "SKIPPED"].includes(newest.status)) {
        throw new Error(
          `New Railway deployment ${newest.id ?? "(unknown)"} finished with status ${newest.status}`,
        );
      }
    }
    if (nowFn() >= deadline) {
      throw new Error("Timed out waiting for the new Railway deployment to become healthy");
    }
    await delayFn(intervalMs);
  }
}

function writeSnapshotFile(file, snapshot) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot));
}

function skippedSnapshot(capturedAt, skipped, reason) {
  return {
    version: SNAPSHOT_VERSION,
    capturedAt,
    skipped,
    reason,
  };
}

export async function runSnapshot({
  file,
  env = process.env,
  keyPath = sshPaths().keyPath,
  fetchImpl = fetch,
  delayFn = defaultDelay,
  listEnvironmentsFn = listEnvironments,
  domainFn = fetchServiceDomain,
  listDeploymentsFn = listDeployments,
  resolveServiceInstanceIdFn = resolveServiceInstanceId,
  captureFn = captureSnapshot,
  wakeFn = wakeDeployment,
}) {
  assertPrSnapshotCliContext(env);
  const tokenInfo = pickToken();
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const serviceName = requireEnv("RAILWAY_SERVICE_NAME");
  const capturedAt = new Date().toISOString();
  const target = await resolveSnapshotTarget({
    tokenInfo,
    projectId,
    serviceName,
    prNumber: env.PR_NUMBER,
    env,
    baseUrlOverride: env.SNAPSHOT_BASE_URL,
    listFn: listEnvironmentsFn,
    domainFn,
  });

  if (!target) {
    const snapshot = skippedSnapshot(
      capturedAt,
      "no_environment",
      "No Railway environment exists yet for this deploy",
    );
    writeSnapshotFile(file, snapshot);
    console.warn(`Snapshot skipped: ${snapshot.reason}`);
    return snapshot;
  }

  const serviceId = await resolveServiceId(tokenInfo, projectId, serviceName);
  const deployments = await listDeploymentsFn({
    tokenInfo,
    projectId,
    environmentId: target.environmentId,
    serviceId,
  });
  const current = newestDeployment(deployments);
  if (!current || ["FAILED", "CRASHED", "REMOVED", "SKIPPED"].includes(current.status)) {
    const snapshot = skippedSnapshot(
      capturedAt,
      "no_active_deployment",
      "The environment has no running deployment to snapshot",
    );
    writeSnapshotFile(file, snapshot);
    console.warn(`Snapshot skipped: ${snapshot.reason}`);
    return snapshot;
  }

  await wakeFn({ baseUrl: target.baseUrl, fetchImpl, delayFn });
  const serviceInstanceId = await resolveServiceInstanceIdFn({
    tokenInfo,
    environmentId: target.environmentId,
    serviceId,
  });
  const archive = captureFn({
    serviceInstanceId,
    keyPath,
    env,
  });
  const snapshot = {
    version: SNAPSHOT_VERSION,
    capturedAt,
    sourceEnvironment: target.environmentName,
    format: "tar.gz+base64",
    archiveBase64: archive.toString("base64"),
  };
  writeSnapshotFile(file, snapshot);
  console.log(
    `Snapshot saved to ${file}: ${archive.length} compressed bytes from ${target.environmentName}`,
  );
  return snapshot;
}

export async function runRestore({
  file,
  env = process.env,
  keyPath = sshPaths().keyPath,
  delayFn = defaultDelay,
  listEnvironmentsFn = listEnvironments,
  domainFn = fetchServiceDomain,
  listDeploymentsFn = listDeployments,
  resolveServiceInstanceIdFn = resolveServiceInstanceId,
  restoreFn = restoreSnapshot,
}) {
  assertPrSnapshotCliContext(env);
  if (!fs.existsSync(file)) {
    console.log(`No snapshot file at ${file}; skipping restore`);
    return;
  }
  const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
  if (snapshot.skipped) {
    console.warn(`Snapshot was skipped (${snapshot.skipped}); skipping restore`);
    return;
  }
  if (typeof snapshot.archiveBase64 !== "string" || !snapshot.archiveBase64) {
    console.log("Snapshot archive is empty; skipping restore");
    return;
  }

  const tokenInfo = pickToken();
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const serviceName = requireEnv("RAILWAY_SERVICE_NAME");
  const target = await resolveSnapshotTarget({
    tokenInfo,
    projectId,
    serviceName,
    prNumber: env.PR_NUMBER,
    env,
    baseUrlOverride: env.SNAPSHOT_BASE_URL,
    listFn: listEnvironmentsFn,
    domainFn,
  });
  if (!target) throw new Error("Cannot restore: target Railway environment was not found");

  const capturedAtMs = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedAtMs)) {
    throw new Error("Cannot restore: snapshot file has an invalid capturedAt timestamp");
  }
  const timeoutMs = Number(env.SNAPSHOT_WAIT_TIMEOUT_MS ?? 600_000);
  const serviceId = await resolveServiceId(tokenInfo, projectId, serviceName);
  const deployment = await waitForNewDeployment({
    after: capturedAtMs,
    listFn: () =>
      listDeploymentsFn({
        tokenInfo,
        projectId,
        environmentId: target.environmentId,
        serviceId,
      }),
    delayFn,
    timeoutMs,
    intervalMs: 10_000,
  });
  console.log(`New deployment ${deployment.id ?? "(unknown)"} is healthy; restoring snapshot`);

  const archive = Buffer.from(snapshot.archiveBase64, "base64");
  const serviceInstanceId = await resolveServiceInstanceIdFn({
    tokenInfo,
    environmentId: target.environmentId,
    serviceId,
  });
  const stats = restoreFn({
    serviceInstanceId,
    keyPath,
    archive,
    env,
  });
  console.log(`Restored ${stats.bytes} compressed bytes into ${target.environmentName}`);
}

async function main() {
  assertPrSnapshotCliContext();
  const command = process.argv[2];
  const file = process.env.SNAPSHOT_FILE || "/tmp/livemaid-snapshot.json";
  if (command === "setup-ssh") {
    await setupSshKey();
  } else if (command === "cleanup-ssh") {
    await cleanupSshKey();
  } else if (command === "snapshot") {
    await runSnapshot({ file });
  } else if (command === "restore") {
    await runRestore({ file });
  } else {
    throw new Error(
      "Usage: node scripts/railway-data-snapshot.mjs <setup-ssh|snapshot|restore|cleanup-ssh>",
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

// TEMPORARY Railway deploy-time diagram/folder snapshot + restore.
//
// Railway's Free plan allows one volume per project, which the MongoDB service already uses.
// LiveMaid stores diagrams and folders on the container filesystem, so every `railway up`
// replaces that filesystem and loses them. Until diagram/folder storage moves to MongoDB
// (tracked in peter6055/livemaid-project#260), CI snapshots the outgoing deployment through
// the public API before deploying and restores it after the replacement is healthy.
//
// Known limits of this temporary workaround:
// - Writes made between snapshot and restore are lost.
// - The restore API creates new records: original IDs, timestamps, comments, sub-pages,
//   version history and soft-deleted records are not preserved. Folder hierarchy, names,
//   diagram code/type, and starred flags are restored.
// - Deployments with workspace auth enabled cannot be read anonymously, so they are skipped.
//   Demo deployments are read-only and skipped too.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  fetchServiceDomain,
  listEnvironments,
  pickEnvironment,
  pickToken,
  prEnvironmentCandidates,
  requireEnv,
  resolvePrBaseUrl,
} from "./railway-deploy-pr.mjs";

export const SNAPSHOT_VERSION = 1;
const PAGE_LIMIT = 100;
const MAX_PAGES = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
const CLIENT_OWNER_HEADER = "x-livemaid-owner";

const defaultDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizedUrl(url) {
  return url.trim().replace(/\/+$/, "");
}

function originOf(baseUrl) {
  return new URL(baseUrl).origin;
}

function timeoutSignal() {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

/**
 * Retry rate-limited (429) requests using the server's Retry-After header. Restoring a large
 * store can exceed the 120-writes/minute actor budget. Other responses (including errors) are
 * returned to the caller unchanged.
 */
export async function requestWithRetry(
  url,
  init = {},
  { fetchImpl = fetch, delayFn = defaultDelay, maxRetries = 8 } = {},
) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, { ...init, signal: init.signal ?? timeoutSignal() });
    if (response.status !== 429) return response;
    if (attempt >= maxRetries) {
      throw new Error(`Rate limited after ${maxRetries} retries: ${url}`);
    }
    const raw = response.headers.get("retry-after");
    const parsed = raw === null ? Number.NaN : Number(raw);
    const seconds = Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
    console.warn(
      `Rate limited on ${url}; waiting ${seconds}s (retry ${attempt + 1}/${maxRetries})`,
    );
    await delayFn(seconds * 1000);
  }
}

/** Fetch every page from a bounded LiveMaid list endpoint. */
export async function fetchAllPages({
  baseUrl,
  path: endpoint,
  unwrap,
  fetchImpl = fetch,
  delayFn = defaultDelay,
}) {
  const items = [];
  let offset = 0;
  let after = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      limit: String(PAGE_LIMIT),
      offset: after ? "0" : String(offset),
    });
    if (after) params.set("after", after);

    const response = await requestWithRetry(
      `${baseUrl}${endpoint}?${params.toString()}`,
      { headers: { accept: "application/json" } },
      { fetchImpl, delayFn },
    );
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(`GET ${endpoint} failed with ${response.status}: ${body}`);
    }
    const payload = await response.json();
    const pageItems = unwrap(payload);
    if (!Array.isArray(pageItems)) {
      throw new Error(`GET ${endpoint} returned an unexpected payload`);
    }
    items.push(...pageItems);

    const nextAfter = response.headers.get("x-livemaid-next-after");
    const nextOffset = response.headers.get("x-livemaid-next-offset");
    if (nextAfter) {
      after = nextAfter;
      offset = 0;
    } else if (nextOffset !== null && nextOffset !== undefined) {
      const parsed = Number(nextOffset);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`GET ${endpoint} returned an invalid pagination offset`);
      }
      after = null;
      offset = parsed;
    } else {
      return items;
    }
  }
  throw new Error(`GET ${endpoint} exceeded ${MAX_PAGES} pages`);
}

/**
 * Determine whether the deployment can be snapshotted/restored anonymously.
 * - standalone: owner is the implicit local user, mutations need its captured owner header.
 * - workspace_auth: public API needs a session, which CI does not have.
 * - demo: read-only, never writes.
 * - unreachable: no deployment/no healthy endpoint.
 */
export async function detectTargetAccess(
  baseUrl,
  { fetchImpl = fetch, delayFn = defaultDelay } = {},
) {
  let response;
  try {
    response = await requestWithRetry(
      `${baseUrl}/api/client-owner`,
      { headers: { accept: "application/json" } },
      { fetchImpl, delayFn },
    );
  } catch (error) {
    return { kind: "unreachable", reason: error instanceof Error ? error.message : String(error) };
  }
  if (response.status === 401 || response.status === 403) return { kind: "workspace_auth" };
  if (!response.ok) return { kind: "unreachable", reason: `HTTP ${response.status}` };

  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object" || !("owner" in body)) {
    return { kind: "unreachable", reason: "Unexpected client-owner response" };
  }
  if (!body.owner) return { kind: "demo" };
  const { deploymentId, userId, workspaceId } = body.owner;
  if (
    typeof deploymentId !== "string" ||
    !deploymentId ||
    typeof userId !== "string" ||
    !userId ||
    !(workspaceId === null || typeof workspaceId === "string")
  ) {
    return { kind: "unreachable", reason: "Invalid client-owner payload" };
  }
  return {
    kind: "standalone",
    ownerHeader: JSON.stringify([deploymentId, userId, workspaceId]),
  };
}

/** Capture all active diagrams and folders from a standalone deployment. */
export async function captureSnapshot({ baseUrl, fetchImpl = fetch, delayFn = defaultDelay }) {
  const capturedAt = new Date().toISOString();
  const access = await detectTargetAccess(baseUrl, { fetchImpl, delayFn });
  if (access.kind !== "standalone") {
    return {
      version: SNAPSHOT_VERSION,
      capturedAt,
      sourceBaseUrl: baseUrl,
      skipped: access.kind,
      reason: access.reason,
      diagrams: [],
      folders: [],
    };
  }

  const folders = await fetchAllPages({
    baseUrl,
    path: "/api/folders",
    unwrap: (body) => (Array.isArray(body) ? body : body?.items),
    fetchImpl,
    delayFn,
  });
  const diagrams = await fetchAllPages({
    baseUrl,
    path: "/api/diagrams",
    unwrap: (body) => body?.items,
    fetchImpl,
    delayFn,
  });

  return {
    version: SNAPSHOT_VERSION,
    capturedAt,
    sourceBaseUrl: baseUrl,
    diagrams,
    folders,
  };
}

/** Parents before children; dangling parents fall back to root and cycles terminate. */
export function orderFoldersForRestore(folders) {
  const active = (folders ?? []).filter((folder) => folder && !folder.deletedAt);
  const byId = new Map(active.map((folder) => [folder.id, folder]));
  const state = new Map();
  const ordered = [];

  const visit = (folder) => {
    const status = state.get(folder.id);
    if (status === 2 || status === 1) return;
    state.set(folder.id, 1);
    const parent = folder.parentId ? byId.get(folder.parentId) : null;
    if (parent) visit(parent);
    state.set(folder.id, 2);
    ordered.push(folder);
  };
  for (const folder of active) visit(folder);
  return ordered;
}

/**
 * Recreate folders and diagrams through the public API. Folder IDs change, so child
 * references are remapped; diagram/folder stars are reapplied with a follow-up PUT.
 */
export async function restoreSnapshot({
  baseUrl,
  ownerHeader,
  snapshot,
  fetchImpl = fetch,
  delayFn = defaultDelay,
}) {
  const headers = {
    accept: "application/json",
    "content-type": "application/json",
    origin: originOf(baseUrl),
    [CLIENT_OWNER_HEADER]: ownerHeader,
  };

  const request = async (method, endpoint, body) => {
    const response = await requestWithRetry(
      `${baseUrl}${endpoint}`,
      {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { fetchImpl, delayFn },
    );
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      throw new Error(
        `${method} ${endpoint} failed with ${response.status}: ${text.slice(0, 300)}`,
      );
    }
    return data;
  };

  const folderIds = new Map();
  const folders = orderFoldersForRestore(snapshot.folders);
  for (const folder of folders) {
    const mappedParent = folder.parentId ? (folderIds.get(folder.parentId) ?? null) : null;
    const created = await request("POST", "/api/folders", {
      name: folder.name,
      parentId: mappedParent,
    });
    if (!created || typeof created.id !== "string") {
      throw new Error(`Folder create response missing id for "${folder.name}"`);
    }
    folderIds.set(folder.id, created.id);
    if (folder.starred) {
      await request("PUT", `/api/folders/${encodeURIComponent(created.id)}`, { starred: true });
    }
  }

  const diagrams = (snapshot.diagrams ?? []).filter((diagram) => diagram && !diagram.deletedAt);
  for (const diagram of diagrams) {
    const folderId = diagram.folderId ? (folderIds.get(diagram.folderId) ?? null) : null;
    const created = await request("POST", "/api/diagrams", {
      name: diagram.name,
      type: diagram.type,
      code: diagram.code,
      folderId,
    });
    if (!created || typeof created.id !== "string") {
      throw new Error(`Diagram create response missing id for "${diagram.name}"`);
    }
    if (diagram.starred) {
      await request("PUT", `/api/diagrams/${encodeURIComponent(created.id)}`, { starred: true });
    }
  }

  return { folders: folders.length, diagrams: diagrams.length };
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
  const environments = await listFn(tokenInfo, projectId);
  const target = environmentName
    ? environments.find((entry) => entry.name === environmentName)
    : pickEnvironment(environments, prEnvironmentCandidates(prNumber));
  if (!target) return null;

  let baseUrl;
  if (baseUrlOverride && baseUrlOverride.trim()) {
    baseUrl = normalizedUrl(baseUrlOverride);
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

export function listDeployments({ projectId, environmentName, serviceName, env = process.env }) {
  const result = spawnSync(
    "railway",
    [
      "deployment",
      "list",
      "--project",
      projectId,
      "--environment",
      environmentName,
      "--service",
      serviceName,
      "--json",
    ],
    { env, encoding: "utf8" },
  );
  if (result.status !== 0 || !result.stdout) {
    throw new Error(
      `railway deployment list failed (${result.status ?? "error"}): ${(result.stderr || "").slice(0, 300)}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("railway deployment list returned invalid JSON");
  }
  return Array.isArray(parsed) ? parsed : [];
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
    const newest = [...deployments]
      .filter((deployment) => deployment && typeof deployment.createdAt === "string")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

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

export async function waitForTargetAccess({
  baseUrl,
  fetchImpl = fetch,
  delayFn = defaultDelay,
  attempts = 20,
  intervalMs = 3_000,
}) {
  let last = { kind: "unreachable", reason: "not checked" };
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await detectTargetAccess(baseUrl, { fetchImpl, delayFn });
    if (last.kind !== "unreachable") return last;
    if (attempt < attempts - 1) await delayFn(intervalMs);
  }
  return last;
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
    diagrams: [],
    folders: [],
  };
}

export async function runSnapshot({
  file,
  env = process.env,
  fetchImpl = fetch,
  delayFn = defaultDelay,
  listFn = listEnvironments,
  domainFn = fetchServiceDomain,
}) {
  const tokenInfo = pickToken();
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const serviceName = requireEnv("RAILWAY_SERVICE_NAME");
  const target = await resolveSnapshotTarget({
    tokenInfo,
    projectId,
    serviceName,
    prNumber: env.PR_NUMBER,
    environmentName: env.RAILWAY_ENVIRONMENT,
    env,
    baseUrlOverride: env.SNAPSHOT_BASE_URL,
    listFn,
    domainFn,
  });

  if (!target) {
    const snapshot = skippedSnapshot(
      new Date().toISOString(),
      "no_environment",
      "No Railway environment exists yet for this deploy",
    );
    writeSnapshotFile(file, snapshot);
    console.warn(`Snapshot skipped: ${snapshot.reason}`);
    return snapshot;
  }

  const snapshot = await captureSnapshot({ baseUrl: target.baseUrl, fetchImpl, delayFn });
  writeSnapshotFile(file, snapshot);
  if (snapshot.skipped) {
    console.warn(`Snapshot skipped (${snapshot.skipped}): ${snapshot.reason ?? "unavailable"}`);
  } else {
    console.log(
      `Snapshot saved to ${file}: ${snapshot.diagrams.length} diagrams, ${snapshot.folders.length} folders from ${target.baseUrl}`,
    );
  }
  return snapshot;
}

export async function runRestore({
  file,
  env = process.env,
  fetchImpl = fetch,
  delayFn = defaultDelay,
  listFn = listEnvironments,
  domainFn = fetchServiceDomain,
  listDeploymentsFn = listDeployments,
}) {
  if (!fs.existsSync(file)) {
    console.log(`No snapshot file at ${file}; skipping restore`);
    return;
  }
  const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
  if (snapshot.skipped) {
    console.warn(`Snapshot was skipped (${snapshot.skipped}); skipping restore`);
    return;
  }
  if (!snapshot.diagrams?.length && !snapshot.folders?.length) {
    console.log("Snapshot is empty; skipping restore");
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
    environmentName: env.RAILWAY_ENVIRONMENT,
    env,
    baseUrlOverride: env.SNAPSHOT_BASE_URL,
    listFn,
    domainFn,
  });
  if (!target) throw new Error("Cannot restore: target Railway environment was not found");

  const capturedAtMs = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedAtMs)) {
    throw new Error("Cannot restore: snapshot file has an invalid capturedAt timestamp");
  }
  const timeoutMs = Number(env.SNAPSHOT_WAIT_TIMEOUT_MS ?? 600_000);
  const deployment = await waitForNewDeployment({
    after: capturedAtMs,
    listFn: () =>
      listDeploymentsFn({
        projectId,
        environmentName: target.environmentName,
        serviceName,
        env,
      }),
    delayFn,
    timeoutMs,
  });
  console.log(`New deployment ${deployment.id ?? "(unknown)"} is healthy; restoring snapshot`);

  const access = await waitForTargetAccess({ baseUrl: target.baseUrl, fetchImpl, delayFn });
  if (access.kind === "workspace_auth") {
    console.warn("Restore skipped: workspace-auth deployment cannot be modified without a session");
    return;
  }
  if (access.kind === "demo") {
    console.warn("Restore skipped: demo deployments are read-only");
    return;
  }
  if (access.kind !== "standalone") {
    throw new Error(`Restore target is not ready (${access.reason ?? access.kind})`);
  }

  const stats = await restoreSnapshot({
    baseUrl: target.baseUrl,
    ownerHeader: access.ownerHeader,
    snapshot,
    fetchImpl,
    delayFn,
  });
  console.log(`Restored ${stats.diagrams} diagrams and ${stats.folders} folders`);
}

async function main() {
  const command = process.argv[2];
  const file = process.env.SNAPSHOT_FILE || "/tmp/livemaid-snapshot.json";
  if (command === "snapshot") {
    await runSnapshot({ file });
  } else if (command === "restore") {
    await runRestore({ file });
  } else {
    throw new Error("Usage: node scripts/railway-data-snapshot.mjs <snapshot|restore>");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

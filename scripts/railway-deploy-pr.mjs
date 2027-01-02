import { spawnSync } from "node:child_process";
import {
  cloudflareConfigFromEnv,
  oidcCallbackUrl,
  provisionPrOidc,
} from "./cloudflare-oidc-app.mjs";
import { pickOffPeakRegion } from "./railway-region.mjs";

const API = "https://backboard.railway.com/graphql/v2";

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

export function pickToken() {
  if (process.env.RAILWAY_API_TOKEN) {
    return { token: process.env.RAILWAY_API_TOKEN, isProject: false };
  }
  if (process.env.RAILWAY_TOKEN) {
    return { token: process.env.RAILWAY_TOKEN, isProject: true };
  }
  throw new Error(
    "Missing Railway auth: set RAILWAY_API_TOKEN (workspace/account token) or RAILWAY_TOKEN (project token)",
  );
}

const RATE_LIMIT_MAX_ATTEMPTS = 5;
const defaultDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function gql(
  tokenInfo,
  query,
  variables,
  { fetchImpl = fetch, delayFn = defaultDelay } = {},
) {
  const headers = {
    "Content-Type": "application/json",
  };
  if (tokenInfo.isProject) {
    headers["Project-Access-Token"] = tokenInfo.token;
  } else {
    headers["Authorization"] = `Bearer ${tokenInfo.token}`;
  }
  let res;
  for (let attempt = 1; ; attempt += 1) {
    res = await fetchImpl(API, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    // A 429 means Railway rejected the request unapplied, so retrying is safe.
    if (res.status !== 429 || attempt === RATE_LIMIT_MAX_ATTEMPTS) break;
    const retryAfter = Number(res.headers?.get?.("retry-after"));
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (attempt - 1);
    await delayFn(Math.min(waitMs, 60_000));
  }
  if (!res.ok) throw new Error(`Railway API returned ${res.status}`);
  const { data, errors } = await res.json();
  if (errors) throw new Error(JSON.stringify(errors));
  return data;
}

export function prEnvironmentCandidates(prNumber) {
  return [`livemaid-pr-${prNumber}`, `pr-${prNumber}`];
}

export function pickEnvironment(environments, candidates) {
  for (const name of candidates) {
    const match = environments.find((env) => env.name === name);
    if (match) return match;
  }
  return undefined;
}

export async function listEnvironments(tokenInfo, projectId) {
  const data = await gql(
    tokenInfo,
    `query environments($projectId: String!) {
      environments(projectId: $projectId) {
        edges { node { id name } }
      }
    }`,
    { projectId },
  );
  return data.environments.edges.map((edge) => edge.node);
}

export async function findEnvironmentId(tokenInfo, projectId, candidates) {
  const environments = await listEnvironments(tokenInfo, projectId);
  const match = pickEnvironment(environments, candidates);
  if (match) return { id: match.id, name: match.name };
  throw new Error(
    `No Railway environment found matching ${candidates.join(" or ")}. Available: ${environments
      .map((e) => e.name)
      .join(", ")}`,
  );
}

export async function createEnvironment(tokenInfo, { projectId, name, sourceEnvironmentId }) {
  const data = await gql(
    tokenInfo,
    `mutation environmentCreate($input: EnvironmentCreateInput!) {
      environmentCreate(input: $input) { id name }
    }`,
    {
      input: {
        name,
        projectId,
        sourceEnvironmentId,
        stageInitialChanges: false,
        skipInitialDeploys: false,
        applyChangesInBackground: false,
      },
    },
  );
  return data.environmentCreate;
}

export async function ensurePrEnvironment({
  tokenInfo,
  projectId,
  prNumber,
  templateEnvironmentId,
  listFn = listEnvironments,
  createFn = createEnvironment,
  delayFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const candidates = prEnvironmentCandidates(prNumber);
  const environments = await listFn(tokenInfo, projectId);
  const existing = pickEnvironment(environments, candidates);
  if (existing) return existing;
  if (!templateEnvironmentId) {
    throw new Error(
      `No Railway environment found matching ${candidates.join(" or ")} and RAILWAY_TEMPLATE_ENV_ID is not set. ` +
        `Set RAILWAY_TEMPLATE_ENV_ID to the pr-env-template environment id, or create the environment manually by duplicating pr-env-template in Railway. ` +
        `Available: ${environments.map((e) => e.name).join(", ")}`,
    );
  }
  await createFn(tokenInfo, {
    projectId,
    name: candidates[0],
    sourceEnvironmentId: templateEnvironmentId,
  });
  for (let attempt = 0; attempt < 15; attempt++) {
    const listed = await listFn(tokenInfo, projectId);
    const found = pickEnvironment(listed, candidates);
    if (found) return found;
    if (attempt < 14) await delayFn(2000);
  }
  throw new Error(
    `Created Railway environment ${candidates[0]} from template but it did not appear in the environment list after polling.`,
  );
}

export async function resolveServiceId(tokenInfo, projectId, serviceName) {
  const data = await gql(
    tokenInfo,
    `query project($id: String!) {
      project(id: $id) {
        services {
          edges { node { id name } }
        }
      }
    }`,
    { id: projectId },
  );
  const services = data.project.services.edges.map((edge) => edge.node);
  const match = services.find((service) => service.name === serviceName);
  if (!match) {
    throw new Error(
      `No Railway service named "${serviceName}" found. Available: ${services
        .map((s) => s.name)
        .join(", ")}`,
    );
  }
  return match.id;
}

function normalizeDomain(domain) {
  if (typeof domain !== "string") return undefined;
  const cleaned = domain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .trim();
  return cleaned || undefined;
}

export function parseDomainList(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    const list = Array.isArray(parsed) ? parsed : parsed?.domains;
    if (!Array.isArray(list)) return undefined;
    for (const entry of list) {
      const domain = normalizeDomain(typeof entry === "string" ? entry : entry?.domain);
      if (domain) return domain;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolvePrBaseUrl({ serviceName, environmentName, domain }) {
  const resolved = normalizeDomain(domain) ?? `${serviceName}-${environmentName}.up.railway.app`;
  return `https://${resolved}`;
}

export function fetchServiceDomain({ projectId, environmentName, serviceName, env }) {
  try {
    const result = spawnSync(
      "railway",
      [
        "domain",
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
    if (result.status !== 0 || !result.stdout) return undefined;
    return parseDomainList(result.stdout);
  } catch {
    return undefined;
  }
}

export function setBaseUrlVariable({ baseUrl, projectId, environmentName, serviceName, env }) {
  const result = spawnSync(
    "railway",
    [
      "variable",
      "set",
      `BASE_URL=${baseUrl}`,
      "--skip-deploys",
      "--project",
      projectId,
      "--environment",
      environmentName,
      "--service",
      serviceName,
    ],
    { stdio: "inherit", env },
  );
  if (result.status !== 0) {
    throw new Error(
      `railway variable set BASE_URL failed with exit code ${result.status ?? result.error?.message}`,
    );
  }
}

export function parseServiceVariables(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("railway variable list returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("railway variable list returned unexpected JSON");
  }
  return parsed;
}

export function readServiceVariables({
  projectId,
  environmentName,
  serviceName,
  env,
  run = spawnSync,
}) {
  const result = run(
    "railway",
    [
      "variable",
      "list",
      "--project",
      projectId,
      "--environment",
      environmentName,
      "--service",
      serviceName,
      "--json",
    ],
    { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `railway variable list failed with exit code ${result.status ?? result.error?.message}`,
    );
  }
  return parseServiceVariables(result.stdout ?? "");
}

export function setServiceVariables({
  variables,
  projectId,
  environmentName,
  serviceName,
  env,
  run = spawnSync,
}) {
  const plain = variables.filter((variable) => !variable.secret);
  if (plain.length > 0) {
    const result = run(
      "railway",
      [
        "variable",
        "set",
        ...plain.map((variable) => `${variable.key}=${variable.value}`),
        "--skip-deploys",
        "--project",
        projectId,
        "--environment",
        environmentName,
        "--service",
        serviceName,
      ],
      { stdio: "inherit", env },
    );
    if (result.status !== 0) {
      throw new Error(
        `railway variable set failed for ${plain
          .map((variable) => variable.key)
          .join(", ")} (exit code ${result.status ?? result.error?.message})`,
      );
    }
  }
  for (const variable of variables.filter((entry) => entry.secret)) {
    const result = run(
      "railway",
      [
        "variable",
        "set",
        variable.key,
        "--stdin",
        "--skip-deploys",
        "--project",
        projectId,
        "--environment",
        environmentName,
        "--service",
        serviceName,
      ],
      { env, input: variable.value, stdio: ["pipe", "inherit", "inherit"] },
    );
    if (result.status !== 0) {
      throw new Error(
        `railway variable set failed for ${variable.key} (exit code ${result.status ?? result.error?.message})`,
      );
    }
  }
}

export async function updateRegion(tokenInfo, serviceId, environmentId, regionId) {
  const input = {
    multiRegionConfig: { [regionId]: { numReplicas: 1 } },
    sleepApplication: true,
  };
  await gql(
    tokenInfo,
    `mutation serviceInstanceUpdate(
      $serviceId: String!
      $environmentId: String!
      $input: ServiceInstanceUpdateInput!
    ) {
      serviceInstanceUpdate(
        serviceId: $serviceId
        environmentId: $environmentId
        input: $input
      )
    }`,
    { serviceId, environmentId, input },
  );
}

async function configurePrOidc({
  baseUrl,
  projectId,
  environmentName,
  serviceName,
  prNumber,
  env,
}) {
  const cloudflare = cloudflareConfigFromEnv();
  if (!cloudflare) {
    console.log("Cloudflare OIDC app sync skipped: CLOUDFLARE_API_TOKEN is not set");
    return;
  }
  const result = await provisionPrOidc({
    config: cloudflare,
    serviceName,
    prNumber,
    redirectUri: oidcCallbackUrl(baseUrl),
    readVariables: () =>
      readServiceVariables({
        projectId,
        environmentName,
        serviceName,
        env,
      }),
    setVariables: (variables) =>
      setServiceVariables({
        variables,
        projectId,
        environmentName,
        serviceName,
        env,
      }),
  });
  if (result.action === "created") {
    console.log(`Created Cloudflare OIDC app ${result.appName} for PR ${prNumber}`);
  } else if (result.action === "recreated") {
    console.log(
      `Replaced Cloudflare OIDC app ${result.appName} after its Railway credentials were missing`,
    );
  } else {
    console.log(`Reusing Cloudflare OIDC app ${result.appName} for PR ${prNumber}`);
  }
}

async function main() {
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const serviceName = requireEnv("RAILWAY_SERVICE_NAME");
  const prNumber = requireEnv("PR_NUMBER");
  const tokenInfo = pickToken();

  const region = pickOffPeakRegion();
  if (!region) {
    throw new Error(
      "All Railway regions are currently in peak hours; no off-peak region available",
    );
  }
  console.log(`Picked off-peak region: ${region.id} (${region.label})`);

  const serviceId = await resolveServiceId(tokenInfo, projectId, serviceName);
  console.log(`Resolved service: ${serviceName} (${serviceId})`);

  const env = await ensurePrEnvironment({
    tokenInfo,
    projectId,
    prNumber,
    templateEnvironmentId: process.env.RAILWAY_TEMPLATE_ENV_ID,
  });
  console.log(`Resolved environment: ${env.name} (${env.id})`);

  await updateRegion(tokenInfo, serviceId, env.id, region.id);
  console.log(`Set region of ${env.name} to ${region.id}`);

  const childEnv = {
    ...process.env,
    RAILWAY_API_TOKEN: tokenInfo.isProject ? undefined : tokenInfo.token,
    RAILWAY_TOKEN: tokenInfo.isProject ? tokenInfo.token : undefined,
  };

  const domain = fetchServiceDomain({
    projectId,
    environmentName: env.name,
    serviceName,
    env: childEnv,
  });
  const baseUrl = resolvePrBaseUrl({ serviceName, environmentName: env.name, domain });
  console.log(`Setting BASE_URL=${baseUrl} on ${env.name} before deploy`);
  setBaseUrlVariable({
    baseUrl,
    projectId,
    environmentName: env.name,
    serviceName,
    env: childEnv,
  });

  await configurePrOidc({
    baseUrl,
    projectId,
    environmentName: env.name,
    serviceName,
    prNumber,
    env: childEnv,
  });

  const result = spawnSync(
    "railway",
    [
      "up",
      "--detach",
      "--no-gitignore",
      "--project",
      projectId,
      "--environment",
      env.name,
      "--service",
      serviceName,
    ],
    { stdio: "inherit", env: childEnv },
  );
  if (result.status !== 0) {
    throw new Error(`railway up failed with exit code ${result.status}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

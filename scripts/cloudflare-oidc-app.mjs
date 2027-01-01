// Manages one Cloudflare Access OIDC SaaS application per Railway PR preview environment.
// Deploy clones the template Access app (policies, IdPs, OIDC scopes/grants), points its
// redirect URL at the PR environment, and returns the client credentials for Railway;
// teardown deletes the PR app. Cloudflare only returns client_secret on create, so an
// existing PR app is reused when Railway already holds matching credentials.

const API_BASE = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 15_000;
// Fields Cloudflare owns; sending them back on PUT is ignored or rejected.
const SERVER_OWNED_FIELDS = new Set(["id", "uid", "aud", "created_at", "updated_at"]);
const TEMPLATE_APP_FIELDS = [
  "allowed_idps",
  "auto_redirect_to_identity",
  "session_duration",
  "app_launcher_visible",
  "http_only_cookie_attribute",
  "same_site_cookie_attribute",
  "skip_interstitial",
  "enable_binding_cookie",
  "custom_deny_message",
  "custom_deny_url",
  "logo_url",
  "bg_color",
];
const OIDC_SAAS_FIELDS = [
  "auth_type",
  "grant_types",
  "scopes",
  "group_filter_regex",
  "custom_claims",
  "access_token_lifetime",
  "allow_pkce_without_client_secret",
  "app_launcher_url",
  "refresh_token_options",
];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function normalizeTeamDomain(value) {
  ensure(typeof value === "string" && value.trim(), "teamDomain is required");
  const cleaned = value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  ensure(
    /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(cleaned),
    "CLOUDFLARE_ACCESS_TEAM_DOMAIN must be a hostname like <team>.cloudflareaccess.com",
  );
  return cleaned.toLowerCase();
}

export function cloudflareConfigFromEnv(env = process.env) {
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const templateAppId = env.CLOUDFLARE_OIDC_TEMPLATE_APP_ID?.trim();
  const teamDomain = env.CLOUDFLARE_ACCESS_TEAM_DOMAIN?.trim();
  // The token is the opt-in switch: local/dev and forks without the secret skip the sync.
  if (!apiToken) return null;
  ensure(
    Boolean(accountId && templateAppId && teamDomain),
    "Set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_OIDC_TEMPLATE_APP_ID and CLOUDFLARE_ACCESS_TEAM_DOMAIN with CLOUDFLARE_API_TOKEN",
  );
  ensure(
    /^[0-9a-f]{32}$/i.test(accountId),
    "CLOUDFLARE_ACCOUNT_ID must be a 32-character Cloudflare account id",
  );
  return {
    apiToken,
    accountId,
    templateAppId,
    teamDomain: normalizeTeamDomain(teamDomain),
  };
}

export function prAppName({ serviceName, prNumber }) {
  const trimmed = typeof serviceName === "string" ? serviceName.trim() : "";
  ensure(Boolean(trimmed), "serviceName is required");
  ensure(Boolean(prNumber), "prNumber is required");
  const label = `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`;
  return `pr-${prNumber} / ${label}`;
}

export function oidcCallbackUrl(baseUrl) {
  ensure(typeof baseUrl === "string" && baseUrl.trim(), "baseUrl is required");
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new Error("baseUrl must be an absolute URL");
  }
  ensure(
    parsed.protocol === "https:" || parsed.protocol === "http:",
    "baseUrl must use http or https",
  );
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}/api/auth/callback/oidc`;
}

export function oidcIssuerUrl({ teamDomain, clientId }) {
  ensure(Boolean(clientId), "clientId is required");
  return `https://${normalizeTeamDomain(teamDomain)}/cdn-cgi/access/sso/oidc/${clientId}`;
}

export function oidcVariablesReady(variables, { issuer, clientId }) {
  if (!isRecord(variables)) return false;
  const secretPresent =
    Object.prototype.hasOwnProperty.call(variables, "AUTH_OIDC_CLIENT_SECRET") &&
    variables.AUTH_OIDC_CLIENT_SECRET !== "" &&
    variables.AUTH_OIDC_CLIENT_SECRET !== undefined;
  return (
    secretPresent &&
    variables.AUTH_OIDC_CLIENT_ID === clientId &&
    variables.AUTH_OIDC_ISSUER === issuer
  );
}

function policyReference(policy) {
  if (typeof policy === "string") return policy;
  ensure(
    isRecord(policy) && typeof policy.id === "string" && policy.id.length > 0,
    "Template Access app contains a policy without an id",
  );
  return typeof policy.precedence === "number"
    ? { id: policy.id, precedence: policy.precedence }
    : { id: policy.id };
}

export function writableApplication(app) {
  const body = {};
  for (const [key, value] of Object.entries(app)) {
    if (SERVER_OWNED_FIELDS.has(key)) continue;
    body[key] = key === "policies" && Array.isArray(value) ? value.map(policyReference) : value;
  }
  return body;
}

export function validateOidcSaasApp(app, expectedAppId) {
  ensure(isRecord(app), "Cloudflare application response is malformed");
  if (expectedAppId && app.id !== undefined) {
    ensure(
      String(app.id).toLowerCase() === expectedAppId.toLowerCase(),
      "Cloudflare returned a different Access application",
    );
  }
  ensure(app.type === "saas", "Cloudflare Access application is not a SaaS application");
  ensure(isRecord(app.saas_app), "Cloudflare Access application is missing saas_app");
  ensure(app.saas_app.auth_type === "oidc", "Cloudflare Access application is not OIDC");
  ensure(
    Array.isArray(app.saas_app.redirect_uris) &&
      app.saas_app.redirect_uris.every((uri) => typeof uri === "string"),
    "Cloudflare OIDC application redirect_uris is malformed",
  );
  return app.saas_app;
}

async function cfRequest(fetchImpl, config, method, pathSuffix, body) {
  const url = `${API_BASE}/accounts/${config.accountId}/access/apps${pathSuffix}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${config.apiToken}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`Cloudflare API ${method} failed: network error or timeout`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Cloudflare API ${method} denied (${response.status}); token needs Access: Apps and Policies Edit`,
    );
  }
  if (response.status === 404) {
    throw new Error("Cloudflare Access application was not found");
  }
  if (!response.ok) {
    throw new Error(`Cloudflare API ${method} failed with HTTP ${response.status}`);
  }
  let envelope;
  try {
    envelope = await response.json();
  } catch {
    throw new Error(`Cloudflare API ${method} returned invalid JSON`);
  }
  ensure(
    isRecord(envelope) && envelope.success === true,
    `Cloudflare API ${method} was not successful`,
  );
  return envelope.result;
}

export async function listAccessApps({ config, fetchImpl = fetch }) {
  const apps = [];
  const seen = new Set();
  for (let page = 1; page <= 50; page += 1) {
    const batch = await cfRequest(fetchImpl, config, "GET", `?page=${page}&per_page=100`);
    ensure(Array.isArray(batch), "Cloudflare Access application list is malformed");
    let added = 0;
    for (const app of batch) {
      ensure(
        isRecord(app) && typeof app.id === "string",
        "Cloudflare Access app entry is malformed",
      );
      if (seen.has(app.id)) continue;
      seen.add(app.id);
      apps.push(app);
      added += 1;
    }
    if (batch.length < 100 || added === 0) break;
  }
  return apps;
}

async function createFromTemplate({ config, name, redirectUri, fetchImpl }) {
  const templateApp = await cfRequest(fetchImpl, config, "GET", `/${config.templateAppId}`);
  const template = validateOidcSaasApp(templateApp, config.templateAppId);
  ensure(
    Array.isArray(templateApp.policies) && templateApp.policies.length > 0,
    "Template Cloudflare Access app has no policies to copy",
  );
  const saasApp = {};
  for (const field of OIDC_SAAS_FIELDS) {
    if (template[field] !== undefined) saasApp[field] = template[field];
  }
  saasApp.auth_type = "oidc";
  saasApp.redirect_uris = [redirectUri];
  const body = {
    name,
    type: "saas",
    policies: templateApp.policies.map(policyReference),
    saas_app: saasApp,
  };
  for (const field of TEMPLATE_APP_FIELDS) {
    if (templateApp[field] !== undefined) body[field] = templateApp[field];
  }
  const created = await cfRequest(fetchImpl, config, "POST", "", body);
  ensure(
    isRecord(created) && typeof created.id === "string" && created.id.length > 0,
    "Cloudflare did not return the created Access application id",
  );
  const createdSaas = validateOidcSaasApp(created);
  ensure(
    typeof createdSaas.client_id === "string" && createdSaas.client_id.length > 0,
    "Cloudflare did not return the new OIDC client id",
  );
  ensure(
    typeof createdSaas.client_secret === "string" && createdSaas.client_secret.length > 0,
    "Cloudflare did not return the new OIDC client secret",
  );
  return {
    app: created,
    clientId: createdSaas.client_id,
    clientSecret: createdSaas.client_secret,
  };
}

async function ensureRedirectUri({ config, app, redirectUri, fetchImpl }) {
  const saas = validateOidcSaasApp(app, app.id);
  if (saas.redirect_uris.includes(redirectUri)) return { app, updated: false };
  const next = [...saas.redirect_uris, redirectUri];
  const body = {
    ...writableApplication(app),
    saas_app: { ...saas, redirect_uris: next },
  };
  await cfRequest(fetchImpl, config, "PUT", `/${app.id}`, body);
  const after = validateOidcSaasApp(
    await cfRequest(fetchImpl, config, "GET", `/${app.id}`),
    app.id,
  );
  ensure(
    after.redirect_uris.includes(redirectUri),
    "Cloudflare redirect URL update could not be confirmed",
  );
  return { app: { ...after, id: app.id }, updated: true };
}

export async function deleteAccessApp({ config, appId, fetchImpl = fetch }) {
  await cfRequest(fetchImpl, config, "DELETE", `/${appId}`);
}

export async function deletePrOidcAppByName({ config, name, fetchImpl = fetch }) {
  const apps = await listAccessApps({ config, fetchImpl });
  const matches = apps.filter((app) => app.name === name);
  for (const app of matches) {
    await deleteAccessApp({ config, appId: app.id, fetchImpl });
  }
  return matches.length;
}

export async function provisionPrOidc({
  config,
  serviceName,
  prNumber,
  redirectUri,
  readVariables,
  setVariables,
  fetchImpl = fetch,
}) {
  const name = prAppName({ serviceName, prNumber });
  const apps = await listAccessApps({ config, fetchImpl });
  const matches = apps.filter((app) => app.name === name);
  ensure(matches.length <= 1, `Multiple Cloudflare Access apps named ${name}`);
  const existing = matches[0];

  const createAndStore = async (action) => {
    const created = await createFromTemplate({ config, name, redirectUri, fetchImpl });
    const issuer = oidcIssuerUrl({ teamDomain: config.teamDomain, clientId: created.clientId });
    try {
      await setVariables([
        { key: "AUTH_OIDC_ISSUER", value: issuer },
        { key: "AUTH_OIDC_CLIENT_ID", value: created.clientId },
        { key: "AUTH_OIDC_CLIENT_SECRET", value: created.clientSecret, secret: true },
      ]);
    } catch (error) {
      try {
        await deleteAccessApp({ config, appId: created.app.id, fetchImpl });
      } catch {
        // Keep the original variable-write failure; the orphaned app name can be cleaned up.
      }
      throw error;
    }
    return { appName: name, clientId: created.clientId, issuer, action };
  };

  if (!existing) return createAndStore("created");

  const saas = validateOidcSaasApp(existing, existing.id);
  ensure(
    typeof saas.client_id === "string" && saas.client_id.length > 0,
    "Existing Cloudflare OIDC app is missing its client id",
  );
  const issuer = oidcIssuerUrl({ teamDomain: config.teamDomain, clientId: saas.client_id });
  const variables = await readVariables();
  if (!oidcVariablesReady(variables, { issuer, clientId: saas.client_id })) {
    await deleteAccessApp({ config, appId: existing.id, fetchImpl });
    return createAndStore("recreated");
  }
  const updated = await ensureRedirectUri({ config, app: existing, redirectUri, fetchImpl });
  return {
    appName: name,
    clientId: saas.client_id,
    issuer,
    action: "reused",
    updated: updated.updated,
  };
}

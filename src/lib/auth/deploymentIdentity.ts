// Canonical deployment identity. This is the single source of the deployment id used by
// session claims and (later) cookie policy: no Host/X-Forwarded-* fallback, no default.
import crypto from "node:crypto";

/** 503-class configuration error: BASE_URL is not a usable canonical deployment URL. */
export class DeploymentIdentityError extends Error {
  readonly status = 503;
  readonly code = "deployment_identity_invalid";
  constructor(message = "BASE_URL must be a canonical deployment URL") {
    super(message);
    this.name = "DeploymentIdentityError";
  }
}

function normalizePathname(pathname: string): string {
  const stripped = pathname.replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

/**
 * Canonical deployment URL: origin + pathname (no query, fragment, credentials or trailing slash).
 * `baseUrl` lets a caller name the deployment a token is destined for; the default stays BASE_URL.
 */
export function getDeploymentUrl(baseUrl = process.env.BASE_URL): URL {
  const raw = baseUrl;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new DeploymentIdentityError("BASE_URL must be set explicitly");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DeploymentIdentityError("BASE_URL is not a valid absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DeploymentIdentityError("BASE_URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new DeploymentIdentityError("BASE_URL must not contain credentials");
  }
  if (parsed.search) {
    throw new DeploymentIdentityError("BASE_URL must not contain a query");
  }
  if (parsed.hash) {
    throw new DeploymentIdentityError("BASE_URL must not contain a fragment");
  }
  return new URL(`${parsed.origin}${normalizePathname(parsed.pathname)}`);
}

/** First 16 lowercase hex chars of SHA256(canonical origin + normalized pathname). */
export function getDeploymentId(baseUrl?: string): string {
  const url = getDeploymentUrl(baseUrl);
  return crypto
    .createHash("sha256")
    .update(`${url.origin}${url.pathname}`)
    .digest("hex")
    .slice(0, 16);
}

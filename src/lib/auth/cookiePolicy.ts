// Canonical cookie policy for one deployment. Every Auth.js cookie is host-only and namespaced
// by the deployment id so two apps on the same host never share a credential. Path is not a
// trust boundary: dedicated origins/keys/workloads remain mandatory.
import { workspacesRequested } from "./appConfig";
import { DeploymentIdentityError, getDeploymentId, getDeploymentUrl } from "./deploymentIdentity";

export type CookiePolicy = {
  deploymentId: string;
  sessionName: string;
  path: string;
  secure: boolean;
};

export const SESSION_COOKIE_SUFFIX = "session-token";

/**
 * Auth.js cookie suffixes, in the order the library names them. The session suffix is the one
 * the policy exposes; the other six share its namespace so protocol cookies cannot collide
 * with a sibling deployment either.
 */
export const AUTH_COOKIE_SUFFIXES = {
  sessionToken: SESSION_COOKIE_SUFFIX,
  callbackUrl: "callback-url",
  csrfToken: "csrf-token",
  pkceCodeVerifier: "pkce.code_verifier",
  state: "state",
  nonce: "nonce",
  webauthnChallenge: "challenge",
} as const;

export type AuthCookieNames = { [K in keyof typeof AUTH_COOKIE_SUFFIXES]: string };

// Standalone/demo never runs a grant flow, so a fixed non-secure namespace keeps the unused
// Auth.js handlers constructible without inventing a deployment identity.
const STANDALONE_POLICY: CookiePolicy = {
  deploymentId: "standalone",
  sessionName: `livemaid.standalone.${SESSION_COOKIE_SUFFIX}`,
  path: "/",
  secure: false,
};

/** Namespaced Auth.js cookie names for a policy: `[__Secure-]livemaid.<deploymentId>.<suffix>`. */
export function getAuthCookieNames(policy: CookiePolicy = getCookiePolicy()): AuthCookieNames {
  const prefix = policy.sessionName.slice(0, -SESSION_COOKIE_SUFFIX.length);
  return Object.fromEntries(
    Object.entries(AUTH_COOKIE_SUFFIXES).map(([key, suffix]) => [key, `${prefix}${suffix}`]),
  ) as AuthCookieNames;
}

/**
 * One canonical policy per deployment. HTTPS is always Secure (including dev); a production
 * deployment that is reachable over plain HTTP is a configuration error, never a silent
 * downgrade. Standalone/demo keep the fixed policy above.
 */
export function getCookiePolicy(baseUrl = process.env.BASE_URL): CookiePolicy {
  let url: URL;
  try {
    url = getDeploymentUrl(baseUrl);
  } catch (error) {
    if (!workspacesRequested()) return STANDALONE_POLICY;
    // A misconfigured deployment must fail closed in production. Dev/test stays constructible
    // until the operator sets BASE_URL; no grant flows run without it.
    if (process.env.NODE_ENV === "production") throw error;
    return STANDALONE_POLICY;
  }

  const secure = url.protocol === "https:";
  if (!secure && process.env.NODE_ENV === "production") {
    throw new DeploymentIdentityError("Production BASE_URL must use https");
  }

  const deploymentId = getDeploymentId(baseUrl);
  return {
    deploymentId,
    sessionName: `${secure ? "__Secure-" : ""}livemaid.${deploymentId}.${SESSION_COOKIE_SUFFIX}`,
    // The application prefix, never the Auth.js endpoint prefix. It reduces automatic
    // delivery outside the app; it is not same-origin or same-host isolation.
    path: url.pathname,
    secure,
  };
}

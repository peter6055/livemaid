// Request-origin boundary for every custom (non-Auth.js) mutation. The canonical deployment URL
// is the only source of truth: no Host/Forwarded/Referer/request.url fallback, no aliases.
// This validates intent, never authorization — session/authorization still runs afterwards.
import { isAuthEnabled } from "./appConfig";
import { DeploymentIdentityError, getDeploymentUrl } from "./deploymentIdentity";

export type MutationOriginReason = "untrusted_origin" | "origin_configuration_unavailable";

export class MutationOriginError extends Error {
  readonly status: 403 | 503;
  readonly reason: MutationOriginReason;

  constructor(reason: MutationOriginReason) {
    super(
      reason === "untrusted_origin"
        ? "Untrusted mutation origin"
        : "Mutation origin configuration unavailable",
    );
    this.name = "MutationOriginError";
    this.status = reason === "untrusted_origin" ? 403 : 503;
    this.reason = reason;
  }
}

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function untrusted(): never {
  throw new MutationOriginError("untrusted_origin");
}

/** Exact serialized BASE_URL origin. Any unusable configuration is a 503, never a permissive default. */
function canonicalOrigin(): string {
  try {
    const deployment = getDeploymentUrl();
    // A production workspace is a public HTTPS deployment. A plain-HTTP origin there is a
    // configuration failure, not a reason to accept the request.
    if (
      isAuthEnabled() &&
      process.env.NODE_ENV === "production" &&
      deployment.protocol !== "https:"
    ) {
      throw new MutationOriginError("origin_configuration_unavailable");
    }
    return deployment.origin;
  } catch (error) {
    if (error instanceof MutationOriginError) throw error;
    if (error instanceof DeploymentIdentityError) {
      throw new MutationOriginError("origin_configuration_unavailable");
    }
    throw new MutationOriginError("origin_configuration_unavailable");
  }
}

/**
 * Reject a custom mutation unless it carries the exact canonical BASE_URL Origin (scheme, host
 * and port) and, when present, a `same-origin` Sec-Fetch-Site. Synchronous and side-effect free:
 * it never reads the body, opens a lock or writes state.
 *
 * Safe methods (GET/HEAD/OPTIONS) and unsupported verbs are not mutations; Next answers those.
 */
export function assertTrustedMutationOrigin(request: Request): void {
  if (!MUTATION_METHODS.has(request.method)) return;

  const expectedOrigin = canonicalOrigin();

  // Web Headers joins duplicate fields with ", "; an Origin never legitimately contains a comma,
  // so duplicates and lists fail the raw equality below. `null`, empty and path/query forms do too.
  const origin = request.headers.get("origin");
  if (origin === null || origin !== expectedOrigin) untrusted();

  // Metadata may be absent (non-browser client with a correct Origin) or exactly same-origin.
  // Empty, duplicated, `none`, `same-site`, `cross-site` and unknown values are denials.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") untrusted();
}

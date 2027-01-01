// Request-level admission helpers. The trusted-IP seam is intentionally a pluggable resolver:
// today it returns null (one `unknown` key for every request) so unsigned X-Forwarded-For /
// X-Real-IP / Forwarded / owner headers can never create or reset a budget. #254 installs the
// real HTTPS-ingress resolver here; routes never read forwarding headers directly.
import { hashIp } from "@/lib/auth/audit";
import {
  DatabaseUnavailableError,
  RateLimitExceededError,
  RateLimitUnavailableError,
  consumeRateLimit,
  type RateCategory,
  type RateDecision,
  type RateLimitInput,
} from "./rateLimit";
import { RATE_BUDGETS } from "./rateLimitPolicy";

export type TrustedClientIpResolver = (request: Request) => string | null;

let trustedIpResolver: TrustedClientIpResolver = () => null;

/** Installed by the trusted ingress boundary (#254). Never sourced from raw request headers here. */
export function setTrustedClientIpResolver(resolver: TrustedClientIpResolver | null): void {
  trustedIpResolver = resolver ?? (() => null);
}

/** The one place a client IP is read. Default: no trusted IP (single `unknown` bucket). */
export function getTrustedClientIp(request: Request): string | null {
  return trustedIpResolver(request);
}

export function preAdmissionInput(request: Request, category: RateCategory): RateLimitInput {
  const ip = getTrustedClientIp(request);
  return {
    category,
    actorId: null,
    ipHash: ip === null ? null : hashIp(ip),
    workspaceId: null,
  };
}

function decisionError(decision: RateDecision): RateLimitExceededError | null {
  if (decision.allowed) return null;
  return new RateLimitExceededError(Math.max(1, Math.floor(decision.retryAfterSeconds)));
}

/** Spend the deployment/category global + trusted-IP admission before expensive work. */
export async function assertPreAuthRateLimit(
  request: Request,
  category: RateCategory,
): Promise<void> {
  const error = decisionError(await consumeRateLimit(preAdmissionInput(request, category)));
  if (error) throw error;
}

/** Spend the current server-validated identity budget before business work. */
export async function assertActorRateLimit(
  category: RateCategory,
  identity: { userId: string; workspaceId: string | null },
): Promise<void> {
  if (RATE_BUDGETS[category].actor === null) {
    throw new RateLimitUnavailableError("This category has no identity budget");
  }
  const error = decisionError(
    await consumeRateLimit({
      category,
      actorId: identity.userId,
      ipHash: null,
      workspaceId: RATE_BUDGETS[category].actor !== null ? identity.workspaceId : null,
    }),
  );
  if (error) throw error;
}

const NO_STORE = "private, no-store, max-age=0";

function mergeVary(existing: string | null): string {
  if (!existing) return "Cookie";
  const values = existing
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!values.some((value) => value.toLowerCase() === "cookie")) values.push("Cookie");
  return values.join(", ");
}

function rateLimitHeaders(retryAfterSeconds: number, existingVary?: string | null): Headers {
  return new Headers({
    "content-type": "application/json",
    "cache-control": NO_STORE,
    vary: mergeVary(existingVary ?? null),
    "retry-after": String(Math.max(1, Math.floor(retryAfterSeconds))),
  });
}

/** Exact 429: no workspace-denied header, redirect or session clear. */
export function rateLimitedResponse(
  retryAfterSeconds: number,
  existingVary?: string | null,
): Response {
  return new Response(JSON.stringify({ error: "Too many requests", code: "rate_limited" }), {
    status: 429,
    headers: rateLimitHeaders(retryAfterSeconds, existingVary),
  });
}

/** Exact 503: counter/dependency failure, never a policy denial or a false success. */
export function rateLimitUnavailableResponse(existingVary?: string | null): Response {
  return new Response(
    JSON.stringify({ error: "Service unavailable", code: "rate_limit_unavailable" }),
    { status: 503, headers: rateLimitHeaders(1, existingVary) },
  );
}

/** Exact 503: the Mongo counter store itself is unreachable, named as a database outage. */
export function databaseUnavailableResponse(existingVary?: string | null): Response {
  return new Response(
    JSON.stringify({ error: "Database unavailable", code: "database_unavailable" }),
    { status: 503, headers: rateLimitHeaders(1, existingVary) },
  );
}

/** Map a thrown rate-limit error to its exact HTTPS response; null for unrelated errors. */
export function rateLimitResponseFor(
  error: unknown,
  existingVary?: string | null,
): Response | null {
  if (error instanceof RateLimitExceededError) {
    return rateLimitedResponse(error.retryAfterSeconds, existingVary);
  }
  if (error instanceof DatabaseUnavailableError) {
    return databaseUnavailableResponse(existingVary);
  }
  if (error instanceof RateLimitUnavailableError) {
    return rateLimitUnavailableResponse(existingVary);
  }
  return null;
}

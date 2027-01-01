// Trusted client attribution (#254).
//
// An audit/rate-limit client address is only ever taken from an assertion authenticated by this
// deployment's ingress. Public forwarding/assertion headers are attacker input.
//
// - `direct` (also unset/default): every forwarding/assertion header is ignored and the address
//   is `null` (one shared unknown bucket). A cryptographically valid supplied assertion is still
//   ignored.
// - `signed`: the ingress replay gate admits one request per assertion before Next runs; this
//   module independently re-validates HMAC, clock, deployment audience and target binding, but
//   never consumes the one-time nonce (rate and audit on the same request may call it twice).
//
// Invalid mode/key/audience is a configuration failure; it never downgrades to `direct`.
import fs from "node:fs";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import {
  INGRESS_HEADER,
  INGRESS_MAX_AGE_MS,
  INGRESS_SIGNATURE_HEADER,
  IngressAssertionError,
  IngressConfigurationError,
  canonicalizeTarget,
  decodeAssertion,
  normalizePrefix,
  verifyAssertion,
  verifySignature,
} from "./ingressProtocol.mjs";

export { INGRESS_HEADER, INGRESS_MAX_AGE_MS, INGRESS_SIGNATURE_HEADER };

/** A signed-mode request that is not authenticated by this deployment's ingress. */
export class TrustedIngressError extends Error {
  readonly status: 403 | 503;
  readonly code: string;
  constructor(status: 403 | 503, code: string, message: string) {
    super(message);
    this.name = "TrustedIngressError";
    this.status = status;
    this.code = code;
  }
}

type IngressMode = "direct" | "signed";

type RequestWithNextUrl = Request & {
  nextUrl?: { pathname?: unknown; search?: unknown };
};

function ingressMode(): IngressMode {
  const raw = process.env.LIVEMAID_INGRESS_MODE;
  if (raw === undefined || raw === "" || raw === "direct") return "direct";
  if (raw === "signed") return "signed";
  throw new IngressConfigurationError("LIVEMAID_INGRESS_MODE must be direct or signed");
}

function ingressPrefix(): string {
  return normalizePrefix(process.env.LIVEMAID_INGRESS_PREFIX ?? "");
}

function ingressAudience(): string {
  let deploymentId: string;
  try {
    deploymentId = getDeploymentId();
  } catch {
    throw new IngressConfigurationError("BASE_URL is not a canonical deployment URL");
  }
  const configured = process.env.LIVEMAID_INGRESS_AUDIENCE;
  if (typeof configured !== "string" || configured.length === 0) {
    throw new IngressConfigurationError("LIVEMAID_INGRESS_AUDIENCE is required in signed mode");
  }
  if (configured !== deploymentId) {
    throw new IngressConfigurationError("Ingress audience does not match this deployment");
  }
  return deploymentId;
}

interface CachedKey {
  path: string;
  mtimeMs: number;
  size: number;
  key: Buffer;
}

let cachedKey: CachedKey | null = null;

function ingressKey(): Buffer {
  const keyPath = process.env.LIVEMAID_INGRESS_KEY_FILE;
  if (typeof keyPath !== "string" || keyPath.length === 0) {
    throw new IngressConfigurationError("LIVEMAID_INGRESS_KEY_FILE is required in signed mode");
  }
  let stat;
  try {
    stat = fs.statSync(keyPath);
  } catch {
    throw new IngressConfigurationError("The ingress key file is missing or unreadable");
  }
  if (!stat.isFile() || stat.size !== 32) {
    throw new IngressConfigurationError("The ingress key must be exactly 32 bytes");
  }
  if (
    cachedKey &&
    cachedKey.path === keyPath &&
    cachedKey.mtimeMs === stat.mtimeMs &&
    cachedKey.size === stat.size
  ) {
    return cachedKey.key;
  }
  let key: Buffer;
  try {
    key = fs.readFileSync(keyPath);
  } catch {
    throw new IngressConfigurationError("The ingress key file is missing or unreadable");
  }
  if (key.length !== 32) {
    throw new IngressConfigurationError("The ingress key must be exactly 32 bytes");
  }
  cachedKey = { path: keyPath, mtimeMs: stat.mtimeMs, size: stat.size, key };
  return key;
}

/**
 * Startup/readiness hook for #252. Direct mode is always valid. Signed mode requires a readable
 * 32-byte key, a deployment audience and a well-formed prefix; a failure is thrown, never logged
 * as a downgrade.
 */
export function assertIngressConfiguration(): void {
  if (ingressMode() === "direct") return;
  ingressKey();
  ingressAudience();
  ingressPrefix();
}

/**
 * The original application-relative target, captured from `NextRequest.nextUrl` before base-path
 * or Auth.js rewrites. A generic `Request` has no trusted original target and yields `null`.
 */
function originalTarget(request: Request): string | null {
  const nextUrl = (request as RequestWithNextUrl).nextUrl;
  if (
    !nextUrl ||
    typeof nextUrl.pathname !== "string" ||
    typeof nextUrl.search !== "string" ||
    nextUrl.pathname.length === 0
  ) {
    return null;
  }
  return `${nextUrl.pathname}${nextUrl.search}`;
}

function verifiedIp(request: Request): string | null {
  const target = originalTarget(request);
  if (target === null) return null;
  const encoded = request.headers.get(INGRESS_HEADER);
  const signature = request.headers.get(INGRESS_SIGNATURE_HEADER);
  if (encoded === null || signature === null) return null;
  // Fetch/undici folds duplicate raw headers into a comma-separated value. No canonical
  // base64url assertion or signature can contain a comma, so this is a duplicate/injection.
  if (encoded.includes(",") || signature.includes(",")) return null;

  try {
    const canonical = canonicalizeTarget(target, "");
    const key = ingressKey();
    const audience = ingressAudience();
    const payload = verifyAssertion({
      encoded,
      signature,
      key,
      audience,
      nowMs: Date.now(),
      method: request.method.toUpperCase(),
      target: canonical.target,
    });
    return payload.ip;
  } catch (error) {
    if (error instanceof IngressConfigurationError) throw error;
    return null;
  }
}

/**
 * Nullable metadata API: the authenticated canonical client address, or `null` when the request
 * is unknown/untrusted. It validates cryptography and target binding but never consumes the
 * one-time nonce.
 */
export function getTrustedClientIp(request: Request): string | null {
  if (ingressMode() === "direct") return null;
  return verifiedIp(request);
}

function ingressError(error: unknown): TrustedIngressError {
  if (error instanceof IngressConfigurationError) {
    return new TrustedIngressError(503, "ingress_configuration_invalid", "Ingress unavailable");
  }
  return new TrustedIngressError(403, "ingress_assertion_invalid", "Invalid ingress assertion");
}

/**
 * Signed-mode admission guard. Missing/invalid authenticated original-target assertion => 403;
 * malformed key/config => 503. Direct mode ignores asserted addresses as specified.
 */
export function assertTrustedIngress(request: Request): void {
  if (ingressMode() === "direct") return;
  if (originalTarget(request) === null) throw ingressError(new IngressAssertionError());
  const encoded = request.headers.get(INGRESS_HEADER);
  const signature = request.headers.get(INGRESS_SIGNATURE_HEADER);
  if (encoded === null || signature === null) throw ingressError(new IngressAssertionError());
  try {
    const target = originalTarget(request) as string;
    const canonical = canonicalizeTarget(target, "");
    const payload = decodeAssertion(encoded);
    if (payload.method !== request.method.toUpperCase()) throw new IngressAssertionError();
    verifySignature(ingressKey(), encoded, signature);
    verifyAssertion({
      encoded,
      signature,
      key: ingressKey(),
      audience: ingressAudience(),
      nowMs: Date.now(),
      method: request.method.toUpperCase(),
      target: canonical.target,
    });
  } catch (error) {
    throw ingressError(error);
  }
}

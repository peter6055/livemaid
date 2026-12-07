/**
 * Application-level OIDC ID-token signature verification (#241).
 *
 * Auth.js' code-flow processing validates claims, state, PKCE and the nonce, but it does not call
 * oauth4webapi's application-level signature validator. The token arrives over TLS from the token
 * endpoint, yet a compromised/misrouted channel could still substitute it. Before #228 admission
 * we verify the signature with the configured issuer's published JWKS only and return the
 * signature-verified claims; callers must never take identity from a separately supplied profile.
 */
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { canonicalDiscoveryUrl, createDiscoveryFetch } from "./oidcDiscovery";
import type { OidcProfile } from "./oidcIdentity";

const ALGORITHMS = ["RS256"];
const CLOCK_TOLERANCE_SECONDS = 60;

/** Dependency/configuration failure: maps to 503 and no grant. */
export class OidcProtocolUnavailableError extends Error {
  readonly status = 503;
  readonly code = "OIDC_PROTOCOL_UNAVAILABLE";
  constructor(message = "OIDC protocol is unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OidcProtocolUnavailableError";
  }
}

/** Protocol-invalid token: denied before admission, never a dependency failure. */
export class OidcIdTokenInvalidError extends Error {
  readonly status = 400;
  readonly code = "oidc_id_token_invalid";
  constructor(message = "OIDC ID token is invalid", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OidcIdTokenInvalidError";
  }
}

type Discovery = {
  jwks_uri: string;
};

const discoveryFetches = new Map<string, typeof fetch>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function discoveryFetch(issuer: string): typeof fetch {
  let fetcher = discoveryFetches.get(issuer);
  if (!fetcher) {
    fetcher = createDiscoveryFetch(issuer);
    discoveryFetches.set(issuer, fetcher);
  }
  return fetcher;
}

function jwksFor(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksCache.get(jwksUri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri));
    jwksCache.set(jwksUri, jwks);
  }
  return jwks;
}

async function readDiscovery(issuer: string): Promise<Discovery> {
  const discoveryUrl = canonicalDiscoveryUrl(issuer);
  let response: Response;
  try {
    response = await discoveryFetch(issuer)(discoveryUrl);
  } catch (error) {
    throw new OidcProtocolUnavailableError("OIDC discovery is unreachable", { cause: error });
  }
  if (!response.ok) {
    throw new OidcProtocolUnavailableError("OIDC discovery is unavailable");
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new OidcProtocolUnavailableError("OIDC discovery is unreadable", { cause: error });
  }
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as Record<string, unknown>).jwks_uri !== "string"
  ) {
    throw new OidcProtocolUnavailableError("OIDC discovery has no JWKS endpoint");
  }
  return { jwks_uri: (body as Record<string, unknown>).jwks_uri as string };
}

const INVALID_ERRORS = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWSInvalid,
  errors.JWTInvalid,
  errors.JWKInvalid,
  errors.JWKSInvalid,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
  errors.JWSSignatureVerificationFailed,
];

function isInvalidToken(error: unknown): boolean {
  return INVALID_ERRORS.some((type) => error instanceof type);
}

function stringClaim(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Verify one ID token against the configured issuer/client and its published RS256 keys.
 * Unknown kid, bad signature, `alg:none`, wrong issuer/audience/azp and expired tokens are
 * protocol-invalid; unreachable discovery/JWKS is unavailable. Only the configured discovery
 * document supplies the key set, never token `jku`/`x5u`/`iss`.
 */
export async function verifyOidcIdToken(
  idToken: string,
  issuer: string,
  clientId: string,
): Promise<OidcProfile & { iss: string }> {
  if (typeof idToken !== "string" || idToken.length === 0) {
    throw new OidcIdTokenInvalidError("ID token is missing");
  }
  const discovery = await readDiscovery(issuer);

  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(idToken, jwksFor(discovery.jwks_uri), {
      issuer,
      audience: clientId,
      algorithms: ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch (error) {
    if (isInvalidToken(error)) {
      throw new OidcIdTokenInvalidError("ID token signature or claims are invalid", {
        cause: error,
      });
    }
    throw new OidcProtocolUnavailableError("OIDC signing keys are unavailable", { cause: error });
  }

  if (payload.iss !== issuer) throw new OidcIdTokenInvalidError("ID token issuer mismatch");
  if (payload.azp !== undefined && payload.azp !== clientId) {
    throw new OidcIdTokenInvalidError("ID token authorized party mismatch");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new OidcIdTokenInvalidError("ID token has no subject");
  }

  const profile: OidcProfile & { iss: string } = {
    sub: payload.sub,
    iss: issuer,
    email_verified: payload.email_verified,
  };
  const email = stringClaim(payload.email);
  const name = stringClaim(payload.name);
  const image = stringClaim(payload.picture);
  if (email !== undefined) profile.email = email;
  if (name !== undefined) profile.name = name;
  if (image !== undefined) profile.image = image;
  return profile;
}

// OIDC Back-Channel Logout (contract item 12). This is an authenticated server-to-server
// protocol endpoint: a bounded form `logout_token` is verified against the configured issuer's
// JWKS with an explicit algorithm allowlist, then a deterministic journal operation revokes the
// subject's app sessions. A unique issuer+jti ledger makes an acknowledged replay idempotent.
import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  getAccountsCollection,
  getAuthConfigurationCollection,
  getOidcLogoutEventsCollection,
  getUsersCollection,
} from "@/lib/db/collections";
import { getPreparedMutation } from "./mutationJournal";
import { withSecurityLock } from "./securityLock";
import { prepareSessionRevocation, runPreparedSessionRevocation } from "./sessionState";

const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";
const ISSUER_ID = "oidc-issuer";
const ISSUER_BOOTSTRAP_LOCK = "auth:bootstrap";
const FRESHNESS_SECONDS = 120;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const ALGORITHMS = ["RS256"];

/** Protocol-invalid token or unknown subject; caller answers 400. */
export class OidcLogoutInvalidError extends Error {
  readonly status = 400;
  readonly code = "oidc_logout_invalid";
  constructor(message = "Logout token is invalid") {
    super(message);
    this.name = "OidcLogoutInvalidError";
  }
}

/** Dependency/configuration failure; caller answers 503. */
export class OidcLogoutUnavailableError extends Error {
  readonly status = 503;
  readonly code = "oidc_logout_unavailable";
  constructor(message = "Logout is unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OidcLogoutUnavailableError";
  }
}

export type OidcLogoutEvent = {
  issuer: string;
  subject: string;
  jti: string;
  issuedAt: number;
};

type Discovery = { jwks_uri: string };

function validJwksUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      process.env.NODE_ENV !== "production" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

const discoveryCache = new Map<string, { value: Discovery; at: number }>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function configuredIssuer(): string {
  const issuer = process.env.AUTH_OIDC_ISSUER?.trim();
  if (!issuer) throw new OidcLogoutUnavailableError("OIDC issuer is not configured");
  return issuer;
}

function configuredClientId(): string {
  const clientId = process.env.AUTH_OIDC_CLIENT_ID?.trim();
  if (!clientId) throw new OidcLogoutUnavailableError("OIDC client id is not configured");
  return clientId;
}

async function readDiscovery(issuer: string): Promise<Discovery> {
  const cached = discoveryCache.get(issuer);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.value;
  let response: Response;
  try {
    response = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  } catch (error) {
    throw new OidcLogoutUnavailableError("OIDC discovery is unreachable", { cause: error });
  }
  if (!response.ok) {
    throw new OidcLogoutUnavailableError("OIDC discovery is unavailable");
  }
  const body = (await response.json()) as { jwks_uri?: unknown };
  if (typeof body.jwks_uri !== "string" || !body.jwks_uri) {
    throw new OidcLogoutUnavailableError("OIDC discovery has no jwks_uri");
  }
  if (!validJwksUri(body.jwks_uri)) {
    throw new OidcLogoutUnavailableError("OIDC discovery jwks_uri must use HTTPS");
  }
  const value = { jwks_uri: body.jwks_uri };
  discoveryCache.set(issuer, { value, at: Date.now() });
  return value;
}

function jwksFor(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksCache.get(jwksUri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri));
    jwksCache.set(jwksUri, jwks);
  }
  return jwks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function audienceMatches(aud: unknown, clientId: string): boolean {
  if (typeof aud === "string") return aud === clientId;
  if (Array.isArray(aud)) return aud.includes(clientId);
  return false;
}

/**
 * Validate the bounded logout token profile: configured issuer and client audience, explicit
 * RS256, 120s iat freshness, the backchannel-logout event, nonempty jti+sub and no nonce.
 * `sid`-only tokens are rejected because no OIDC session id mapping is stored for accounts;
 * subject resolution is provider-dependent on `sub` until that linkage exists.
 */
export async function verifyOidcLogoutToken(token: string): Promise<OidcLogoutEvent> {
  if (typeof token !== "string" || token.length === 0 || token.length > 16_384) {
    throw new OidcLogoutInvalidError("Logout token is missing or too large");
  }
  const issuer = configuredIssuer();
  const clientId = configuredClientId();
  const discovery = await readDiscovery(issuer);

  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(token, jwksFor(discovery.jwks_uri), {
      issuer,
      audience: clientId,
      algorithms: ALGORITHMS,
      clockTolerance: 60,
      maxTokenAge: FRESHNESS_SECONDS,
    });
    payload = verified.payload;
  } catch (error) {
    // A fetch/JWKS outage is unavailable; a cryptographic/claim rejection is a 400.
    if (error instanceof OidcLogoutUnavailableError) throw error;
    if (error instanceof TypeError) {
      throw new OidcLogoutUnavailableError("OIDC signing keys are unreachable", { cause: error });
    }
    throw new OidcLogoutInvalidError("Logout token signature or claims are invalid");
  }

  if (payload.iss !== issuer) throw new OidcLogoutInvalidError("Logout token issuer mismatch");
  if (!audienceMatches(payload.aud, clientId)) {
    throw new OidcLogoutInvalidError("Logout token audience mismatch");
  }
  const jti = payload.jti;
  if (typeof jti !== "string" || jti.length === 0) {
    throw new OidcLogoutInvalidError("Logout token has no jti");
  }
  const subject = payload.sub;
  if (typeof subject !== "string" || subject.length === 0) {
    // sid-only logout would require an OIDC session id to account mapping that is not stored.
    throw new OidcLogoutInvalidError(
      "Logout token has no subject; sid-only tokens are unsupported",
    );
  }
  if ("nonce" in payload) throw new OidcLogoutInvalidError("Logout token must not carry nonce");
  const events = payload.events;
  if (!isRecord(events) || !isRecord(events[BACKCHANNEL_EVENT])) {
    throw new OidcLogoutInvalidError("Logout token has no backchannel-logout event");
  }
  const issuedAt = payload.iat;
  const now = Math.floor(Date.now() / 1000);
  if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) {
    throw new OidcLogoutInvalidError("Logout token has no iat");
  }
  if (issuedAt > now + 60 || now - issuedAt > FRESHNESS_SECONDS) {
    throw new OidcLogoutInvalidError("Logout token is stale");
  }

  return { issuer, subject, jti, issuedAt };
}

function ledgerId(issuer: string, jti: string): string {
  return crypto.createHash("sha256").update(`${issuer}\0${jti}`).digest("hex");
}

function operationIdFor(issuer: string, jti: string): string {
  return crypto.createHash("sha256").update(`oidc-logout\0${issuer}\0${jti}`).digest("hex");
}

async function resolveUserId(event: OidcLogoutEvent): Promise<string> {
  const configs = await getAuthConfigurationCollection();
  const binding = await configs.findOne({ _id: ISSUER_ID });
  if (!binding || binding.issuer !== event.issuer) {
    throw new OidcLogoutInvalidError("Issuer binding does not match");
  }
  const accounts = await getAccountsCollection();
  const account = await accounts.findOne({ provider: "oidc", providerAccountId: event.subject });
  if (!account || !(account.userId instanceof ObjectId)) {
    throw new OidcLogoutInvalidError("Subject has no admitted account");
  }
  const users = await getUsersCollection();
  const user = await users.findOne({ _id: account.userId });
  if (!user) throw new OidcLogoutInvalidError("Subject user no longer exists");
  return user._id.toHexString();
}

async function revokeDeterministically(userId: string, operationId: string): Promise<void> {
  const existing = await getPreparedMutation(operationId);
  if (existing) {
    // A previously prepared/applied plan is rolled forward once; a pending outcome is 503.
    if (existing.recovery.backend !== "mongo") {
      throw new OidcLogoutUnavailableError("Logout plan is malformed");
    }
    await runPreparedSessionRevocation({ intent: existing.intent, plan: existing.recovery });
    return;
  }
  await withSecurityLock(ISSUER_BOOTSTRAP_LOCK, async (lock) => {
    const prepared = await prepareSessionRevocation(userId, operationId, "user.session_revoke");
    await lock.markWriteStarted();
    await runPreparedSessionRevocation(prepared);
  });
}

/**
 * Apply one verified notification. Only an applied ledger row is an idempotent 200; a pending
 * row reconciles its deterministic journal operation before acknowledgement.
 */
export async function applyOidcLogout(event: OidcLogoutEvent): Promise<void> {
  let userId: string;
  try {
    userId = await resolveUserId(event);
  } catch (error) {
    if (error instanceof OidcLogoutInvalidError) throw error;
    throw new OidcLogoutUnavailableError("Could not resolve the logout subject", { cause: error });
  }

  const _id = ledgerId(event.issuer, event.jti);
  const operationId = operationIdFor(event.issuer, event.jti);
  const expiresAt = new Date(Date.now() + RETENTION_MS);
  const events = await getOidcLogoutEventsCollection();

  let record;
  try {
    const inserted = await events.findOneAndUpdate(
      { _id },
      {
        $setOnInsert: {
          issuer: event.issuer,
          jti: event.jti,
          userId,
          operationId,
          expiresAt,
          outcome: "pending" as const,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    record = inserted;
  } catch (error) {
    throw new OidcLogoutUnavailableError("Could not record the logout event", { cause: error });
  }

  if (!record) throw new OidcLogoutUnavailableError("Could not record the logout event");
  if (record.userId !== userId) throw new OidcLogoutInvalidError("Replay subject mismatch");
  if (record.operationId !== operationId) {
    throw new OidcLogoutUnavailableError("Logout operation mismatch");
  }
  if (record.outcome === "applied") return;

  try {
    await revokeDeterministically(userId, operationId);
  } catch (error) {
    throw new OidcLogoutUnavailableError("Session revocation did not complete", { cause: error });
  }

  try {
    await events.updateOne({ _id, outcome: "pending" }, { $set: { outcome: "applied" } });
  } catch (error) {
    throw new OidcLogoutUnavailableError("Could not acknowledge the logout event", {
      cause: error,
    });
  }
}

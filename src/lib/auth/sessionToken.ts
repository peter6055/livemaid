// Salt-specific Auth.js session codec. Only the configured session-cookie salt gets the
// immutable-window encoding; every protocol cookie keeps the stock codec with its own salt
// and 900s sealing (those are handled by Auth.js itself, not by this module).
import crypto, { randomUUID } from "node:crypto";
import { base64url, calculateJwkThumbprint, EncryptJWT } from "jose";
import {
  decode as stockDecode,
  encode as stockEncode,
  type JWTDecodeParams,
  type JWTEncodeParams,
  type JWT,
} from "@auth/core/jwt";
import { getSessionCookieDescriptor } from "./sessionCookies";

const ALG = "dir";
const ENC = "A256CBC-HS512";
const DAY_IN_SECONDS = 24 * 60 * 60;

function isSecond(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSessionSalt(salt: string | undefined): boolean {
  return salt === getSessionCookieDescriptor().name;
}

async function encryptionKey(
  secret: string | string[] | undefined,
  salt: string,
): Promise<Uint8Array> {
  const keyMaterial = Array.isArray(secret) ? secret[0] : secret;
  if (!keyMaterial) throw new Error("Session codec requires a secret");
  const info = `Auth.js Generated Encryption Key (${salt})`;
  return new Uint8Array(crypto.hkdfSync("sha256", keyMaterial, salt, info, 64));
}

/**
 * Encode a session token without restarting the absolute window. The original startup time
 * stays `iat`, `exp` is clamped to the immutable deadline, and only a due (600s) renewal
 * rotates the issuance jti and the signed `sessionRenewedAt`.
 */
export async function encodeSessionToken<Payload = JWT>(
  params: JWTEncodeParams<Payload>,
): Promise<string> {
  const { salt, secret, token = {}, maxAge = DAY_IN_SECONDS } = params;
  // The session cookie is the only salt this codec customizes; any other salt gets stock.
  if (!salt || !isSessionSalt(salt)) return stockEncode(params);

  const claims = { ...(token as Record<string, unknown>) };
  const now = Math.floor(Date.now() / 1000);
  const startedAt = claims.sessionStartedAt;
  const expiresAt = claims.sessionExpiresAt;
  const renewedAt = claims.sessionRenewedAt;

  if (!isSecond(startedAt) || !isSecond(expiresAt) || !isSecond(renewedAt)) {
    // No signed immutable window (e.g. a protocol-shaped payload): keep stock semantics.
    return stockEncode(params);
  }

  claims.iat = startedAt;
  claims.exp = Math.min(expiresAt, now + maxAge);
  if (now - renewedAt >= 600 && now < expiresAt) {
    claims.sessionRenewedAt = now;
    claims.jti = randomUUID();
  }

  const key = await encryptionKey(secret, salt);
  const thumbprint = await calculateJwkThumbprint(
    { kty: "oct", k: base64url.encode(key) },
    `sha${key.byteLength << 3}` as "sha256" | "sha384" | "sha512",
  );
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: ALG, enc: ENC, kid: thumbprint })
    .encrypt(key);
}

/** Stock decode is functionally identical for our envelope; kept explicit for salt dispatch. */
export async function decodeSessionToken<Payload = JWT>(
  params: JWTDecodeParams,
): Promise<Payload | null> {
  return stockDecode<Payload>(params);
}

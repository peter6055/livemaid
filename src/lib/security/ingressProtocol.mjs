// Canonical LiveMaid ingress assertion protocol (#254).
//
// One parser is shared by the Node replay gate, the application verifier and the unit tests.
// The NGINX njs signer (deploy/ingress-sign.js) mirrors the canonicalisation rules because njs
// cannot load this Node module; the verifier always re-checks every byte, so a signer mismatch
// can only cause a rejection, never grant trust to a non-canonical value.
import crypto from "node:crypto";

export const INGRESS_VERSION = 1;
export const INGRESS_HEADER = "x-livemaid-ingress";
export const INGRESS_SIGNATURE_HEADER = "x-livemaid-ingress-signature";
export const INGRESS_CONTEXT = "livemaid-ingress-v1\n";
export const INGRESS_MAX_AGE_MS = 30_000;
export const INGRESS_NONCE_EXPIRY_MS = 120_000;
export const INGRESS_MAX_HEADER_BYTES = 512;
export const INGRESS_AUDIENCE_PATTERN = /^[0-9a-f]{16}$/;
export const INGRESS_NONCE_PATTERN = /^[0-9a-f]{32}$/;
export const INGRESS_HASH_PATTERN = /^[0-9a-f]{64}$/;
export const INGRESS_METHOD_PATTERN = /^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,15}$/;
export const INGRESS_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class IngressError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "IngressError";
    this.status = status;
    this.code = code;
  }
}

/** Syntactically invalid raw request target: gate answers 400 before any forwarding. */
export class IngressTargetError extends IngressError {
  constructor(message = "Invalid ingress target") {
    super(message, 400, "ingress_target_invalid");
    this.name = "IngressTargetError";
  }
}

/** Missing/duplicate/invalid assertion, or a valid signature bound to another request. */
export class IngressAssertionError extends IngressError {
  constructor(message = "Invalid ingress assertion") {
    super(message, 403, "ingress_assertion_invalid");
    this.name = "IngressAssertionError";
  }
}

/** Invalid deployment configuration (mode, key, audience, prefix). Never a fallback. */
export class IngressConfigurationError extends IngressError {
  constructor(message = "Ingress configuration is invalid") {
    super(message, 503, "ingress_configuration_invalid");
    this.name = "IngressConfigurationError";
  }
}

/** The one-time replay claim already exists. */
export class IngressReplayError extends IngressError {
  constructor(message = "Invalid ingress assertion") {
    super(message, 403, "ingress_assertion_replayed");
    this.name = "IngressReplayError";
  }
}

/** The replay ledger or another admission dependency cannot be persisted. */
export class IngressStoreError extends IngressError {
  constructor(message = "Ingress unavailable") {
    super(message, 503, "ingress_store_unavailable");
    this.name = "IngressStoreError";
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function strictIpv4(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  for (let index = 0; index < octets.length; index += 1) {
    const part = match[index + 1];
    if (octets[index] > 255) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
  }
  return octets;
}

function parseIpv6(value) {
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return null;
  if (value.includes(".")) {
    // An embedded IPv4 address is legal only as the final group.
    if (!/\.[0-9]{1,3}$/.test(value)) return null;
    const lastColon = value.lastIndexOf(":");
    if (lastColon === -1 || value.indexOf(".") < lastColon) return null;
  }
  if ((value.match(/::/g) ?? []).length > 1) return null;
  const compressed = value.includes("::");
  let head;
  let tail;
  if (compressed) {
    [head, tail] = value.split("::");
    head = head === "" ? [] : head.split(":");
    tail = tail === "" ? [] : tail.split(":");
  } else {
    head = value.split(":");
    tail = [];
  }

  const parsePart = (part) => {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(part)) {
      const ipv4 = strictIpv4(part);
      if (!ipv4) throw new IngressAssertionError();
      return [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) throw new IngressAssertionError();
    return [Number.parseInt(part, 16)];
  };
  const parseGroups = (parts) => {
    const groups = [];
    for (const part of parts) {
      if (part === "") throw new IngressAssertionError();
      groups.push(...parsePart(part));
    }
    return groups;
  };

  let groups;
  if (compressed) {
    const before = parseGroups(head);
    const after = parseGroups(tail);
    const missing = 8 - before.length - after.length;
    if (missing < 1) return null;
    groups = [...before, ...new Array(missing).fill(0), ...after];
  } else {
    groups = parseGroups(head);
    if (groups.length !== 8) return null;
  }
  return groups;
}

function formatIpv6(groups) {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  const hex = groups.map((group) => group.toString(16));
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < 8; start += 1) {
    if (hex[start] !== "0") continue;
    let end = start;
    while (end < 8 && hex[end] === "0") end += 1;
    const length = end - start;
    if (length > bestLength && length >= 2) {
      bestStart = start;
      bestLength = length;
    }
    start = end - 1;
  }
  if (bestStart === -1) return hex.join(":");
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLength).join(":");
  return `${left}::${right}`;
}

/**
 * Canonicalise an ingress peer address. Used by the signer/harness. The verifier only accepts
 * the exact canonical form produced here (`isCanonicalIp`), it never re-canonicalises a signed
 * value into a different identity.
 */
export function canonicalizePeerIp(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.trim() !== raw) {
    throw new IngressAssertionError();
  }
  if (raw.includes("%") || raw.startsWith("[") || raw.endsWith("]")) {
    throw new IngressAssertionError();
  }
  const ipv4 = strictIpv4(raw);
  if (ipv4) return ipv4.join(".");
  if (!raw.includes(":")) throw new IngressAssertionError();
  const groups = parseIpv6(raw);
  if (!groups) throw new IngressAssertionError();
  return formatIpv6(groups);
}

export function isCanonicalIp(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  const ipv4 = strictIpv4(value);
  if (ipv4) return ipv4.join(".") === value;
  if (!value.includes(":") || value.includes(".")) return false;
  try {
    return canonicalizePeerIp(value) === value;
  } catch {
    return false;
  }
}

function canonicalizePercentEscapes(value) {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "%") {
      out += char;
      continue;
    }
    const hex = value.slice(index + 1, index + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new IngressTargetError();
    out += `%${hex.toUpperCase()}`;
    index += 2;
  }
  return out;
}

function decodeAsciiPercentEscapes(segment) {
  return segment.replace(/%([0-9A-F]{2})/g, (_, hex) => {
    const code = Number.parseInt(hex, 16);
    return code < 0x80 ? String.fromCharCode(code) : `%${hex}`;
  });
}

export function normalizePrefix(prefix) {
  if (prefix === undefined || prefix === null || prefix === "") return "";
  if (
    typeof prefix !== "string" ||
    !prefix.startsWith("/") ||
    prefix.endsWith("/") ||
    prefix.includes("?") ||
    prefix.includes("#") ||
    prefix.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(prefix)
  ) {
    throw new IngressConfigurationError("Ingress prefix is invalid");
  }
  for (const segment of prefix.split("/")) {
    if (segment === "." || segment === "..") {
      throw new IngressConfigurationError("Ingress prefix is invalid");
    }
  }
  return prefix;
}

/**
 * Canonical application-relative target: trailing/repeated slashes and query order are preserved,
 * valid percent escapes are uppercased (never decoded or reserialised), and the configured prefix
 * is stripped exactly once on a segment boundary.
 */
export function canonicalizeTarget(raw, prefix = "") {
  const normalizedPrefix = normalizePrefix(prefix);
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) {
    throw new IngressTargetError();
  }
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("#") || raw.includes("\\")) {
    throw new IngressTargetError();
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new IngressTargetError();

  const queryIndex = raw.indexOf("?");
  let pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : raw.slice(queryIndex);
  pathname = canonicalizePercentEscapes(pathname);
  const canonicalSearch = canonicalizePercentEscapes(search);

  if (pathname.length === 0) throw new IngressTargetError();
  for (const segment of pathname.split("/")) {
    const decoded = decodeAsciiPercentEscapes(segment);
    if (decoded === "." || decoded === "..") throw new IngressTargetError();
  }

  if (normalizedPrefix) {
    if (pathname === normalizedPrefix) {
      pathname = "/";
    } else if (pathname.startsWith(`${normalizedPrefix}/`)) {
      pathname = pathname.slice(normalizedPrefix.length);
    } else {
      throw new IngressAssertionError();
    }
  }
  if (!pathname.startsWith("/")) throw new IngressTargetError();

  const target = pathname + canonicalSearch;
  return { pathname, search: canonicalSearch, target, targetHash: sha256Hex(target) };
}

export function deploymentAudience(baseUrl) {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    throw new IngressConfigurationError("BASE_URL must be set");
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new IngressConfigurationError("BASE_URL is not a valid absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new IngressConfigurationError("BASE_URL must use http or https");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new IngressConfigurationError("BASE_URL must be a canonical deployment URL");
  }
  const stripped = parsed.pathname.replace(/\/+$/, "");
  const pathname = stripped === "" ? "/" : stripped;
  return sha256Hex(`${parsed.origin}${pathname}`).slice(0, 16);
}

export function assertAudience(value) {
  if (typeof value !== "string" || !INGRESS_AUDIENCE_PATTERN.test(value)) {
    throw new IngressConfigurationError("Ingress audience is invalid");
  }
  return value;
}

function decodeBase64url(encoded) {
  if (typeof encoded !== "string" || encoded.length === 0) throw new IngressAssertionError();
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new IngressAssertionError();
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length === 0 || bytes.toString("base64url") !== encoded) {
    throw new IngressAssertionError();
  }
  return bytes;
}

/** Strict decode of the canonical 7-entry assertion payload. */
export function decodeAssertion(encoded) {
  if (Buffer.byteLength(encoded, "ascii") > INGRESS_MAX_HEADER_BYTES) {
    throw new IngressAssertionError();
  }
  const bytes = decodeBase64url(encoded);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new IngressAssertionError();
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new IngressAssertionError();
  }
  if (!Array.isArray(value) || value.length !== 7) throw new IngressAssertionError();
  if (JSON.stringify(value) !== text) throw new IngressAssertionError();
  const [version, audience, ip, issuedAtMs, method, targetHash, nonce] = value;
  if (version !== INGRESS_VERSION) throw new IngressAssertionError();
  if (typeof audience !== "string" || !INGRESS_AUDIENCE_PATTERN.test(audience)) {
    throw new IngressAssertionError();
  }
  if (!isCanonicalIp(ip)) throw new IngressAssertionError();
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) throw new IngressAssertionError();
  if (typeof method !== "string" || !INGRESS_METHOD_PATTERN.test(method)) {
    throw new IngressAssertionError();
  }
  if (typeof targetHash !== "string" || !INGRESS_HASH_PATTERN.test(targetHash)) {
    throw new IngressAssertionError();
  }
  if (typeof nonce !== "string" || !INGRESS_NONCE_PATTERN.test(nonce)) {
    throw new IngressAssertionError();
  }
  return { version, audience, ip, issuedAtMs, method, targetHash, nonce };
}

export function signEncoded(key, encoded) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new IngressConfigurationError("Ingress key must be exactly 32 bytes");
  }
  return crypto
    .createHmac("sha256", key)
    .update(INGRESS_CONTEXT + encoded, "ascii")
    .digest("base64url");
}

export function verifySignature(key, encoded, signature) {
  if (typeof signature !== "string" || !INGRESS_SIGNATURE_PATTERN.test(signature)) {
    throw new IngressAssertionError();
  }
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new IngressConfigurationError("Ingress key must be exactly 32 bytes");
  }
  const expected = Buffer.from(signEncoded(key, encoded), "base64url");
  const supplied = Buffer.from(signature, "base64url");
  if (supplied.length !== 32 || expected.length !== 32) throw new IngressAssertionError();
  if (!crypto.timingSafeEqual(supplied, expected)) throw new IngressAssertionError();
}

/** Sign one assertion. Used by the harness and tests; the production signer is njs. */
export function buildAssertion({
  key,
  audience,
  ip,
  issuedAtMs = Date.now(),
  method,
  target,
  prefix = "",
  nonce = crypto.randomBytes(16).toString("hex"),
}) {
  assertAudience(audience);
  const canonicalIp = canonicalizePeerIp(ip);
  const canonical = canonicalizeTarget(target, prefix);
  const payload = [
    INGRESS_VERSION,
    audience,
    canonicalIp,
    issuedAtMs,
    String(method).toUpperCase(),
    canonical.targetHash,
    nonce,
  ];
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (Buffer.byteLength(encoded, "ascii") > INGRESS_MAX_HEADER_BYTES) {
    throw new IngressAssertionError();
  }
  return {
    assertion: encoded,
    signature: signEncoded(key, encoded),
    payload,
    ip: canonicalIp,
    target: canonical.target,
    targetHash: canonical.targetHash,
    expiresAtMs: issuedAtMs + INGRESS_NONCE_EXPIRY_MS,
  };
}

/**
 * Verify one assertion. `target` is the already-canonical application-relative target; callers
 * that only have the raw external target pass `rawTarget` + `prefix` instead.
 */
export function verifyAssertion({
  encoded,
  signature,
  key,
  audience,
  nowMs = Date.now(),
  method,
  target,
  rawTarget,
  prefix = "",
}) {
  assertAudience(audience);
  verifySignature(key, encoded, signature);
  const payload = decodeAssertion(encoded);
  if (payload.audience !== audience) throw new IngressAssertionError();
  if (payload.method !== String(method).toUpperCase()) throw new IngressAssertionError();

  const canonicalTarget =
    typeof target === "string" && target.length > 0
      ? target
      : canonicalizeTarget(rawTarget, prefix).target;
  if (sha256Hex(canonicalTarget) !== payload.targetHash) throw new IngressAssertionError();

  const age = nowMs - payload.issuedAtMs;
  if (age < 0 || age > INGRESS_MAX_AGE_MS) throw new IngressAssertionError();
  return { ...payload, target: canonicalTarget };
}

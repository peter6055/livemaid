export const INGRESS_VERSION: 1;
export const INGRESS_HEADER: "x-livemaid-ingress";
export const INGRESS_SIGNATURE_HEADER: "x-livemaid-ingress-signature";
export const INGRESS_CONTEXT: "livemaid-ingress-v1\n";
export const INGRESS_MAX_AGE_MS: number;
export const INGRESS_NONCE_EXPIRY_MS: number;
export const INGRESS_MAX_HEADER_BYTES: number;
export const INGRESS_AUDIENCE_PATTERN: RegExp;
export const INGRESS_NONCE_PATTERN: RegExp;
export const INGRESS_HASH_PATTERN: RegExp;
export const INGRESS_METHOD_PATTERN: RegExp;
export const INGRESS_SIGNATURE_PATTERN: RegExp;

export class IngressError extends Error {
  readonly status: number;
  readonly code: string;
}
export class IngressTargetError extends IngressError {}
export class IngressAssertionError extends IngressError {}
export class IngressConfigurationError extends IngressError {}
export class IngressReplayError extends IngressError {}
export class IngressStoreError extends IngressError {}

export interface IngressPayload {
  version: 1;
  audience: string;
  ip: string;
  issuedAtMs: number;
  method: string;
  targetHash: string;
  nonce: string;
}

export interface CanonicalTarget {
  pathname: string;
  search: string;
  target: string;
  targetHash: string;
}

export interface BuiltAssertion {
  assertion: string;
  signature: string;
  payload: [1, string, string, number, string, string, string];
  ip: string;
  target: string;
  targetHash: string;
  expiresAtMs: number;
}

export function canonicalizePeerIp(raw: string): string;
export function isCanonicalIp(value: unknown): boolean;
export function normalizePrefix(prefix?: string): string;
export function canonicalizeTarget(raw: string, prefix?: string): CanonicalTarget;
export function deploymentAudience(baseUrl: string | undefined): string;
export function assertAudience(value: string): string;
export function decodeAssertion(encoded: string): IngressPayload;
export function signEncoded(key: Buffer, encoded: string): string;
export function verifySignature(key: Buffer, encoded: string, signature: string): void;
export function buildAssertion(input: {
  key: Buffer;
  audience: string;
  ip: string;
  issuedAtMs?: number;
  method: string;
  target: string;
  prefix?: string;
  nonce?: string;
}): BuiltAssertion;
export function verifyAssertion(input: {
  encoded: string;
  signature: string;
  key: Buffer;
  audience: string;
  nowMs?: number;
  method: string;
  target?: string;
  rawTarget?: string;
  prefix?: string;
}): IngressPayload & { target: string };

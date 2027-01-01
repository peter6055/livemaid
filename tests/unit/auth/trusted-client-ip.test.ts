import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  INGRESS_HEADER,
  INGRESS_SIGNATURE_HEADER,
  buildAssertion,
  deploymentAudience,
} from "@/lib/security/ingressProtocol.mjs";
import { hashIp } from "@/lib/auth/audit";
import { preAdmissionInput, setTrustedClientIpResolver } from "@/lib/security/rateLimitRequest";
import { sealFsPlan, withMutationMarker } from "@/lib/api/storageJournal";
import {
  assertIngressConfiguration,
  assertTrustedIngress,
  getTrustedClientIp,
  TrustedIngressError,
} from "@/lib/security/trustedClientIp";

const KEY = crypto.randomBytes(32);
const ROOT_BASE = "https://livemaid.example.test";
const SUB_BASE = "https://livemaid.example.test/livemaid";
const IPV4 = "203.0.113.9";
const IPV6 = "2001:db8::5";

let keyDir: string;
let keyPath: string;

function setSigned(base = ROOT_BASE, prefix = ""): string {
  process.env.BASE_URL = base;
  process.env.LIVEMAID_INGRESS_MODE = "signed";
  process.env.LIVEMAID_INGRESS_KEY_FILE = keyPath;
  process.env.LIVEMAID_INGRESS_AUDIENCE = deploymentAudience(base);
  process.env.LIVEMAID_INGRESS_PREFIX = prefix;
  return deploymentAudience(base);
}

function setDirect(): void {
  process.env.BASE_URL = ROOT_BASE;
  process.env.LIVEMAID_INGRESS_MODE = "direct";
  delete process.env.LIVEMAID_INGRESS_KEY_FILE;
  delete process.env.LIVEMAID_INGRESS_AUDIENCE;
  delete process.env.LIVEMAID_INGRESS_PREFIX;
}

function requestFor(
  target: string,
  options: {
    method?: string;
    assertion?: string;
    signature?: string;
    headers?: Record<string, string>;
  } = {},
): NextRequest {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.assertion !== undefined) headers[INGRESS_HEADER] = options.assertion;
  if (options.signature !== undefined) headers[INGRESS_SIGNATURE_HEADER] = options.signature;
  return new NextRequest(`https://app.test${target}`, {
    method: options.method ?? "POST",
    headers,
  });
}

function signedRequest(
  options: {
    base?: string;
    prefix?: string;
    target?: string;
    ip?: string;
    method?: string;
    issuedAtMs?: number;
    audience?: string;
    nonce?: string;
  } = {},
): NextRequest {
  const base = options.base ?? ROOT_BASE;
  const prefix = options.prefix ?? "";
  const target = options.target ?? "/api/diagrams?name=x";
  const audience = options.audience ?? deploymentAudience(base);
  const built = buildAssertion({
    key: KEY,
    audience,
    ip: options.ip ?? IPV4,
    issuedAtMs: options.issuedAtMs,
    method: options.method ?? "POST",
    target: `${prefix}${target}`,
    prefix,
    nonce: options.nonce,
  });
  return requestFor(target, {
    method: options.method ?? "POST",
    assertion: built.assertion,
    signature: built.signature,
  });
}

const ENV_KEYS = [
  "BASE_URL",
  "LIVEMAID_INGRESS_MODE",
  "LIVEMAID_INGRESS_KEY_FILE",
  "LIVEMAID_INGRESS_AUDIENCE",
  "LIVEMAID_INGRESS_PREFIX",
  "AUDIT_IP_PEPPER",
];

describe("trusted client IP", () => {
  beforeAll(() => {
    keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-trusted-ip-"));
    keyPath = path.join(keyDir, "ingress.key");
    fs.writeFileSync(keyPath, KEY, { mode: 0o600 });
  });

  beforeEach(() => {
    process.env.AUDIT_IP_PEPPER = "test-pepper";
    setTrustedClientIpResolver(getTrustedClientIp);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    setTrustedClientIpResolver(null);
  });

  afterAll(() => {
    fs.rmSync(keyDir, { recursive: true, force: true });
  });

  it("direct mode ignores every claimed address, even a valid assertion", () => {
    setDirect();
    const audience = deploymentAudience(ROOT_BASE);
    const built = buildAssertion({
      key: KEY,
      audience,
      ip: IPV4,
      method: "POST",
      target: "/api/diagrams",
    });
    const spoofed = requestFor("/api/diagrams", {
      assertion: built.assertion,
      signature: built.signature,
      headers: {
        "x-forwarded-for": "198.51.100.1, 10.0.0.1",
        "x-real-ip": "198.51.100.2",
        forwarded: "for=198.51.100.3",
        "true-client-ip": "198.51.100.4",
        "cf-connecting-ip": "198.51.100.5",
      },
    });
    expect(getTrustedClientIp(spoofed)).toBeNull();
    expect(() => assertTrustedIngress(spoofed)).not.toThrow();
    const headerless = requestFor("/api/diagrams");
    expect(getTrustedClientIp(headerless)).toBeNull();
    expect(() => assertTrustedIngress(headerless)).not.toThrow();
  });

  it("signed mode returns the exact canonical IPv4 and IPv6 address", () => {
    setSigned();
    expect(getTrustedClientIp(signedRequest({ ip: IPV4 }))).toBe(IPV4);
    expect(getTrustedClientIp(signedRequest({ ip: IPV6 }))).toBe(IPV6);
    expect(getTrustedClientIp(signedRequest({ ip: "::ffff:192.0.2.10" }))).toBe("192.0.2.10");
    // Repeated reads must not consume the gate's one-time nonce.
    const request = signedRequest({ nonce: "a".repeat(32) });
    expect(getTrustedClientIp(request)).toBe(IPV4);
    expect(getTrustedClientIp(request)).toBe(IPV4);
    expect(() => assertTrustedIngress(request)).not.toThrow();
  });

  it("accepts the app-relative target behind a configured base path", () => {
    setSigned(SUB_BASE, "/livemaid");
    const request = signedRequest({
      base: SUB_BASE,
      prefix: "/livemaid",
      target: "/api/x?b=2&a=1",
    });
    expect(getTrustedClientIp(request)).toBe(IPV4);
    expect(() => assertTrustedIngress(request)).not.toThrow();
  });

  it("returns null but refuses admission for tampered, expired and misbound assertions", () => {
    setSigned();
    const audience = deploymentAudience(ROOT_BASE);
    const now = Date.now();
    const assertionFor = (options: {
      method?: string;
      target?: string;
      audience?: string;
      issuedAtMs?: number;
    }) =>
      buildAssertion({
        key: KEY,
        audience: options.audience ?? audience,
        ip: IPV4,
        issuedAtMs: options.issuedAtMs,
        method: options.method ?? "POST",
        target: options.target ?? "/api/diagrams?name=x",
      });
    const attach = (target: string, method: string, built: ReturnType<typeof assertionFor>) =>
      requestFor(target, {
        method,
        assertion: built.assertion,
        signature: built.signature,
      });

    const cases: NextRequest[] = [
      attach("/api/diagrams?name=x", "POST", assertionFor({ audience: "0123456789abcdef" })),
      attach("/api/diagrams?name=x", "POST", assertionFor({ issuedAtMs: now - 30_001 })),
      attach("/api/diagrams?name=x", "POST", assertionFor({ issuedAtMs: now + 5_000 })),
      attach("/api/diagrams?name=x", "GET", assertionFor({ method: "POST" })),
      attach("/api/diagrams?name=other", "POST", assertionFor({ target: "/api/diagrams?name=x" })),
      requestFor("/api/diagrams?name=x", {
        assertion: "not-base64url!",
        signature: "a".repeat(43),
      }),
      requestFor("/api/diagrams?name=x"),
    ];
    for (const request of cases) {
      expect(getTrustedClientIp(request)).toBeNull();
      expect(() => assertTrustedIngress(request)).toThrow(TrustedIngressError);
    }
  });

  it("rejects a generic Request without the captured original target", () => {
    setSigned();
    const audience = deploymentAudience(ROOT_BASE);
    const built = buildAssertion({
      key: KEY,
      audience,
      ip: IPV4,
      method: "POST",
      target: "/api/diagrams",
    });
    const generic = new Request("https://app.test/api/diagrams", {
      method: "POST",
      headers: {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: built.signature,
      },
    });
    expect(getTrustedClientIp(generic)).toBeNull();
    expect(() => assertTrustedIngress(generic)).toThrow(TrustedIngressError);
  });

  it("fails configuration without downgrading to direct mode", () => {
    process.env.BASE_URL = ROOT_BASE;
    process.env.LIVEMAID_INGRESS_MODE = "sometimes";
    expect(() => assertIngressConfiguration()).toThrow(/mode/i);
    expect(() => getTrustedClientIp(requestFor("/api/x"))).toThrow(/mode/i);

    setSigned();
    fs.writeFileSync(keyPath, Buffer.alloc(31), { mode: 0o600 });
    expect(() => assertIngressConfiguration()).toThrow(/32 bytes/);
    expect(() => getTrustedClientIp(signedRequest())).toThrow(/32 bytes/);

    fs.writeFileSync(keyPath, KEY, { mode: 0o600 });
    process.env.LIVEMAID_INGRESS_AUDIENCE = "fedcba9876543210";
    expect(() => assertIngressConfiguration()).toThrow(/audience/i);

    setSigned();
    expect(() => assertIngressConfiguration()).not.toThrow();
  });

  it("feeds rate-limit attribution from the trusted address, not spoofed headers", () => {
    setDirect();
    const spoofA = requestFor("/api/diagrams", {
      headers: { "x-forwarded-for": "198.51.100.1" },
    });
    const spoofB = requestFor("/api/diagrams", {
      headers: { "x-forwarded-for": "198.51.100.2", "x-real-ip": "198.51.100.3" },
    });
    expect(preAdmissionInput(spoofA, "list").ipHash).toBeNull();
    expect(preAdmissionInput(spoofB, "list").ipHash).toBeNull();

    setSigned();
    const request = signedRequest({ ip: IPV4 });
    expect(preAdmissionInput(request, "list").ipHash).toBe(hashIp(IPV4));
    expect(preAdmissionInput(request, "list").ipHash).not.toBe(hashIp("198.51.100.1"));
  });

  it("seals direct-mode null and signed-mode trusted hash into the #255 storage plan", () => {
    const write = (operationId: string) => [
      {
        record: "diagram" as const,
        id: "diagram-1",
        before: null,
        after: withMutationMarker({ name: "diagram-1" }, 1, operationId),
      },
    ];
    const audit = (request: Request) => ({
      actorId: "user-1",
      workspaceId: "workspace-1",
      action: "diagram.create" as const,
      targetId: "diagram-1",
      request,
    });

    setDirect();
    const directRequest = requestFor("/api/diagrams", {
      headers: { "x-forwarded-for": "198.51.100.1", "x-real-ip": "198.51.100.2" },
    });
    const direct = sealFsPlan("op-direct-254", audit(directRequest), write("op-direct-254"));
    expect(direct.plan.audit.ipHash).toBeNull();

    setSigned();
    const signed = sealFsPlan(
      "op-signed-254",
      audit(signedRequest({ ip: IPV4 })),
      write("op-signed-254"),
    );
    expect(signed.plan.audit.ipHash).toBe(hashIp(IPV4));
    expect(signed.plan.audit.ipHash).not.toBe(hashIp("198.51.100.1"));
  });
});

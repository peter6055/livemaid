// Real signed-ingress acceptance (#254): HTTPS → NGINX njs signer → replay gate → production Next.
// No mocks and no skips; the global setup fails if Docker, TLS or Mongo are unavailable.
import { expect, test } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import {
  auditRowsFor,
  seedWorkspace,
  signSessionToken,
  type SeededWorkspace,
} from "./security-fixtures";
import { workspaceOwnerHeader } from "../../setup/owner-request";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { buildAssertion } from "../../../src/lib/security/ingressProtocol.mjs";

const ROOT = process.env.INGRESS_ROOT_URL!;
const SUB = process.env.INGRESS_SUB_URL!;
const ROOT_AUDIENCE = process.env.INGRESS_ROOT_AUDIENCE!;
const SUB_AUDIENCE = process.env.INGRESS_SUB_AUDIENCE!;
const KEY = fs.readFileSync(process.env.INGRESS_KEY_FILE!);
const ROOT_SOCKET = process.env.INGRESS_ROOT_SOCKET!;
const ROOT_SOCKET_B = process.env.INGRESS_ROOT_SOCKET_B!;
const SUB_SOCKET = process.env.INGRESS_SUB_SOCKET!;
const ROOT_COUNT = process.env.INGRESS_ROOT_COUNT_FILE!;
const SUB_COUNT = process.env.INGRESS_SUB_COUNT_FILE!;
const PEPPER = process.env.INGRESS_IP_PEPPER!;
const PEER = "127.0.0.1";

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpsRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        rejectUnauthorized: false,
        servername: "localhost",
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.setTimeout(30_000, () => request.destroy(new Error("timeout")));
    if (options.body) request.write(options.body);
    request.end();
  });
}

function gateRequest(
  socketPath: string,
  options: { path: string; method?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.setTimeout(30_000, () => request.destroy(new Error("timeout")));
    if (options.body) request.write(options.body);
    request.end();
  });
}

function upstreamCalls(file: string): number {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
}

async function cookieFor(baseUrl: string, seeded: SeededWorkspace): Promise<string> {
  const policy = getCookiePolicy(baseUrl);
  const token = await signSessionToken(seeded, baseUrl);
  return `${policy.sessionName}=${token}`;
}

function ownerFor(baseUrl: string, seeded: SeededWorkspace): Record<string, string> {
  return workspaceOwnerHeader(seeded.userId, seeded.workspaceId, getDeploymentId(baseUrl));
}

function jsonHeaders(baseUrl: string, cookie: string, owner: Record<string, string>) {
  return {
    cookie,
    origin: new URL(baseUrl).origin,
    "content-type": "application/json",
    ...owner,
  };
}

function peerHash(): string {
  return crypto.createHash("sha256").update(`${PEER}${PEPPER}`).digest("hex");
}

function signed(overrides: Partial<Parameters<typeof buildAssertion>[0]> = {}) {
  return buildAssertion({
    key: KEY,
    audience: ROOT_AUDIENCE,
    ip: PEER,
    method: "GET",
    target: "/api/client-owner",
    ...overrides,
  });
}

test.describe("real signed ingress", () => {
  test("root valid signed request is accepted and attributes the exact edge peer", async () => {
    const seeded = await seedWorkspace();
    const cookie = await cookieFor(ROOT, seeded);
    const before = upstreamCalls(ROOT_COUNT);

    const ownerResponse = await httpsRequest(`${ROOT}/api/client-owner`, {
      headers: { cookie },
    });
    expect(ownerResponse.status).toBe(200);

    const create = await httpsRequest(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: {
        ...jsonHeaders(ROOT, cookie, ownerFor(ROOT, seeded)),
        // Public attacker-controlled headers must never become attribution.
        "x-forwarded-for": "203.0.113.77, 10.0.0.1",
        "x-real-ip": "203.0.113.78",
        forwarded: "for=203.0.113.79",
        "cf-connecting-ip": "203.0.113.80",
        "true-client-ip": "203.0.113.81",
      },
      body: JSON.stringify({
        name: "ingress-root",
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      }),
    });
    expect(create.status).toBe(201);
    console.log(`ingress-root createStatus=${create.status} peer=${PEER}`);
    const { id } = JSON.parse(create.body) as { id: string };
    const rows = await auditRowsFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe(seeded.userId);
    expect(rows[0].workspaceId).toBe(seeded.workspaceId);
    expect(rows[0].ipHash).toBe(peerHash());
    expect(rows[0].ipHash).not.toBe(
      crypto.createHash("sha256").update(`203.0.113.77${PEPPER}`).digest("hex"),
    );
    expect(upstreamCalls(ROOT_COUNT)).toBeGreaterThan(before);
  });

  test("sub-path /livemaid valid signed request keeps the exact edge peer", async () => {
    const seeded = await seedWorkspace();
    const cookie = await cookieFor(SUB, seeded);
    const create = await httpsRequest(`${SUB}/api/diagrams`, {
      method: "POST",
      headers: jsonHeaders(SUB, cookie, ownerFor(SUB, seeded)),
      body: JSON.stringify({
        name: "ingress-sub",
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      }),
    });
    expect(create.status).toBe(201);
    const { id } = JSON.parse(create.body) as { id: string };
    const rows = await auditRowsFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].ipHash).toBe(peerHash());
  });

  test("tampered/expired/wrong-deployment/misbound assertions are rejected before upstream", async () => {
    const before = upstreamCalls(ROOT_COUNT);
    const now = Date.now();
    const valid = signed();
    const cases: Array<{
      name: string;
      assertion: string;
      signature: string;
      method: string;
      path: string;
    }> = [
      {
        name: "tampered-signature",
        assertion: valid.assertion,
        signature: `${valid.signature.slice(0, -1)}${valid.signature.endsWith("A") ? "B" : "A"}`,
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "expired",
        ...signed({ issuedAtMs: now - 30_001 }),
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "future",
        ...signed({ issuedAtMs: now + 5_000 }),
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "wrong-audience",
        ...signed({ audience: "0123456789abcdef" }),
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "wrong-deployment",
        ...signed({ audience: SUB_AUDIENCE }),
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "wrong-method",
        ...signed({ method: "POST" }),
        method: "GET",
        path: "/api/client-owner",
      },
      {
        name: "wrong-target",
        ...signed({ target: "/api/other" }),
        method: "GET",
        path: "/api/client-owner",
      },
    ];

    const statuses: number[] = [];
    for (const testCase of cases) {
      const response = await gateRequest(ROOT_SOCKET, {
        path: testCase.path,
        method: testCase.method,
        headers: {
          host: new URL(ROOT).host,
          "x-livemaid-ingress": testCase.assertion,
          "x-livemaid-ingress-signature": testCase.signature,
        },
      });
      statuses.push(response.status);
      expect(response.status, testCase.name).toBe(403);
    }
    const after = upstreamCalls(ROOT_COUNT);
    console.log(`ingress-negative statuses=${statuses.join(",")} upstreamDelta=${after - before}`);
    expect(after).toBe(before);
  });

  test("two gate workers sharing one ledger admit exactly one of the same assertion", async () => {
    const seeded = await seedWorkspace();
    const cookie = await cookieFor(ROOT, seeded);
    const built = buildAssertion({
      key: KEY,
      audience: ROOT_AUDIENCE,
      ip: PEER,
      method: "POST",
      target: "/api/diagrams",
    });
    const headers = {
      host: new URL(ROOT).host,
      ...jsonHeaders(ROOT, cookie, ownerFor(ROOT, seeded)),
      "x-livemaid-ingress": built.assertion,
      "x-livemaid-ingress-signature": built.signature,
    };
    const before = upstreamCalls(ROOT_COUNT);
    const send = (socketPath: string) =>
      gateRequest(socketPath, {
        path: "/api/diagrams",
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "ingress-replay",
          type: "flowchart",
          code: "flowchart TD\n A-->B",
        }),
      });
    const [first, second] = await Promise.all([send(ROOT_SOCKET), send(ROOT_SOCKET_B)]);
    const after = upstreamCalls(ROOT_COUNT);
    console.log(
      `ingress-replay statuses=${first.status},${second.status} upstreamDelta=${after - before}`,
    );
    expect([first.status, second.status].sort()).toEqual([201, 403]);
    expect(after).toBe(before + 1);
  });

  test("sub-path gate rejects a root assertion before upstream", async () => {
    const before = upstreamCalls(SUB_COUNT);
    const rootAssertion = signed({ target: "/livemaid/api/client-owner", prefix: "/livemaid" });
    const response = await gateRequest(SUB_SOCKET, {
      path: "/livemaid/api/client-owner",
      method: "GET",
      headers: {
        host: new URL(SUB).host,
        "x-livemaid-ingress": rootAssertion.assertion,
        "x-livemaid-ingress-signature": rootAssertion.signature,
      },
    });
    // Signed with the root audience; the sub gate must reject it.
    expect(response.status).toBe(403);
    expect(upstreamCalls(SUB_COUNT)).toBe(before);
  });
});

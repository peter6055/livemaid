import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  INGRESS_HEADER,
  INGRESS_SIGNATURE_HEADER,
  IngressAssertionError,
  IngressTargetError,
  buildAssertion,
  canonicalizePeerIp,
  canonicalizeTarget,
  decodeAssertion,
  deploymentAudience,
  isCanonicalIp,
  verifyAssertion,
} from "@/lib/security/ingressProtocol.mjs";

const KEY = crypto.randomBytes(32);
const OTHER_KEY = crypto.randomBytes(32);
const AUDIENCE = deploymentAudience("https://livemaid.example.test/livemaid");
const PREFIX = "/livemaid";

function signatureOf(assertion: string, key: Buffer): string {
  return crypto
    .createHmac("sha256", key)
    .update(`livemaid-ingress-v1\n${assertion}`, "ascii")
    .digest("base64url");
}

describe("ingress protocol canonicalisation", () => {
  it("normalizes IPv4 and IPv6 peers without trusting chains", () => {
    expect(canonicalizePeerIp("127.0.0.1")).toBe("127.0.0.1");
    expect(canonicalizePeerIp("::1")).toBe("::1");
    expect(canonicalizePeerIp("::")).toBe("::");
    expect(canonicalizePeerIp("2001:0db8:0000:0000:0000:ff00:0042:8329")).toBe(
      "2001:db8::ff00:42:8329",
    );
    expect(canonicalizePeerIp("2001:DB8::1")).toBe("2001:db8::1");
    expect(canonicalizePeerIp("::ffff:192.0.2.1")).toBe("192.0.2.1");
  });

  it("rejects noncanonical or ambiguous peer spellings", () => {
    for (const value of [
      "127.0.0.01",
      "256.0.0.1",
      "127.0.0.1:443",
      "[::1]",
      "fe80::1%eth0",
      "1::2::3",
      "127.0.0.1 ",
    ]) {
      expect(() => canonicalizePeerIp(value), value).toThrow(IngressAssertionError);
    }
    expect(isCanonicalIp("2001:db8::1")).toBe(true);
    expect(isCanonicalIp("2001:DB8::1")).toBe(false);
    expect(isCanonicalIp("::ffff:192.0.2.1")).toBe(false);
  });

  it("preserves the exact application-relative target and strips the prefix once", () => {
    const root = canonicalizeTarget("/a//b/?x=1&x=2&y=%2f", "");
    expect(root.target).toBe("/a//b/?x=1&x=2&y=%2F");
    const sub = canonicalizeTarget("/livemaid/api/diagrams?z=1&a=2", PREFIX);
    expect(sub.target).toBe("/api/diagrams?z=1&a=2");
    expect(canonicalizeTarget("/livemaid", PREFIX).target).toBe("/");
    expect(canonicalizeTarget("/livemaid/", PREFIX).target).toBe("/");
  });

  it("rejects malformed, ambiguous and absolute-form targets", () => {
    for (const value of [
      "https://evil.test/x",
      "//evil.test/x",
      "/a#fragment",
      "/a\\b",
      "/a/%zz",
      "/a/../b",
      "/a/%2e%2e/b",
      "/a/\u0000b",
    ]) {
      expect(() => canonicalizeTarget(value, ""), value).toThrow(IngressTargetError);
    }
    expect(() => canonicalizeTarget("/other/x", PREFIX)).toThrow(IngressAssertionError);
  });
});

describe("ingress assertions", () => {
  const target = "/api/diagrams?x=1&y=2";

  it("accepts 0/30000ms and rejects 30001ms/future timestamps", () => {
    const now = Date.now();
    const make = (issuedAtMs: number) =>
      buildAssertion({
        key: KEY,
        audience: AUDIENCE,
        ip: "203.0.113.9",
        issuedAtMs,
        method: "POST",
        target,
      });
    const check = (built: ReturnType<typeof make>) =>
      verifyAssertion({
        encoded: built.assertion,
        signature: built.signature,
        key: KEY,
        audience: AUDIENCE,
        nowMs: now,
        method: "POST",
        target,
      });
    expect(() => check(make(now))).not.toThrow();
    expect(() => check(make(now - 30_000))).not.toThrow();
    expect(() => check(make(now - 30_001))).toThrow(IngressAssertionError);
    expect(() => check(make(now + 1))).toThrow(IngressAssertionError);
  });

  it("binds the HMAC to secret, deployment, method and exact target", () => {
    const built = buildAssertion({
      key: KEY,
      audience: AUDIENCE,
      ip: "2001:db8::5",
      method: "POST",
      target,
    });
    const verify = (overrides: Record<string, unknown> = {}) =>
      verifyAssertion({
        encoded: built.assertion,
        signature: built.signature,
        key: KEY,
        audience: AUDIENCE,
        method: "POST",
        target,
        ...overrides,
      });
    expect(verify()).toMatchObject({ ip: "2001:db8::5", target });
    expect(() => verify({ key: OTHER_KEY })).toThrow(IngressAssertionError);
    expect(() => verify({ audience: "0123456789abcdef" })).toThrow(IngressAssertionError);
    expect(() => verify({ method: "GET" })).toThrow(IngressAssertionError);
    expect(() => verify({ target: "/api/diagrams?y=2&x=1" })).toThrow(IngressAssertionError);
    expect(() => verify({ signature: signatureOf(built.assertion + "x", KEY) })).toThrow(
      IngressAssertionError,
    );
    expect(decodeAssertion(built.assertion).ip).toBe("2001:db8::5");
  });

  it("rejects whitespace, padding, duplicate values and oversized payloads", () => {
    const built = buildAssertion({
      key: KEY,
      audience: AUDIENCE,
      ip: "198.51.100.7",
      method: "GET",
      target,
    });
    for (const encoded of [
      `${built.assertion} `,
      `${built.assertion}=`,
      `${built.assertion},${built.assertion}`,
      "a".repeat(700),
    ]) {
      expect(() => decodeAssertion(encoded), encoded.slice(0, 12)).toThrow(IngressAssertionError);
    }
  });
});

interface Upstream {
  port: number;
  count: () => number;
  close: () => Promise<void>;
}

async function startUpstream(): Promise<Upstream> {
  let count = 0;
  const server = http.createServer((req, res) => {
    count += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(201, {
        "content-type": "application/json",
        "set-cookie": ["a=1; Path=/; HttpOnly", "b=2; Path=/; HttpOnly"],
      });
      res.end(JSON.stringify({ path: req.url, method: req.method }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("upstream did not bind");
  return {
    port: address.port,
    count: () => count,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function waitForSocket(socketPath: string, child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setInterval(() => {
      if (fs.existsSync(socketPath)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`gate did not start: ${stderr}`));
      }
    }, 25);
  });
}

interface Gate {
  socketPath: string;
  process: ChildProcess;
  request: (options: {
    path: string;
    method?: string;
    headers?: Record<string, string> | string[];
    body?: string;
  }) => Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>;
  stop: () => Promise<void>;
}

async function startGate(options: {
  key?: Buffer;
  audience?: string;
  prefix?: string;
  replayDir: string;
  upstreamPort: number;
}): Promise<Gate> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-gate-"));
  const socketPath = path.join(dir, "gate.sock");
  const keyPath = path.join(dir, "key");
  fs.writeFileSync(keyPath, options.key ?? KEY, { mode: 0o600 });
  const child = spawn(process.execPath, [path.join(process.cwd(), "deploy/ingress-gate.mjs")], {
    env: {
      ...process.env,
      LIVEMAID_INGRESS_SOCKET: socketPath,
      LIVEMAID_INGRESS_UPSTREAM: `http://127.0.0.1:${options.upstreamPort}`,
      LIVEMAID_INGRESS_KEY_FILE: keyPath,
      LIVEMAID_INGRESS_REPLAY_DIR: options.replayDir,
      LIVEMAID_INGRESS_AUDIENCE: options.audience ?? AUDIENCE,
      LIVEMAID_INGRESS_PREFIX: options.prefix ?? PREFIX,
      BASE_URL: "https://livemaid.example.test/livemaid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForSocket(socketPath, child);
  return {
    socketPath,
    process: child,
    request: (requestOptions) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            socketPath,
            path: requestOptions.path,
            method: requestOptions.method ?? "GET",
            headers: requestOptions.headers ?? {},
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        if (requestOptions.body) req.write(requestOptions.body);
        req.end();
      }),
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      }),
  };
}

function rawSocketRequest(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.write(payload);
  });
}

describe("signed ingress replay gate", () => {
  let upstream: Upstream;
  let replayDir: string;
  let gate: Gate;

  beforeAll(async () => {
    upstream = await startUpstream();
    replayDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-replay-"));
    gate = await startGate({ replayDir, upstreamPort: upstream.port });
  }, 30_000);

  afterAll(async () => {
    await gate?.stop();
    await upstream?.close();
    fs.rmSync(replayDir, { recursive: true, force: true });
  });

  afterEach(() => {
    // Counts are asserted per test; nothing else is shared.
  });

  function signed(overrides: Partial<Parameters<typeof buildAssertion>[0]> = {}) {
    return buildAssertion({
      key: KEY,
      audience: AUDIENCE,
      ip: "203.0.113.9",
      method: "POST",
      target: `${PREFIX}/api/diagrams?name=x`,
      prefix: PREFIX,
      ...overrides,
    });
  }

  it("admits one fresh assertion and preserves status, cookies and body", async () => {
    const before = upstream.count();
    const built = signed();
    const response = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers: {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: built.signature,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(response.status).toBe(201);
    expect(upstream.count()).toBe(before + 1);
    expect(response.headers["set-cookie"]).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; HttpOnly",
    ]);
    expect(JSON.parse(response.body)).toEqual({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
    });
  });

  it("rejects a tampered HMAC before Next", async () => {
    const before = upstream.count();
    const built = signed();
    const response = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers: {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: signatureOf(`${built.assertion}x`, KEY),
      },
    });
    expect(response.status).toBe(403);
    expect(upstream.count()).toBe(before);
  });

  it("rejects expired, future, wrong-deployment, wrong-method and misbound targets", async () => {
    const before = upstream.count();
    const cases = [
      {
        built: signed({ issuedAtMs: Date.now() - 30_001 }),
        path: `${PREFIX}/api/diagrams?name=x`,
        method: "POST",
      },
      {
        built: signed({ issuedAtMs: Date.now() + 5_000 }),
        path: `${PREFIX}/api/diagrams?name=x`,
        method: "POST",
      },
      {
        built: signed({ audience: "0123456789abcdef" }),
        path: `${PREFIX}/api/diagrams?name=x`,
        method: "POST",
      },
      { built: signed(), path: `${PREFIX}/api/diagrams?name=x`, method: "GET" },
      { built: signed(), path: `${PREFIX}/api/diagrams?name=other`, method: "POST" },
      {
        built: signed({ target: `${PREFIX}/api/other` }),
        path: `${PREFIX}/api/diagrams?name=x`,
        method: "POST",
      },
    ];
    for (const testCase of cases) {
      const response = await gate.request({
        path: testCase.path,
        method: testCase.method,
        headers: {
          [INGRESS_HEADER]: testCase.built.assertion,
          [INGRESS_SIGNATURE_HEADER]: testCase.built.signature,
        },
      });
      expect(response.status).toBe(403);
    }
    expect(upstream.count()).toBe(before);
  });

  it("consumes each nonce once across sequential attempts", async () => {
    const before = upstream.count();
    const built = signed();
    const headers = {
      [INGRESS_HEADER]: built.assertion,
      [INGRESS_SIGNATURE_HEADER]: built.signature,
    };
    const first = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers,
    });
    const second = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers,
    });
    expect([first.status, second.status]).toEqual([201, 403]);
    expect(upstream.count()).toBe(before + 1);
  });

  it("consumes each nonce once across two gate workers sharing a ledger", async () => {
    const second = await startGate({ replayDir, upstreamPort: upstream.port });
    try {
      const before = upstream.count();
      const built = signed();
      const headers = {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: built.signature,
      };
      const send = (gateProcess: Gate) =>
        gateProcess.request({
          path: `${PREFIX}/api/diagrams?name=x`,
          method: "POST",
          headers,
        });
      const [first, raced] = await Promise.all([send(gate), send(second)]);
      expect([first.status, raced.status].sort()).toEqual([201, 403]);
      expect(upstream.count()).toBe(before + 1);
    } finally {
      await second.stop();
    }
  });

  it("rejects duplicate and missing assertion headers, and malformed targets", async () => {
    const before = upstream.count();
    const built = signed();
    const payload =
      `POST ${PREFIX}/api/diagrams?name=x HTTP/1.1\r\n` +
      `Host: localhost\r\n` +
      `${INGRESS_HEADER}: ${built.assertion}\r\n` +
      `${INGRESS_HEADER}: ${built.assertion}\r\n` +
      `${INGRESS_SIGNATURE_HEADER}: ${built.signature}\r\n` +
      `Content-Length: 0\r\nConnection: close\r\n\r\n`;
    expect(await rawSocketRequest(gate.socketPath, payload)).toContain(" 403 ");

    const missing = await gate.request({ path: `${PREFIX}/api/diagrams`, method: "POST" });
    expect(missing.status).toBe(403);

    const malformed = await gate.request({ path: `${PREFIX}/api/%zz`, method: "POST" });
    expect(malformed.status).toBe(400);

    const wrongPrefix = await gate.request({
      path: `/other/api/diagrams`,
      method: "POST",
      headers: {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: built.signature,
      },
    });
    expect(wrongPrefix.status).toBe(403);
    expect(upstream.count()).toBe(before);
  });

  it("fails closed with 503 when the ledger cannot persist, then recovers", async () => {
    const before = upstream.count();
    const saved = `${replayDir}.saved`;
    fs.renameSync(replayDir, saved);
    fs.writeFileSync(replayDir, "not a directory", { mode: 0o600 });
    const built = signed();
    const failed = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers: {
        [INGRESS_HEADER]: built.assertion,
        [INGRESS_SIGNATURE_HEADER]: built.signature,
      },
    });
    expect(failed.status).toBe(503);
    expect(upstream.count()).toBe(before);

    fs.rmSync(replayDir, { force: true });
    fs.renameSync(saved, replayDir);
    const fresh = signed();
    const recovered = await gate.request({
      path: `${PREFIX}/api/diagrams?name=x`,
      method: "POST",
      headers: {
        [INGRESS_HEADER]: fresh.assertion,
        [INGRESS_SIGNATURE_HEADER]: fresh.signature,
      },
    });
    expect(recovered.status).toBe(201);
    expect(upstream.count()).toBe(before + 1);
  });
});

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import {
  OidcLogoutInvalidError,
  OidcLogoutUnavailableError,
  verifyOidcLogoutToken,
} from "@/lib/auth/oidcLogout";

vi.mock("@/lib/security/rateLimit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/security/rateLimit")>();
  return {
    ...actual,
    consumeRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
  };
});

import { POST } from "@/app/api/auth/backchannel-logout/route";

const CLIENT_ID = "logout-client";
const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";

let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;
let issuerCounter = 0;
let jtiCounter = 0;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  publicJwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: "logout-key",
    alg: "RS256",
    use: "sig",
  };
});

function nextIssuer(label: string): string {
  issuerCounter += 1;
  return `https://${label}-${issuerCounter}.example.test`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function configure(issuer: string): void {
  vi.stubEnv("AUTH_OIDC_ISSUER", issuer);
  vi.stubEnv("AUTH_OIDC_CLIENT_ID", CLIENT_ID);
}

function installFetch(issuer: string, jwksUri = `${issuer}/jwks`) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return json({ issuer, jwks_uri: jwksUri });
    }
    if (url === jwksUri) return json({ keys: [publicJwk] });
    return json({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function logoutToken(issuer: string, claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  jtiCounter += 1;
  const payload: JWTPayload = {
    iss: issuer,
    aud: CLIENT_ID,
    sub: "subject-1",
    jti: `jti-${jtiCounter}`,
    iat: now,
    exp: now + 120,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...claims,
  };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "logout-key", typ: "JWT" })
    .sign(privateKey);
}

function formRequest(stream: ReadableStream<Uint8Array> | undefined): Request {
  return new Request("http://app.test/api/auth/backchannel-logout", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: stream,
    ...(stream ? { duplex: "half" } : {}),
  } as RequestInit);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("verifyOidcLogoutToken", () => {
  it("accepts a logout token with a subject and returns the event", async () => {
    const issuer = nextIssuer("sub");
    configure(issuer);
    installFetch(issuer);

    const event = await verifyOidcLogoutToken(await logoutToken(issuer));

    expect(event).toMatchObject({ issuer, subject: "subject-1", issuedAt: expect.any(Number) });
    expect(event.jti).toMatch(/^jti-/);
  });

  it("accepts a logout token carrying both subject and sid", async () => {
    const issuer = nextIssuer("sub-sid");
    configure(issuer);
    installFetch(issuer);

    const event = await verifyOidcLogoutToken(await logoutToken(issuer, { sid: "session-1" }));

    expect(event).toMatchObject({ issuer, subject: "subject-1" });
  });

  it("rejects a sid-only logout token with an explicit limitation", async () => {
    const issuer = nextIssuer("sid-only");
    configure(issuer);
    installFetch(issuer);

    const token = await logoutToken(issuer, { sub: undefined, sid: "session-1" });

    await expect(verifyOidcLogoutToken(token)).rejects.toMatchObject({
      name: OidcLogoutInvalidError.name,
      message: expect.stringContaining("sid-only"),
    });
  });

  it("rejects a logout token with neither subject nor sid", async () => {
    const issuer = nextIssuer("no-subject");
    configure(issuer);
    installFetch(issuer);

    const token = await logoutToken(issuer, { sub: undefined });

    await expect(verifyOidcLogoutToken(token)).rejects.toMatchObject({
      name: OidcLogoutInvalidError.name,
      message: expect.stringContaining("no subject"),
    });
  });

  it("rejects a plain-HTTP jwks_uri in production, even on loopback", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const issuer = nextIssuer("prod-http-jwks");
    configure(issuer);
    const fetchMock = installFetch(issuer, "http://localhost:8080/jwks");

    await expect(verifyOidcLogoutToken("not-a-jwt")).rejects.toMatchObject({
      name: OidcLogoutUnavailableError.name,
      message: expect.stringContaining("HTTPS"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts an HTTPS jwks_uri in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const issuer = nextIssuer("prod-https-jwks");
    configure(issuer);
    installFetch(issuer);

    const event = await verifyOidcLogoutToken(await logoutToken(issuer));

    expect(event).toMatchObject({ issuer, subject: "subject-1" });
  });

  it("accepts a plain-HTTP loopback jwks_uri outside production", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const issuer = nextIssuer("dev-loopback-jwks");
    configure(issuer);
    installFetch(issuer, "http://127.0.0.1:8080/jwks");

    const event = await verifyOidcLogoutToken(await logoutToken(issuer));

    expect(event).toMatchObject({ issuer, subject: "subject-1" });
  });

  it("rejects a plain-HTTP non-loopback jwks_uri outside production", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const issuer = nextIssuer("dev-remote-jwks");
    configure(issuer);
    installFetch(issuer, "http://idp.example.test/jwks");

    await expect(verifyOidcLogoutToken("not-a-jwt")).rejects.toMatchObject({
      name: OidcLogoutUnavailableError.name,
      message: expect.stringContaining("HTTPS"),
    });
  });
});

describe("backchannel logout route body bounds", () => {
  it("rejects a streamed body over the cap and cancels without consuming all chunks", async () => {
    const state = { produced: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.produced >= 100) {
          controller.close();
          return;
        }
        state.produced += 1;
        controller.enqueue(new Uint8Array(8 * 1024));
      },
      cancel() {
        state.cancelled = true;
      },
    });

    const response = await POST(formRequest(stream));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Logout token is too large" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.cancelled).toBe(true);
    expect(state.produced).toBeLessThanOrEqual(6);
  });

  it("counts multibyte form content in bytes, not UTF-16 code units", async () => {
    const body = `logout_token=${"é".repeat(8200)}`;
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(16 * 1024);
    expect(body.length).toBeLessThan(16 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });

    const response = await POST(formRequest(stream));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Logout token is too large" });
  });

  it("treats a missing body as an empty token rather than a body failure", async () => {
    const response = await POST(formRequest(undefined));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid logout token" });
  });
});

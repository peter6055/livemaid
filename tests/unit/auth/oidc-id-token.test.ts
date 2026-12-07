// ID-token signature verification (#241). Real JOSE keys and a real JWKS fetch stub: no mocked
// verification, so an unknown kid, bad signature or alg:none is actually rejected.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  OidcIdTokenInvalidError,
  OidcProtocolUnavailableError,
  verifyOidcIdToken,
} from "@/lib/auth/oidcIdToken";
import { canonicalDiscoveryUrl } from "@/lib/auth/oidcDiscovery";

const ISSUER = "https://id-token.example.test";
const CLIENT_ID = "id-token-client";

let counter = 0;
function nextIssuer(label: string): string {
  counter += 1;
  return `https://${label}-${counter}.example.test`;
}

let published: CryptoKey;
let unpublished: CryptoKey;
let publishedJwk: Record<string, unknown>;

beforeAll(async () => {
  const one = await generateKeyPair("RS256");
  const two = await generateKeyPair("RS256");
  published = one.privateKey;
  unpublished = two.privateKey;
  publishedJwk = {
    ...(await exportJWK(one.publicKey)),
    kid: "published-key",
    alg: "RS256",
    use: "sig",
  };
});

function metadata(issuer: string = ISSUER) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    jwks_uri: `${issuer}/jwks`,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function token(
  claims: Record<string, unknown> = {},
  options: {
    key?: CryptoKey;
    kid?: string;
    alg?: string;
    issuer?: string;
    extraHeader?: object;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: options.issuer ?? ISSUER,
    aud: CLIENT_ID,
    sub: "subject-1",
    email: "member@example.test",
    email_verified: true,
    name: "Member",
    picture: "https://example.test/avatar.png",
    iat: now,
    exp: now + 300,
    ...claims,
  };
  if (options.alg === "none") {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    return `${header}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.`;
  }
  return new SignJWT(payload)
    .setProtectedHeader({
      alg: "RS256",
      kid: options.kid ?? "published-key",
      typ: "JWT",
      ...options.extraHeader,
    })
    .sign(options.key ?? published);
}

describe("verifyOidcIdToken", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === canonicalDiscoveryUrl(ISSUER)) return json(metadata());
      if (url === `${ISSUER}/jwks`) return json({ keys: [publishedJwk] });
      return json({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the signature-verified profile claims", async () => {
    const verified = await verifyOidcIdToken(await token(), ISSUER, CLIENT_ID);
    expect(verified).toMatchObject({
      sub: "subject-1",
      iss: ISSUER,
      email: "member@example.test",
      email_verified: true,
      name: "Member",
      image: "https://example.test/avatar.png",
    });
  });

  it("trusts only the configured discovery JWKS, never token jku/x5u", async () => {
    const signed = await token({}, { extraHeader: { jku: "https://attacker.test/jwks" } });
    expect(await verifyOidcIdToken(signed, ISSUER, CLIENT_ID)).toMatchObject({
      sub: "subject-1",
    });
    expect(fetchMock).not.toHaveBeenCalledWith("https://attacker.test/jwks", expect.anything());
  });

  it("rejects an unknown kid", async () => {
    await expect(
      verifyOidcIdToken(await token({}, { kid: "not-published" }), ISSUER, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcIdTokenInvalidError);
  });

  it("rejects a token signed by an unpublished key under a published kid", async () => {
    await expect(
      verifyOidcIdToken(await token({}, { key: unpublished }), ISSUER, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcIdTokenInvalidError);
  });

  it("rejects alg:none", async () => {
    await expect(
      verifyOidcIdToken(await token({}, { alg: "none" }), ISSUER, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcIdTokenInvalidError);
  });

  it.each([
    { name: "issuer", claims: { iss: "https://wrong.example.test" } },
    { name: "audience", claims: { aud: "other-client" } },
    { name: "expiry", claims: { exp: Math.floor(Date.now() / 1000) - 120 } },
  ])("rejects a wrong $name claim", async ({ claims }) => {
    await expect(verifyOidcIdToken(await token(claims), ISSUER, CLIENT_ID)).rejects.toBeInstanceOf(
      OidcIdTokenInvalidError,
    );
  });

  it("rejects a mismatched authorized party", async () => {
    await expect(
      verifyOidcIdToken(await token({ azp: "other-client" }), ISSUER, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcIdTokenInvalidError);
  });

  it("reports an unreachable JWKS as a protocol-unavailable failure", async () => {
    const issuer = nextIssuer("jwks-outage");
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === canonicalDiscoveryUrl(issuer)) return json(metadata(issuer));
      throw new TypeError("network down");
    });
    await expect(
      verifyOidcIdToken(await token({}, { issuer }), issuer, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcProtocolUnavailableError);
  });

  it("reports an invalid discovery document as protocol-unavailable", async () => {
    const issuer = nextIssuer("invalid-discovery");
    fetchMock.mockImplementation(async () => json({ issuer }));
    await expect(
      verifyOidcIdToken(await token({}, { issuer }), issuer, CLIENT_ID),
    ).rejects.toBeInstanceOf(OidcProtocolUnavailableError);
  });
});

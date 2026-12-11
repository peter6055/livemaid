// Disposable local OIDC provider for the authorized auth/API security run (#227).
//
// Implements just enough of authorization-code + PKCE + refresh-less OIDC for the real
// Next app to complete a login: discovery, authorize, token, jwks, userinfo. Every
// request is recorded so a test can prove the app actually used the protocol instead
// of a seeded session token. A test-only /__control surface scripts profiles and
// token faults; it is never reachable from the app.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const CLIENT_ID = process.env.OIDC_CLIENT_ID || "livemaid-test-client";
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET || "livemaid-test-secret";

const DEFAULT_PROFILE = {
  sub: "fake-oidc-subject",
  email: "fake-oidc-user@example.test",
  email_verified: true,
  name: "Fake OIDC User",
};

const DEFAULT_FAULTS = {
  issuerMismatch: false,
  audienceMismatch: false,
  signWithSecondKey: false,
  unknownKid: false,
  badSignature: false,
  algNone: false,
  expiredSeconds: null,
  missingSub: false,
  missingEmail: false,
  nonStringEmail: false,
  nonceMissing: false,
  nonceMismatch: false,
  nonceOverride: null,
  // Keep authorization codes redeemable after the first exchange, so a test can
  // prove the app still refuses a replayed callback even with a permissive IdP.
  reuseCode: false,
  // Return the previous flow's ID token (old nonce) from the token endpoint.
  replayPreviousIdToken: false,
  discoveryStatus: null,
  discoveryBody: null,
  jwksStatus: null,
  // Respond 200 with the callback URL instead of redirecting. The browser stays on
  // the IdP, so the app's state/PKCE cookies stay unspent for tampering tests.
  holdAuthorize: false,
  // Simulate an IdP-side disable or an ended IdP session: no code is issued.
  authorizeError: null,
};

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("request body too large"));
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function main() {
  const key1 = await generateKeyPair("RS256");
  const key2 = await generateKeyPair("RS256");
  const unpublishedKey = await generateKeyPair("RS256");
  const jwk1 = {
    ...(await exportJWK(key1.publicKey)),
    kid: "fake-key-1",
    alg: "RS256",
    use: "sig",
  };
  const jwk2 = {
    ...(await exportJWK(key2.publicKey)),
    kid: "fake-key-2",
    alg: "RS256",
    use: "sig",
  };

  /** @type {Map<string, any>} */
  const codes = new Map();
  /** @type {Map<string, any>} */
  const accessTokens = new Map();
  const requests = [];
  let previousIdToken = null;

  const control = {
    nextProfile: { ...DEFAULT_PROFILE },
    profileQueue: [],
    faults: { ...DEFAULT_FAULTS },
  };

  let issuer = "";

  async function signIdToken(profile, nonce, faults = control.faults) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: faults.issuerMismatch ? "https://wrong-issuer.example.test" : issuer,
      aud: faults.audienceMismatch ? "other-client" : CLIENT_ID,
      iat: now,
      exp: now + (typeof faults.expiredSeconds === "number" ? faults.expiredSeconds : 300),
      name: profile.name,
      email_verified: profile.email_verified,
    };
    if (nonce && !faults.nonceMissing) claims.nonce = nonce;
    if (faults.nonceMismatch) claims.nonce = `wrong-${randomUUID()}`;
    if (typeof faults.nonceOverride === "string") claims.nonce = faults.nonceOverride;
    if (!faults.missingSub) claims.sub = profile.sub;
    if (!faults.missingEmail) {
      claims.email = faults.nonStringEmail ? 12345 : profile.email;
    }
    if (!claims.email) delete claims.email;

    if (faults.algNone) {
      return `${base64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64url(
        JSON.stringify(claims),
      )}.`;
    }

    const kid = faults.unknownKid
      ? "not-published-key"
      : faults.badSignature
        ? "fake-key-1"
        : faults.signWithSecondKey
          ? "fake-key-2"
          : "fake-key-1";
    const key =
      faults.unknownKid || faults.badSignature
        ? unpublishedKey.privateKey
        : faults.signWithSecondKey
          ? key2.privateKey
          : key1.privateKey;
    const signed = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
      .sign(key);
    console.log(`[fake-oidc] signed id_token kid=${kid}`);
    return signed;
  }

  function serveDiscovery(res) {
    const faults = control.faults;
    if (faults.discoveryStatus) {
      return json(
        res,
        faults.discoveryStatus,
        faults.discoveryBody ?? { error: "discovery failed" },
      );
    }
    return json(res, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      userinfo_endpoint: `${issuer}/userinfo`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["openid", "email", "profile"],
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: false,
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
  }

  function handleAuthorize(url, res) {
    const params = Object.fromEntries(url.searchParams);
    requests.push({ kind: "authorize", at: Date.now(), params });

    const fail = (reason) => json(res, 400, { error: "invalid_request", reason });
    if (params.client_id !== CLIENT_ID) return fail("client_id");
    if (params.response_type !== "code") return fail("response_type");
    if (!params.redirect_uri) return fail("redirect_uri");
    if (!params.state) return fail("state");
    if (control.faults.authorizeError) {
      const location = new URL(params.redirect_uri);
      location.searchParams.set("error", control.faults.authorizeError);
      location.searchParams.set("state", params.state);
      requests[requests.length - 1].redirect = location.toString();
      res.writeHead(302, { location: location.toString(), "cache-control": "no-store" });
      res.end();
      return;
    }
    if (!params.code_challenge) return fail("code_challenge");
    if (params.code_challenge_method !== "S256") return fail("code_challenge_method");

    const profile =
      control.profileQueue.length > 0 ? control.profileQueue.shift() : { ...control.nextProfile };
    const code = randomUUID();
    codes.set(code, {
      profile,
      nonce: params.nonce ?? null,
      codeChallenge: params.code_challenge,
      redirectUri: params.redirect_uri,
      clientId: params.client_id,
      used: false,
      createdAt: Date.now(),
      // Snapshot at authorization time so concurrent flows cannot bleed token faults.
      faults: { ...control.faults },
    });

    const location = new URL(params.redirect_uri);
    location.searchParams.set("code", code);
    location.searchParams.set("state", params.state);
    const log = requests[requests.length - 1];
    log.redirect = location.toString();
    log.profileEmail = profile.email;
    log.profileSub = profile.sub;
    if (control.faults.holdAuthorize) {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      res.end(`<!doctype html><p>authorized (held for test)</p>`);
      return;
    }
    res.writeHead(302, { location: location.toString(), "cache-control": "no-store" });
    res.end();
  }

  function clientCredentials(req, body) {
    const header = req.headers.authorization;
    if (header?.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      const index = decoded.indexOf(":");
      if (index >= 0) {
        return {
          id: decodeURIComponent(decoded.slice(0, index).replace(/\+/g, " ")),
          secret: decodeURIComponent(decoded.slice(index + 1).replace(/\+/g, " ")),
        };
      }
    }
    return { id: body.get("client_id"), secret: body.get("client_secret") };
  }

  async function handleToken(req, res) {
    const raw = await readBody(req);
    const body = new URLSearchParams(raw);
    const credentials = clientCredentials(req, body);
    requests.push({
      kind: "token",
      at: Date.now(),
      params: Object.fromEntries(body),
      authMethod: req.headers.authorization?.startsWith("Basic ")
        ? "client_secret_basic"
        : "client_secret_post",
    });

    const fail = (reason, status = 400) =>
      json(res, status, { error: "invalid_grant", error_description: reason });

    if (credentials.id !== CLIENT_ID || credentials.secret !== CLIENT_SECRET) {
      return json(res, 401, { error: "invalid_client" });
    }
    if (body.get("grant_type") !== "authorization_code") return fail("grant_type");

    const code = body.get("code");
    const entry = code ? codes.get(code) : undefined;
    if (!entry) return fail("unknown_code");
    if (entry.used && !control.faults.reuseCode) return fail("code_already_used");
    if (body.get("redirect_uri") && body.get("redirect_uri") !== entry.redirectUri) {
      return fail("redirect_uri_mismatch");
    }

    const verifier = body.get("code_verifier");
    if (!verifier) return fail("code_verifier_missing");
    const calculated = createHash("sha256").update(verifier).digest("base64url");
    if (calculated !== entry.codeChallenge) return fail("code_verifier_mismatch");

    entry.used = true;
    const accessToken = randomUUID();
    accessTokens.set(accessToken, entry.profile);
    let idToken;
    if (entry.faults.replayPreviousIdToken && previousIdToken) {
      // Replay the previous flow's token (old nonce) from fixture memory only.
      idToken = previousIdToken;
    } else {
      idToken = await signIdToken(entry.profile, entry.nonce, entry.faults);
      previousIdToken = idToken;
    }

    return json(res, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken,
      scope: "openid email profile",
    });
  }

  async function signLogoutToken({ sub, jti, fault = "" }) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: fault === "issuer" ? "https://wrong-issuer.example.test" : issuer,
      aud: fault === "audience" ? "other-client" : CLIENT_ID,
      iat: fault === "stale" ? now - 600 : now,
      exp: now + 120,
      jti,
      sub,
      events: fault === "event" ? {} : { "http://schemas.openid.net/event/backchannel-logout": {} },
    };
    if (fault === "nonce") claims.nonce = "should-not-be-here";
    const kid =
      fault === "signature"
        ? "not-published-key"
        : fault === "second-key"
          ? "fake-key-2"
          : "fake-key-1";
    const key =
      fault === "signature"
        ? unpublishedKey.privateKey
        : fault === "second-key"
          ? key2.privateKey
          : key1.privateKey;
    return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid, typ: "JWT" }).sign(key);
  }

  /** Test-only: a genuinely signed backchannel notification delivered to the app. */
  async function handleBackchannel(req, res) {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (typeof body.appUrl !== "string" || typeof body.sub !== "string") {
      return json(res, 400, { error: "appUrl and sub are required" });
    }
    const logoutToken = await signLogoutToken({
      sub: body.sub,
      jti: body.jti ?? randomUUID(),
      fault: body.fault ?? "",
    });
    requests.push({ kind: "backchannel", at: Date.now(), params: { sub: body.sub } });
    const response = await fetch(`${body.appUrl}/api/auth/backchannel-logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: logoutToken }),
    });
    return json(res, 200, { status: response.status, body: await response.text() });
  }

  async function handleControl(req, res) {
    if (req.method === "GET") {
      return json(res, 200, {
        nextProfile: control.nextProfile,
        profileQueue: control.profileQueue,
        faults: control.faults,
        codes: codes.size,
        requests: requests.length,
      });
    }
    const raw = await readBody(req);
    const patch = raw ? JSON.parse(raw) : {};
    control.nextProfile = patch.nextProfile ?? { ...DEFAULT_PROFILE };
    control.profileQueue = Array.isArray(patch.profileQueue) ? patch.profileQueue.slice() : [];
    control.faults = { ...DEFAULT_FAULTS };
    for (const key of Object.keys(DEFAULT_FAULTS)) {
      if (patch[key] !== undefined) control.faults[key] = patch[key];
    }
    if (patch.reset) {
      codes.clear();
      accessTokens.clear();
      requests.length = 0;
      previousIdToken = null;
    }
    return json(res, 200, { ok: true });
  }

  const tlsKeyPath = process.env.OIDC_IDP_TLS_KEY;
  const tlsCertPath = process.env.OIDC_IDP_TLS_CERT;
  const secure = Boolean(tlsKeyPath && tlsCertPath);

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      console.log(`[fake-oidc] ${req.method} ${url.pathname}`);
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        requests.push({ kind: "discovery", at: Date.now(), method: "GET", path: url.pathname });
        return serveDiscovery(res);
      }
      if (req.method === "GET" && url.pathname === "/jwks") {
        requests.push({ kind: "jwks", at: Date.now(), params: {} });
        if (control.faults.jwksStatus) {
          return json(res, control.faults.jwksStatus, { error: "jwks unavailable" });
        }
        return json(res, 200, { keys: [jwk1, jwk2] });
      }
      if (req.method === "GET" && url.pathname === "/authorize") {
        return handleAuthorize(url, res);
      }
      if (req.method === "POST" && url.pathname === "/token") {
        return handleToken(req, res);
      }
      if (req.method === "GET" && url.pathname === "/userinfo") {
        const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const profile = accessTokens.get(token);
        if (!profile) return json(res, 401, { error: "invalid_token" });
        return json(res, 200, {
          sub: profile.sub,
          email: profile.email,
          email_verified: profile.email_verified,
          name: profile.name,
        });
      }
      if (url.pathname === "/__control") {
        return handleControl(req, res);
      }
      if (req.method === "POST" && url.pathname === "/__backchannel") {
        return handleBackchannel(req, res);
      }
      if (req.method === "GET" && url.pathname === "/__requests") {
        return json(res, 200, { requests });
      }
      return json(res, 404, { error: "not_found" });
    } catch (error) {
      console.error("[fake-oidc] fixture error", error);
      return json(res, 500, { error: "fixture_error", message: "internal_error" });
    }
  };

  const server = secure
    ? createSecureServer(
        { key: readFileSync(tlsKeyPath), cert: readFileSync(tlsCertPath) },
        handler,
      )
    : createServer(handler);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake IdP did not bind a port");
  issuer = `${secure ? "https" : "http"}://127.0.0.1:${address.port}`;
  console.log(`[fake-oidc] listening on ${issuer}`);
  console.log(`[fake-oidc] client_id=${CLIENT_ID}`);

  return {
    issuer,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const idp = await main();
export const fakeOidc = idp;

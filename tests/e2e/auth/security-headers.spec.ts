// Browser-security headers and nonce policy for the real production deployments
// (root and `/livemaid` prefix). Runs through the deployment HTTPS harness; the
// in-process proxy mirrors deploy/nginx.conf.template's pass-through semantics.
import { expect, test, type APIRequestContext } from "@playwright/test";

const ROOT = process.env.DEPLOY_ROOT_URL!;
const SUB = process.env.DEPLOY_SUB_URL!;

const COMMON = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "strict-transport-security": "max-age=31536000",
};

function headerMap(response: import("@playwright/test").APIResponse): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const { name, value } of response.headersArray()) {
    (map[name.toLowerCase()] ??= []).push(value);
  }
  return map;
}

async function probe(
  request: APIRequestContext,
  url: string,
  headers: Record<string, string> = {},
) {
  const response = await request.get(url, {
    headers,
    maxRedirects: 0,
    failOnStatusCode: false,
  });
  return { status: response.status(), headers: headerMap(response) };
}

function expectCommon(actual: Record<string, string[]>, where: string) {
  for (const [name, value] of Object.entries(COMMON)) {
    expect(actual[name]?.[0], `${where}: ${name}`).toBe(value);
  }
  const csp = actual["content-security-policy"] ?? [];
  expect(csp.length, `${where}: one CSP header`).toBe(1);
  expect(csp[0], `${where}: frame-ancestors`).toContain("frame-ancestors 'none'");
  expect(csp[0], `${where}: object-src`).toContain("object-src 'none'");
  expect(csp[0], `${where}: base-uri`).toContain("base-uri 'none'");
  expect(csp[0], `${where}: form-action`).toContain("form-action 'self'");
  expect(csp[0], `${where}: no wildcard CDN`).not.toContain("*.sentry.io");
  expect(csp[0], `${where}: no script unsafe-inline`).not.toContain(
    "script-src 'self' 'unsafe-inline'",
  );
}

function cspNonce(csp: string): string {
  const match = csp.match(/script-src[^;]*'nonce-([^']+)'/);
  if (!match) throw new Error(`no nonce in CSP: ${csp}`);
  return match[1];
}

for (const [label, base] of [
  ["root", ROOT],
  ["prefix", SUB],
] as const) {
  test(`security headers cover success, redirects, failures and dotted routes (${label})`, async ({
    request,
  }) => {
    const outcomes = await Promise.all([
      probe(request, `${base}/`),
      probe(request, `${base}/login`),
      probe(request, `${base}/health`),
      probe(request, `${base}/api/auth/session`),
      probe(request, `${base}/this-page-does-not-exist`),
      probe(request, `${base}/renderer/mermaid.html`),
    ]);
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 200 && index === 5) continue; // renderer has its own policy
      expectCommon(outcome.headers, `${label} #${index} (${outcome.status})`);
    }

    // Spoofed inbound nonce/CSP is overwritten, and a fresh nonce is issued per request.
    const first = await probe(request, `${base}/login`, {
      "x-nonce": "attacker-controlled",
      "content-security-policy": "default-src *",
    });
    const second = await probe(request, `${base}/login`);
    const firstNonce = cspNonce(first.headers["content-security-policy"][0]);
    const secondNonce = cspNonce(second.headers["content-security-policy"][0]);
    expect(firstNonce).not.toBe("attacker-controlled");
    expect(firstNonce).not.toBe(secondNonce);
    expect(first.headers["content-security-policy"][0]).not.toContain("default-src *");
  });

  test(`exact renderer asset is the only framable 200 (${label})`, async ({ request }) => {
    const exact = await probe(request, `${base}/renderer/mermaid.html`);
    expect(exact.status).toBe(200);
    expect(exact.headers["x-frame-options"], "renderer has no XFO").toBeUndefined();
    const rendererCsp = exact.headers["content-security-policy"]?.[0] ?? "";
    expect(rendererCsp).toContain("default-src 'none'");
    expect(rendererCsp).toContain("frame-ancestors 'self'");
    expect(rendererCsp).toContain("sandbox allow-scripts");
    expect(rendererCsp).toContain("'sha256-");

    // Variants that reach Next routing get the catch-all denial framing. The
    // exact-suffix request is a filesystem error in the standalone build and is
    // framed by the deployment ingress fallback (mirrored by the proxy harness);
    // none of them may ever carry the framable renderer policy.
    for (const variant of [
      `${base}/RENDERER/MERMAID.HTML`,
      `${base}/renderer/mermaid.htm`,
      `${base}/renderer/mermaid.html/extra`,
    ]) {
      const denied = await probe(request, variant);
      expect(denied.headers["x-frame-options"], variant).toEqual(["DENY"]);
      expect(denied.headers["content-security-policy"], `${variant}: one CSP`).toHaveLength(1);
      const deniedCsp = denied.headers["content-security-policy"][0];
      expect(deniedCsp, variant).toContain("frame-ancestors 'none'");
      expect(deniedCsp, variant).not.toContain("frame-ancestors 'self'");
      expect(deniedCsp, variant).not.toContain("sandbox");
    }
  });

  test(`nonce policy blocks injected content while the trusted bootstrap runs (${label})`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as { __violations: string[] }).__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        (window as unknown as { __violations: string[] }).__violations.push(
          event.violatedDirective,
        );
      });
    });
    const response = await page.goto(`${base}/login`, { waitUntil: "networkidle" });
    const csp = response?.headers()["content-security-policy"] ?? "";
    const nonce = cspNonce(csp);

    // The nonced bootstrap executed and every nonced script matches the response policy.
    const state = await page.evaluate((documentNonce) => {
      const scripts = Array.from(document.querySelectorAll("script"));
      return {
        appBase: (window as unknown as { __APP_BASE__?: string }).__APP_BASE__,
        nonce: document.querySelector<HTMLScriptElement>("script#livemaid-bootstrap")?.nonce,
        allMatch: scripts.filter((script) => script.nonce).every((s) => s.nonce === documentNonce),
      };
    }, nonce);
    expect(state.appBase).toBeDefined();
    expect(state.nonce).toBe(nonce);
    expect(state.allMatch).toBe(true);

    // Evaluate-created external scripts are intentionally not a valid negative:
    // strict-dynamic trusts dynamic loading by trusted code. Attribute handlers,
    // javascript: URLs and unnonced style elements are genuine policy checks.
    const blocked = await page.evaluate(() => {
      const w = window as unknown as { __injected?: string };
      const handler = document.createElement("button");
      handler.setAttribute("onclick", 'window.__injected = "inline-handler"');
      document.body.appendChild(handler);
      handler.click();
      const handlerRan = w.__injected ?? null;
      w.__injected = undefined;

      const link = document.createElement("a");
      link.href = 'javascript:window.__injected = "javascript-url"';
      document.body.appendChild(link);
      link.click();
      const urlRan = w.__injected ?? null;

      const style = document.createElement("style");
      style.textContent = "body { outline: 7px dashed red; }";
      document.head.appendChild(style);

      return {
        handlerRan,
        urlRan,
        styled: getComputedStyle(document.body).outlineStyle === "dashed",
      };
    });
    // securitypolicyviolation is dispatched after the blocked operation; wait for
    // the three injected violations (handler, javascript: URL, style element).
    await page.waitForFunction(
      () => ((window as unknown as { __violations?: string[] }).__violations ?? []).length >= 3,
    );
    const violations = await page.evaluate(
      () => (window as unknown as { __violations: string[] }).__violations,
    );
    expect(blocked.handlerRan).toBeNull();
    expect(blocked.urlRan).toBeNull();
    expect(blocked.styled).toBe(false);
    expect(violations.length).toBeGreaterThanOrEqual(3);
  });
}

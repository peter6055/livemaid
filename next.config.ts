import path from "node:path";
import type { NextConfig } from "next";
import { API_VARY_COOKIE, PRIVATE_API_CACHE_CONTROL } from "./src/lib/security/apiCache";

// Next.js resolves `distDir` relative to the project root, so an absolute
// NEXT_TEST_DIST_DIR (as exported by the test-server scripts) must be
// normalized to a project-relative path or builds land in a nested
// `<root>/<root>/tmp/...` tree inside the repository.
const requestedDistDir = process.env.NEXT_TEST_DIST_DIR;

/** Pathname of BASE_URL, e.g. https://host/3434 -> /3434. Empty when unset/root. */
function basePathFromEnv(): string {
  const raw = (process.env.BASE_URL ?? "").trim();
  if (!raw) return "";
  try {
    const pathname = new URL(raw).pathname.replace(/\/$/, "");
    return pathname && pathname !== "/" ? pathname : "";
  } catch {
    return "";
  }
}

/** Canonical scheme from BASE_URL; never inferred from a request header. */
function configuredHttps(): boolean {
  const raw = (process.env.BASE_URL ?? "").trim();
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

// Nonce-less fallback for responses that do not pass through the proxy (static
// assets, framework 308s, ingress 502/504). Real documents get the policy from
// src/lib/security/headers.ts; the Next config loader cannot resolve app aliases,
// so this static value stays self-contained. It is the same in every environment.
function fallbackCsp(): string {
  const script = "'self' 'unsafe-eval'";
  return [
    "default-src 'self'",
    `script-src ${script}`,
    "script-src-attr 'none'",
    "style-src 'self'",
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

interface RendererBuildModule {
  ensureMermaidRendererArtifact: (options?: { force?: boolean }) => Promise<{
    hash: string;
    csp: string;
  }>;
}

async function buildConfig(): Promise<NextConfig> {
  // Build/serve the fixed renderer artifact and header hash from one source of
  // truth before Next returns its config. The generator is idempotent and
  // invalidates on source/lock/dependency/font changes.
  // A variable specifier keeps TypeScript from trying to type the .mjs helper.
  const rendererModulePath = "./scripts/build-mermaid-renderer.mjs";
  const rendererModule = (await import(rendererModulePath)) as RendererBuildModule;
  const renderer = await rendererModule.ensureMermaidRendererArtifact();

  const https = configuredHttps();
  const appHeaders: Array<{ key: string; value: string }> = [
    { key: "Content-Security-Policy", value: fallbackCsp() },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  ];
  if (https) {
    appHeaders.push({ key: "Strict-Transport-Security", value: "max-age=31536000" });
  }
  // The exact renderer asset keeps #245's own CSP and deliberately no
  // X-Frame-Options (the app embeds it). It still gets the non-framing common
  // headers. The catch-all below excludes only this exact lowercase path.
  const rendererHeaders = [
    { key: "Content-Security-Policy", value: renderer.csp },
    // Fixed URL reused across upgrades: revalidate (ETag keeps unchanged loads cheap) so a
    // warm cache never keeps running a year-old renderer after an upgrade.
    { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
    ...appHeaders.filter(
      (header) => header.key !== "Content-Security-Policy" && header.key !== "X-Frame-Options",
    ),
  ];
  const styleLoader = path.join(process.cwd(), "scripts", "csp-style-loader.cjs");
  // Match by full path condition rather than node_modules glob keys: Turbopack
  // rules resolve project-relative globs, and the loader must run on exactly
  // these four installed files (and nothing else).
  const styleFiles = [
    /node_modules\/monaco-editor\/esm\/vs\/base\/browser\/domStylesheets\.js$/,
    /node_modules\/monaco-editor\/esm\/vs\/base\/browser\/ui\/contextview\/contextview\.js$/,
    /node_modules\/sonner\/dist\/index\.mjs$/,
    /node_modules\/sonner\/dist\/index\.js$/,
  ];
  const browserStyleRules = styleFiles.map((pathPattern) => ({
    condition: { all: ["browser" as const, { path: pathPattern }] },
    loaders: [styleLoader],
  }));

  return {
    /* config options here */
    output: "standalone",
    // Bake the reverse-proxy prefix into Next so /_next and app routes work when
    // the proxy forwards /<prefix>/... intact (no strip). Requires rebuild when
    // BASE_URL's path changes.
    basePath: basePathFromEnv(),
    // Same normalized value as basePath, inlined for readiness so build/runtime path
    // disagreement is detected at the actual baked health path. Non-secret only.
    env: {
      LIVEMAID_BUILD_BASE_PATH: basePathFromEnv(),
    },
    // Use a unique distDir per test server so multiple Next.js dev servers can run
    // concurrently without conflicting on the same project directory.
    distDir: requestedDistDir
      ? path.relative(process.cwd(), path.resolve(requestedDistDir)) || ".next"
      : ".next",
    allowedDevOrigins: process.env.ALLOWED_DEV_ORIGINS
      ? process.env.ALLOWED_DEV_ORIGINS.split(",").map((s) => s.trim())
      : [],
    experimental: {
      agentUpgrade: "security",
      // Header/rewrite matching is case-insensitive by default, so a request to
      // /RENDERER/MERMAID.HTML (404) would inherit the renderer's frame exemption.
      // Only the exact lowercase asset may carry it; every variant stays denied.
      caseSensitiveRoutes: true,
      // The public origin comes from BASE_URL at runtime; server-action CSRF
      // checks trust the proxy via X-Forwarded-Host.
      serverActions: {
        allowedOrigins: process.env.ALLOWED_DEV_ORIGINS
          ? process.env.ALLOWED_DEV_ORIGINS.split(",").map((s) => s.trim())
          : undefined,
      },
    },
    turbopack: {
      root: process.cwd(),
      // The style transform imports the app helper from inside node_modules,
      // where tsconfig `@/` paths do not apply. One project alias keeps the
      // trusted helper single-sourced.
      resolveAlias: {
        "@livemaid/document-nonce": "./src/lib/security/clientNonce.ts",
      },
      // Exact-source, browser-only nonce injection for the two Monaco ESM style
      // factories and Sonner. The loader asserts the installed versions and the
      // single expected factory per file, so an upgrade fails the build instead of
      // silently shipping an unnonced style.
      rules: {
        "*": browserStyleRules,
      },
    },
    headers: async () => [
      {
        source: "/renderer/mermaid.html",
        headers: rendererHeaders,
      },
      {
        // Every other path, including uppercase renderer variants and suffixes,
        // gets the non-framing policy. The negative lookahead is case-sensitive, so
        // only the exact generated asset above is exempt.
        source: "/((?!renderer/mermaid[.]html$).*)",
        headers: appHeaders,
      },
      {
        // API outcomes that never reach the proxy/route wrapper (normalization
        // redirects, missing routes, generated OPTIONS 405/204 and framework 500)
        // still leave with the same private policy. Next prefixes basePath itself.
        source: "/api/:path*",
        headers: [
          { key: "Cache-Control", value: PRIVATE_API_CACHE_CONTROL },
          { key: "Vary", value: API_VARY_COOKIE },
        ],
      },
    ],
  };
}

export default buildConfig;

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "js-yaml";
import nextConfig from "../../../next.config";

const root = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");

interface HeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

async function loadResolvedConfig(baseUrl?: string) {
  const previous = process.env.BASE_URL;
  if (baseUrl === undefined) delete process.env.BASE_URL;
  else process.env.BASE_URL = baseUrl;
  try {
    const config = typeof nextConfig === "function" ? await nextConfig() : nextConfig;
    const headers = (await config.headers?.()) as HeaderRule[];
    return { config, headers };
  } finally {
    if (previous === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previous;
  }
}

function headerValue(rule: HeaderRule | undefined, key: string): string | undefined {
  return rule?.headers.find((entry) => entry.key.toLowerCase() === key.toLowerCase())?.value;
}

describe("Docker and Compose build/runtime contract", () => {
  it("keeps Compose MongoDB data and local env files out of git and the Docker build context", () => {
    // git check-ignore exits 0 only when the path is actually ignored.
    execFileSync("git", ["check-ignore", "-q", "mongo-data/WiredTiger.wt"], { cwd: root });
    execFileSync("git", ["check-ignore", "-q", "data/diagram.json"], { cwd: root });
    execFileSync("git", ["check-ignore", "-q", ".env"], { cwd: root });

    const dockerIgnoreLines = read(".dockerignore")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    for (const expected of [
      "node_modules",
      "data",
      "mongo-data",
      "docs/node_modules",
      "docs/build",
      ".env*",
      "!.env.example",
    ]) {
      expect(dockerIgnoreLines, `.dockerignore must list ${expected}`).toContain(expected);
    }
  });

  it("passes BASE_URL from .env/environment to both Compose build args and runtime env_file", () => {
    const compose = yaml.load(read("docker-compose.yml"), {
      schema: yaml.JSON_SCHEMA,
    }) as {
      services: Record<
        string,
        {
          build?: string | { context?: string; args?: Record<string, unknown> };
          env_file?: string | string[];
          volumes?: string[];
        }
      >;
    };
    const app = compose.services.livemaid;
    expect(app, "docker-compose.yml must define the livemaid service").toBeTruthy();
    expect(typeof app.build).toBe("object");
    const build = app.build as { args?: Record<string, unknown> };
    expect(String(build.args?.BASE_URL ?? "")).toMatch(/^\$\{BASE_URL(?::-[^}]*)?\}$/);

    const envFiles = Array.isArray(app.env_file) ? app.env_file : [app.env_file];
    expect(envFiles).toContain(".env");

    // Render with the real Compose CLI in a temp project whose only config is .env (no shell
    // BASE_URL, no host .env needed). Compose's interpolation must put .env's BASE_URL into
    // build.args while env_file supplies the same value at container runtime.
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-compose-test-"));
    try {
      fs.writeFileSync(path.join(tempProject, "docker-compose.yml"), read("docker-compose.yml"));
      fs.writeFileSync(
        path.join(tempProject, ".env"),
        "BASE_URL=https://acme.example.test/prefix\n",
      );
      const cleanEnv = { ...process.env };
      delete cleanEnv.BASE_URL;
      const rendered = JSON.parse(
        execFileSync(
          "docker",
          [
            "compose",
            "-f",
            path.join(tempProject, "docker-compose.yml"),
            "config",
            "--format",
            "json",
          ],
          { cwd: tempProject, env: cleanEnv, encoding: "utf8" },
        ),
      ) as { services: { livemaid: { build?: { args?: Record<string, string> } } } };
      expect(rendered.services.livemaid.build?.args?.BASE_URL).toBe(
        "https://acme.example.test/prefix",
      );
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it("serves the fixed renderer asset with its own CSP and revalidating cache headers", async () => {
    const { headers } = await loadResolvedConfig("https://acme.example.test");
    const renderer = headers.find((rule) => rule.source === "/renderer/mermaid.html");
    expect(renderer, "next.config.ts must define /renderer/mermaid.html headers").toBeTruthy();

    const cacheControl = headerValue(renderer, "Cache-Control") ?? "";
    // A fixed URL cached immutable keeps running an old renderer (and old bundled parser
    // policy) for a year after upgrade. It must revalidate against the origin instead.
    expect(cacheControl).not.toContain("immutable");
    expect(cacheControl).toMatch(/no-cache|max-age=0/);

    const csp = headerValue(renderer, "Content-Security-Policy") ?? "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toMatch(/script-src 'sha256-/);
    expect(headerValue(renderer, "X-Frame-Options")).toBeUndefined();
  }, 120_000);

  it("bakes basePath, build base-path env and HTTPS static headers from BASE_URL consistently", async () => {
    const rootHttps = await loadResolvedConfig("https://acme.example.test");
    expect(rootHttps.config.basePath ?? "").toBe("");
    expect(rootHttps.config.env?.LIVEMAID_BUILD_BASE_PATH).toBe("");
    expect(
      headerValue(
        rootHttps.headers.find((rule) => rule.source !== "/renderer/mermaid.html"),
        "Strict-Transport-Security",
      ),
    ).toBe("max-age=31536000");

    const subPath = await loadResolvedConfig("https://acme.example.test/livemaid/");
    expect(subPath.config.basePath).toBe("/livemaid");
    expect(subPath.config.env?.LIVEMAID_BUILD_BASE_PATH).toBe("/livemaid");

    // Prebuilt images build with BASE_URL unset and run at any root URL: both bake "".
    const prebuilt = await loadResolvedConfig(undefined);
    expect(prebuilt.config.basePath ?? "").toBe("");
    expect(prebuilt.config.env?.LIVEMAID_BUILD_BASE_PATH).toBe("");
  }, 120_000);
});

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

interface Component {
  type: string;
  "bom-ref": string;
  name: string;
  version?: string;
  purl?: string;
  hashes?: { alg: string; content: string }[];
  licenses?: { license: { id?: string; name?: string } }[];
  properties?: { name: string; value: string }[];
}

interface Report {
  bomFormat: string;
  specVersion: string;
  version: number;
  metadata: {
    timestamp: string;
    tools: { components: { type: string; name: string; version: string }[] };
    component: {
      type: string;
      "bom-ref": string;
      name: string;
      version: string;
    };
  };
  components: Component[];
  dependencies: { ref: string; dependsOn: string[] }[];
  vulnerabilities: {
    id: string;
    source?: { name: string; url?: string };
    ratings?: { severity: string }[];
    description?: string;
    affects?: { ref: string }[];
  }[];
}

interface Finding {
  kind: string;
  ghsa?: string;
  ghsas?: string[];
  package?: string;
  version?: string;
  severity?: string;
  path?: string;
  id?: string;
  ref?: string;
  summary?: string;
}

interface IncompleteEntry {
  kind: string;
  reason: string;
  path?: string;
  package?: string;
  target?: string;
}

interface CheckResult {
  exitCode: number;
  report: Report;
  findings: Finding[];
  incomplete: IncompleteEntry[];
  mode?: string;
}

interface SecurityModule {
  compareVersions: (left: string, right: string) => number;
  satisfiesRange: (version: string, range: string) => boolean;
  runSecurityCheck: (options: Record<string, unknown>) => Promise<CheckResult>;
}

interface RendererBuildModule {
  computeFingerprint: (root?: string) => string;
}

const security = (await import("../../setup/dependency-security.mjs")) as SecurityModule;
const { compareVersions, satisfiesRange, runSecurityCheck } = security;
const rendererBuild =
  (await import("../../../scripts/build-mermaid-renderer.mjs")) as RendererBuildModule;

const ROOT = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(ROOT, "tests/setup/dependency-security.mjs");
const VENDORED_NEXT_PATH = "node_modules/next/dist/compiled/cross-spawn/index.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-depsec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function writeFile(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
  writeFile(file, JSON.stringify(value));
}

interface LockPackage {
  version: string;
  license?: string;
  dev?: boolean;
  optional?: boolean;
  dependencies?: Record<string, string>;
}

interface LockFile {
  name: string;
  version: string;
  lockfileVersion: number;
  packages: Record<string, unknown>;
}

function baseFixture(root = tempDir()): { root: string; lock: LockFile } {
  const packages: Record<string, unknown> = {
    "": { name: "fixture-app", version: "1.2.3" },
  };
  writeJson(path.join(root, "package.json"), {
    name: "fixture-app",
    version: "1.2.3",
    private: true,
  });
  return {
    root,
    lock: { name: "fixture-app", version: "1.2.3", lockfileVersion: 3, packages },
  };
}

function addInstalled(
  root: string,
  lock: LockFile,
  name: string,
  version: string,
  options: {
    license?: string;
    dev?: boolean;
    lockVersion?: string;
    dependencies?: Record<string, string>;
  } = {},
): void {
  const key = `node_modules/${name}`;
  const license = options.license ?? "MIT";
  const entry: LockPackage = {
    version: options.lockVersion ?? version,
    license,
  };
  if (options.dev) entry.dev = true;
  if (options.dependencies) entry.dependencies = options.dependencies;
  lock.packages[key] = entry;
  writeJson(path.join(root, key, "package.json"), {
    name,
    version,
    license,
  });
}

function finalizeFixture(root: string, lock: LockFile): void {
  writeJson(path.join(root, "package-lock.json"), lock);
}

interface VendoredEntry {
  id: string;
  path: string;
  package: string;
  observedVersion: string;
  status: "vulnerable" | "verified";
  sha256: string;
  advisories: string[];
  evidence?: string;
}

function writeVendored(root: string, vendored: VendoredEntry[]): string {
  const file = path.join(root, ".test-vendored.json");
  writeJson(file, { schemaVersion: 1, generatedAt: "2027-01-01", vendored });
  return file;
}

function vendoredEntry(bytes: string, overrides: Partial<VendoredEntry> = {}): VendoredEntry {
  return {
    id: "next-cross-spawn",
    path: VENDORED_NEXT_PATH,
    package: "cross-spawn",
    observedVersion: "7.0.6",
    status: "vulnerable",
    sha256: sha256(bytes),
    advisories: ["GHSA-w3gc-668g-rf8f"],
    evidence: "fixture",
    ...overrides,
  };
}

describe("version and range evaluation", () => {
  it("orders prerelease versions before their release", () => {
    expect(compareVersions("4.0.0-rc.0", "4.0.0")).toBe(-1);
    expect(compareVersions("7.1.2", "7.1.1")).toBe(1);
    expect(compareVersions("7.1.1", "7.1.1")).toBe(0);
    expect(satisfiesRange("4.0.0-rc.0", ">= 4.0.0-rc.0, < 6.1.6")).toBe(true);
    expect(satisfiesRange("4.0.0", ">= 4.0.0-rc.0, < 6.1.6")).toBe(true);
    expect(satisfiesRange("6.1.6", ">= 4.0.0-rc.0, < 6.1.6")).toBe(false);
    expect(satisfiesRange("3.9.9", ">= 4.0.0-rc.0, < 6.1.6")).toBe(false);
  });

  it("enforces exact, inclusive, exclusive and wildcard boundaries", () => {
    expect(satisfiesRange("7.1.0", ">= 7.0.0, < 7.1.1")).toBe(true);
    expect(satisfiesRange("7.1.1", ">= 7.0.0, < 7.1.1")).toBe(false);
    expect(satisfiesRange("7.1.2", ">= 7.0.0, < 7.1.1")).toBe(false);
    expect(satisfiesRange("11.0.22", ">= 11.0.0, <= 11.0.22")).toBe(true);
    expect(satisfiesRange("11.0.23", ">= 11.0.0, <= 11.0.22")).toBe(false);
    expect(satisfiesRange("11.0.22", ">= 11.0.0, < 11.0.22")).toBe(false);
    expect(satisfiesRange("7.1.1", "= 7.1.1")).toBe(true);
    expect(satisfiesRange("7.1.1", "7.1.1")).toBe(true);
    expect(satisfiesRange("7.1.2", "7.1.1")).toBe(false);
    expect(satisfiesRange("9.9.9", "*")).toBe(true);
  });

  it("supports alternation and comma-separated clauses", () => {
    const wsRange = ">= 8.0.0, < 8.23.4 || >= 7.0.0, < 7.5.16";
    expect(satisfiesRange("8.21.0", wsRange)).toBe(true);
    expect(satisfiesRange("8.23.4", wsRange)).toBe(false);
    expect(satisfiesRange("7.5.15", wsRange)).toBe(true);
    expect(satisfiesRange("7.5.16", wsRange)).toBe(false);
    expect(satisfiesRange("6.9.9", wsRange)).toBe(false);
  });
});

describe("installed dependency check", () => {
  it("accepts patched boundary versions with verified manifests and hashes", async () => {
    const { root, lock } = baseFixture();
    lock.packages[""] = {
      name: "fixture-app",
      version: "1.2.3",
      dependencies: { "cross-spawn": "7.1.2" },
    };
    addInstalled(root, lock, "dep-helper", "1.0.0");
    const clean: [string, string][] = [
      ["cross-spawn", "7.1.2"],
      ["ws", "8.23.4"],
      ["zod", "4.6.7"],
      ["minimatch", "11.0.33"],
      ["glob", "15.0.21"],
      ["dompurify", "3.5.3"],
    ];
    for (const [name, version] of clean) {
      addInstalled(root, lock, name, version, {
        dependencies: name === "cross-spawn" ? { "dep-helper": "1.0.0" } : undefined,
      });
    }
    const vendorBytes = "verified vendored fixture bytes";
    const vendorPath = "vendor/verified/copy.js";
    writeFile(path.join(root, vendorPath), vendorBytes);
    const vendored = writeVendored(root, [
      {
        id: "verified-copy",
        path: vendorPath,
        package: "cross-spawn",
        observedVersion: "7.1.2",
        status: "verified",
        sha256: sha256(vendorBytes),
        advisories: [],
        evidence: "fixture",
      },
    ]);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(0);
    expect(result.findings).toEqual([]);
    expect(result.incomplete).toEqual([]);
    expect(result.report.bomFormat).toBe("CycloneDX");
    expect(result.report.specVersion).toBe("1.6");
    expect(result.report.version).toBe(1);
    expect(result.report.metadata.component).toMatchObject({
      type: "application",
      name: "fixture-app",
      version: "1.2.3",
    });
    expect(result.report.metadata.tools.components[0]).toMatchObject({ type: "application" });

    const crossSpawn = result.report.components.find((entry) => entry.name === "cross-spawn");
    expect(crossSpawn).toBeDefined();
    expect(crossSpawn?.purl).toBe("pkg:npm/cross-spawn@7.1.2");
    expect(crossSpawn?.hashes).toEqual([
      {
        alg: "SHA-256",
        content: sha256(fs.readFileSync(path.join(root, "node_modules/cross-spawn/package.json"))),
      },
    ]);
    expect(crossSpawn?.licenses).toEqual([{ license: { id: "MIT" } }]);
    expect(crossSpawn?.properties).toEqual(
      expect.arrayContaining([
        { name: "path", value: "node_modules/cross-spawn" },
        { name: "scope", value: "runtime" },
        { name: "evidence", value: "verified" },
      ]),
    );
    const verifiedVendored = result.report.components.find(
      (entry) => entry["bom-ref"] === "vendored:verified-copy",
    );
    expect(verifiedVendored?.properties).toEqual(
      expect.arrayContaining([
        { name: "path", value: vendorPath },
        { name: "evidence", value: "verified" },
      ]),
    );
    expect(
      result.report.dependencies.find((edge) => edge.ref === "root-application")?.dependsOn,
    ).toContain("node_modules/cross-spawn");
    expect(
      result.report.dependencies.find((edge) => edge.ref === "node_modules/cross-spawn")?.dependsOn,
    ).toContain("node_modules/dep-helper");
    expect(result.report.vulnerabilities).toEqual([]);
  });

  it("detects vulnerable versions for the key advisory packages", async () => {
    const { root, lock } = baseFixture();
    const vulnerable: [string, string, string][] = [
      ["cross-spawn", "7.0.6", "GHSA-w3gc-668g-rf8f"],
      ["ws", "8.21.0", "GHSA-8862-65x6-997w"],
      ["zod", "4.4.3", "GHSA-mrhx-c7xc-m3w5"],
      ["minimatch", "11.0.9", "GHSA-69rp-mmxg-f33g"],
      ["glob", "13.0.7", "GHSA-w4g8-mp59-hhc3"],
      ["dompurify", "3.4.17", "GHSA-qm7q-q8h9-jg8q"],
    ];
    for (const [name, version] of vulnerable) addInstalled(root, lock, name, version);
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(1);
    expect(result.incomplete).toEqual([]);
    for (const [name, version, ghsa] of vulnerable) {
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "advisory", package: name, version, ghsa }),
        ]),
      );
      const component = result.report.components.find((entry) => entry.name === name);
      expect(component?.properties).toEqual(
        expect.arrayContaining([{ name: "evidence", value: "vulnerable" }]),
      );
      const vulnerability = result.report.vulnerabilities.find((entry) => entry.id === ghsa);
      expect(vulnerability).toBeDefined();
      expect(vulnerability?.ratings?.[0]?.severity).toMatch(/^(critical|high|medium|low)$/);
      expect(vulnerability?.affects?.some((affect) => affect.ref === `node_modules/${name}`)).toBe(
        true,
      );
    }
  });

  it("detects vulnerabilities that exist only in the docs lockfile and node_modules", async () => {
    const { root, lock } = baseFixture();
    addInstalled(root, lock, "cross-spawn", "7.1.2");
    const docsRoot = path.join(root, "docs");
    writeJson(path.join(docsRoot, "package.json"), { name: "docs-app", version: "1.0.0" });
    const docsLock: LockFile = {
      name: "docs-app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: { "": { name: "docs-app", version: "1.0.0" } },
    };
    addInstalled(docsRoot, docsLock, "ws", "8.21.0");
    writeJson(path.join(docsRoot, "package-lock.json"), docsLock);
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(1);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "advisory",
          package: "ws",
          path: "docs/node_modules/ws",
          ghsa: "GHSA-8862-65x6-997w",
        }),
      ]),
    );
    const docsWs = result.report.components.find(
      (entry) => entry["bom-ref"] === "docs/node_modules/ws",
    );
    expect(docsWs?.purl).toBe("pkg:npm/ws@8.21.0");
    expect(docsWs?.properties).toEqual(
      expect.arrayContaining([{ name: "path", value: "docs/node_modules/ws" }]),
    );
  });

  it("reports vulnerable vendored Next.js bytes from the inventory", async () => {
    const { root, lock } = baseFixture();
    const bytes = "synthetic-vulnerable-next-copy";
    const advisories = ["GHSA-w3gc-668g-rf8f", "GHSA-m6qr-m48x-3xhh"];
    writeFile(path.join(root, VENDORED_NEXT_PATH), bytes);
    const vendored = writeVendored(root, [vendoredEntry(bytes, { advisories })]);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(1);
    expect(result.incomplete).toEqual([]);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "vendored", path: VENDORED_NEXT_PATH, ghsas: advisories }),
      ]),
    );
    const component = result.report.components.find(
      (entry) => entry["bom-ref"] === "vendored:next-cross-spawn",
    );
    expect(component?.hashes).toEqual([{ alg: "SHA-256", content: sha256(bytes) }]);
    expect(component?.properties).toEqual(
      expect.arrayContaining([
        { name: "path", value: VENDORED_NEXT_PATH },
        { name: "evidence", value: "vulnerable" },
      ]),
    );
    expect(result.report.vulnerabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "GHSA-w3gc-668g-rf8f",
          affects: [{ ref: "vendored:next-cross-spawn" }],
        }),
      ]),
    );
  });

  it("blocks unknown hashes and missing vendored files", async () => {
    const bytes = "synthetic-vulnerable-next-copy";
    const inventoryEntry = vendoredEntry(bytes);

    const unknown = baseFixture();
    writeFile(path.join(unknown.root, VENDORED_NEXT_PATH), "tampered bytes");
    const unknownVendored = writeVendored(unknown.root, [inventoryEntry]);
    finalizeFixture(unknown.root, unknown.lock);
    const unknownResult = await runSecurityCheck({
      mode: "installed",
      root: unknown.root,
      vendored: unknownVendored,
    });
    expect(unknownResult.exitCode).toBe(2);
    expect(unknownResult.findings).toEqual([]);
    expect(unknownResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: VENDORED_NEXT_PATH,
          reason: expect.stringContaining("hash"),
        }),
      ]),
    );
    expect(
      unknownResult.report.components.find(
        (entry) => entry["bom-ref"] === "vendored:next-cross-spawn",
      )?.properties,
    ).toEqual(expect.arrayContaining([{ name: "evidence", value: "unknown" }]));

    const missing = baseFixture();
    const missingVendored = writeVendored(missing.root, [inventoryEntry]);
    finalizeFixture(missing.root, missing.lock);
    const missingResult = await runSecurityCheck({
      mode: "installed",
      root: missing.root,
      vendored: missingVendored,
    });
    expect(missingResult.exitCode).toBe(2);
    expect(missingResult.findings).toEqual([]);
    expect(missingResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: VENDORED_NEXT_PATH,
          reason: expect.stringContaining("missing"),
        }),
      ]),
    );
  });

  it("blocks installed version drift and missing package manifests", async () => {
    const drift = baseFixture();
    addInstalled(drift.root, drift.lock, "cross-spawn", "7.0.6", { lockVersion: "7.1.2" });
    const driftVendored = writeVendored(drift.root, []);
    finalizeFixture(drift.root, drift.lock);
    const driftResult = await runSecurityCheck({
      mode: "installed",
      root: drift.root,
      vendored: driftVendored,
    });
    expect(driftResult.exitCode).toBe(2);
    expect(driftResult.findings).toEqual([]);
    expect(driftResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "node_modules/cross-spawn/package.json",
          reason: expect.stringContaining("does not match"),
        }),
      ]),
    );

    const missing = baseFixture();
    missing.lock.packages["node_modules/cross-spawn"] = { version: "7.1.2" };
    const missingVendored = writeVendored(missing.root, []);
    finalizeFixture(missing.root, missing.lock);
    const missingResult = await runSecurityCheck({
      mode: "installed",
      root: missing.root,
      vendored: missingVendored,
    });
    expect(missingResult.exitCode).toBe(2);
    expect(missingResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "node_modules/cross-spawn/package.json",
          reason: expect.stringContaining("manifest"),
        }),
      ]),
    );
  });

  it("encodes scoped package PURLs by path segment", async () => {
    const { root, lock } = baseFixture();
    addInstalled(root, lock, "@isaacs/nonrecursive-glob-match", "1.1.16");
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(0);
    expect(
      result.report.components.find((entry) => entry.name === "@isaacs/nonrecursive-glob-match")
        ?.purl,
    ).toBe("pkg:npm/%40isaacs/nonrecursive-glob-match@1.1.16");
  });

  it("blocks installed packages missing from the lockfile", async () => {
    const { root, lock } = baseFixture();
    addInstalled(root, lock, "ws", "8.23.4");
    writeJson(path.join(root, "node_modules/extra/node_modules/ws/package.json"), {
      name: "ws",
      version: "8.21.0",
      license: "MIT",
    });
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(2);
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "node_modules/extra/node_modules/ws/package.json",
          package: "ws",
          reason: expect.stringContaining("not in the lockfile"),
        }),
      ]),
    );
  });

  it("omits skipped optional packages from dependency edges", async () => {
    const { root, lock } = baseFixture();
    lock.packages[""] = {
      name: "fixture-app",
      version: "1.2.3",
      dependencies: { next: "16.5.3" },
    };
    addInstalled(root, lock, "next", "16.5.3");
    lock.packages["node_modules/next"] = {
      version: "16.5.3",
      license: "MIT",
      optionalDependencies: { "@next/swc-darwin-arm64": "16.5.3" },
    };
    lock.packages["node_modules/@next/swc-darwin-arm64"] = {
      version: "16.5.3",
      license: "MIT",
      optional: true,
    };
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);

    const result = await runSecurityCheck({ mode: "installed", root, vendored });

    expect(result.exitCode).toBe(0);
    expect(result.report.components.map((entry) => entry["bom-ref"])).toEqual([
      "node_modules/next",
    ]);
    expect(result.report.dependencies).toEqual([
      { ref: "root-application", dependsOn: ["node_modules/next"] },
      { ref: "node_modules/next", dependsOn: [] },
    ]);
  });
});

describe("npm audit report validation", () => {
  const zeros = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };

  function writeAudit(root: string, content: unknown): string {
    const file = path.join(root, "audit.json");
    if (typeof content === "string") writeFile(file, content);
    else writeJson(file, content);
    return file;
  }

  it("accepts a complete clean audit report", async () => {
    const root = tempDir();
    const audit = writeAudit(root, {
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: zeros },
    });

    const result = await runSecurityCheck({ mode: "audit", root, audit });

    expect(result.exitCode).toBe(0);
    expect(result.findings).toEqual([]);
    expect(result.incomplete).toEqual([]);
    expect(result.report.bomFormat).toBe("CycloneDX");
    expect(result.report.components).toEqual([]);
  });

  it("reports cleanly structured audit vulnerabilities as findings", async () => {
    const root = tempDir();
    const audit = writeAudit(root, {
      auditReportVersion: 2,
      vulnerabilities: {
        ws: {
          name: "ws",
          severity: "high",
          isDirect: true,
          via: [
            {
              source: 1311887,
              name: "ws",
              dependency: "ws",
              title: "ws denial of service",
              url: "https://github.com/advisories/GHSA-8862-65x6-997w",
              severity: "high",
              range: "<8.23.4",
            },
          ],
          effects: [],
          range: "<8.23.4",
          nodes: ["node_modules/ws"],
          fixAvailable: false,
        },
      },
      metadata: { vulnerabilities: { ...zeros, high: 1, total: 1 } },
    });

    const result = await runSecurityCheck({ mode: "audit", root, audit });

    expect(result.exitCode).toBe(1);
    expect(result.incomplete).toEqual([]);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "audit",
          package: "ws",
          severity: "high",
          ghsas: ["GHSA-8862-65x6-997w"],
        }),
      ]),
    );
    expect(result.report.vulnerabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "GHSA-8862-65x6-997w",
          ratings: [{ severity: "high" }],
        }),
      ]),
    );
  });

  it.each([
    ["truncated JSON", '{"auditReportVersion":2,"vulnerabilities":{'],
    ["empty object", "{}"],
    [
      "wrong audit report version",
      JSON.stringify({
        auditReportVersion: 1,
        vulnerabilities: {},
        metadata: { vulnerabilities: zeros },
      }),
    ],
    ["error text", "npm error code ETIMEDOUT\nnpm error network request timed out"],
    ["parsed error object", JSON.stringify({ error: "npm error code ETIMEDOUT" })],
    ["missing metadata", JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} })],
    [
      "metadata total mismatch",
      JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: {
          ws: { name: "ws", severity: "high", via: [] },
        },
        metadata: { vulnerabilities: zeros },
      }),
    ],
    [
      "metadata severity counts inconsistent with total",
      JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: {},
        metadata: { vulnerabilities: { ...zeros, high: 1, total: 0 } },
      }),
    ],
  ])("blocks incomplete audit evidence: %s", async (_label, content) => {
    const root = tempDir();
    const audit = writeAudit(root, content);

    const result = await runSecurityCheck({ mode: "audit", root, audit });

    expect(result.exitCode).toBe(2);
    expect(result.incomplete.length).toBeGreaterThan(0);
  });

  it("blocks audit mode without an audit file argument", async () => {
    const result = await runSecurityCheck({ mode: "audit", root: tempDir() });

    expect(result.exitCode).toBe(2);
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("--audit") }),
      ]),
    );
  });
});

const RENDERER_EVIDENCE_SOURCES = [
  "src/lib/mermaid/renderer.ts",
  "src/lib/mermaid/source-policy.ts",
  "src/lib/mermaid/svg-policy.ts",
  "src/lib/diagrams/constants.ts",
  "scripts/mermaid-typescript-loader.cjs",
  "scripts/build-mermaid-renderer.mjs",
];

const RENDERER_EVIDENCE_DEPENDENCIES = [
  "webpack",
  "typescript",
  "mermaid",
  "dompurify",
  "css-tree",
  "js-yaml",
  "@fontsource-variable/recursive",
  "@fontsource-variable/open-sans",
  "@fontsource-variable/inter",
  "@fontsource-variable/merriweather",
  "@fontsource-variable/source-code-pro",
];

function writeRendererEvidence(root: string): string {
  for (const relativePath of RENDERER_EVIDENCE_SOURCES) {
    writeFile(path.join(root, relativePath), `fixture ${relativePath}`);
  }
  writeFile(
    path.join(root, "src/lib/mermaid/font-manifest.ts"),
    'export const MERMAID_FONT_FACES_JSON = `[{"family":"Inter","package":"@fontsource-variable/inter","css":["index.css"]}]`;',
  );
  writeJson(path.join(root, "package.json"), { name: "fixture-app", version: "1.2.3" });
  writeJson(path.join(root, "package-lock.json"), {
    name: "fixture-app",
    version: "1.2.3",
    lockfileVersion: 3,
    packages: {},
  });
  for (const dependency of RENDERER_EVIDENCE_DEPENDENCIES) {
    writeJson(path.join(root, "node_modules", dependency, "package.json"), {
      name: dependency,
      version: "1.0.0",
    });
  }
  writeFile(path.join(root, "node_modules/@fontsource-variable/inter/index.css"), "/* fixture */");
  return rendererBuild.computeFingerprint(root);
}

function rendererHtml(fingerprint: string | null): string {
  const meta =
    fingerprint === null
      ? ""
      : `<meta name="livemaid-mermaid-renderer" content="${fingerprint}" />`;
  return `<!doctype html><html><head>${meta}</head><body><script>1</script></body></html>`;
}

describe("artifact dependency check", () => {
  it("detects vulnerable vendored copies, verifies traces and hashes the renderer", async () => {
    const root = tempDir();
    const dist = path.join(root, "standalone");
    const renderer = path.join(root, "public", "mermaid.html");
    const bytes = "artifact-vulnerable-vendored-bytes";
    const fingerprint = writeRendererEvidence(root);
    writeFile(path.join(dist, VENDORED_NEXT_PATH), bytes);
    writeFile(renderer, rendererHtml(fingerprint));
    writeJson(path.join(dist, "server", "app", "page.js.nft.json"), {
      version: 1,
      files: [`../../${VENDORED_NEXT_PATH}`],
    });
    const vendored = writeVendored(root, [vendoredEntry(bytes)]);

    const result = await runSecurityCheck({
      mode: "artifact",
      root,
      dist,
      renderer,
      vendored,
    });

    expect(result.exitCode).toBe(1);
    expect(result.incomplete).toEqual([]);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "vendored",
          path: VENDORED_NEXT_PATH,
          ghsas: ["GHSA-w3gc-668g-rf8f"],
        }),
      ]),
    );
    const vendoredComponent = result.report.components.find((entry) =>
      entry.properties?.some(
        (property) => property.name === "path" && property.value === VENDORED_NEXT_PATH,
      ),
    );
    expect(vendoredComponent?.hashes).toEqual([{ alg: "SHA-256", content: sha256(bytes) }]);
    expect(vendoredComponent?.properties).toEqual(
      expect.arrayContaining([
        { name: "evidence", value: "vulnerable" },
        { name: "scope", value: "runtime" },
      ]),
    );
    const rendererComponent = result.report.components.find(
      (entry) => entry.name === "livemaid-mermaid-renderer",
    );
    expect(rendererComponent?.hashes).toEqual([
      { alg: "SHA-256", content: sha256(fs.readFileSync(renderer)) },
    ]);
    expect(rendererComponent?.properties).toEqual(
      expect.arrayContaining([
        { name: "evidence", value: "verified" },
        { name: "advisory-coverage", value: "verified-by-dependency-lock" },
      ]),
    );
    expect(result.report.vulnerabilities).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "GHSA-w3gc-668g-rf8f" })]),
    );
  });

  it("blocks renderer artifacts that are missing or lack the fingerprint meta tag", async () => {
    const bytes = "artifact-vulnerable-vendored-bytes";
    const missingMeta = tempDir();
    const missingMetaDist = path.join(missingMeta, "standalone");
    const missingMetaRenderer = path.join(missingMeta, "mermaid.html");
    writeFile(path.join(missingMetaDist, VENDORED_NEXT_PATH), bytes);
    writeFile(missingMetaRenderer, rendererHtml(null));
    const missingMetaResult = await runSecurityCheck({
      mode: "artifact",
      root: missingMeta,
      dist: missingMetaDist,
      renderer: missingMetaRenderer,
      vendored: writeVendored(missingMeta, [vendoredEntry(bytes)]),
    });
    expect(missingMetaResult.exitCode).toBe(2);
    expect(missingMetaResult.findings.length).toBeGreaterThan(0);
    expect(missingMetaResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("meta tag") }),
      ]),
    );
    expect(
      missingMetaResult.report.components.find(
        (entry) => entry.name === "livemaid-mermaid-renderer",
      )?.properties,
    ).toEqual(expect.arrayContaining([{ name: "evidence", value: "unknown" }]));

    const missingFile = tempDir();
    const missingFileDist = path.join(missingFile, "standalone");
    writeFile(path.join(missingFileDist, VENDORED_NEXT_PATH), bytes);
    const missingFileResult = await runSecurityCheck({
      mode: "artifact",
      root: missingFile,
      dist: missingFileDist,
      renderer: path.join(missingFile, "missing.html"),
      vendored: writeVendored(missingFile, [vendoredEntry(bytes)]),
    });
    expect(missingFileResult.exitCode).toBe(2);
    expect(missingFileResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("renderer artifact") }),
      ]),
    );
  });

  it("blocks artifacts without vendored evidence or with unknown hashes", async () => {
    const empty = tempDir();
    const emptyDist = path.join(empty, "standalone");
    const emptyRenderer = path.join(empty, "mermaid.html");
    const emptyFingerprint = writeRendererEvidence(empty);
    writeFile(path.join(emptyDist, "package.json"), "{}");
    writeFile(emptyRenderer, rendererHtml(emptyFingerprint));
    const emptyResult = await runSecurityCheck({
      mode: "artifact",
      root: empty,
      dist: emptyDist,
      renderer: emptyRenderer,
      vendored: writeVendored(empty, [vendoredEntry("expected bytes")]),
    });
    expect(emptyResult.exitCode).toBe(2);
    expect(emptyResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("no vendored") }),
      ]),
    );

    const unknown = tempDir();
    const unknownDist = path.join(unknown, "standalone");
    const unknownRenderer = path.join(unknown, "mermaid.html");
    const unknownFingerprint = writeRendererEvidence(unknown);
    writeFile(path.join(unknownDist, VENDORED_NEXT_PATH), "tampered bytes");
    writeFile(unknownRenderer, rendererHtml(unknownFingerprint));
    const unknownResult = await runSecurityCheck({
      mode: "artifact",
      root: unknown,
      dist: unknownDist,
      renderer: unknownRenderer,
      vendored: writeVendored(unknown, [vendoredEntry("expected bytes")]),
    });
    expect(unknownResult.exitCode).toBe(2);
    expect(unknownResult.findings).toEqual([]);
    expect(unknownResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: VENDORED_NEXT_PATH,
          reason: expect.stringContaining("unknown component"),
        }),
      ]),
    );
  });

  it("blocks traces that reference missing compiled dependencies", async () => {
    const root = tempDir();
    const dist = path.join(root, "standalone");
    const renderer = path.join(root, "mermaid.html");
    const bytes = "artifact-vendored-vulnerable";
    const fingerprint = writeRendererEvidence(root);
    writeFile(path.join(dist, VENDORED_NEXT_PATH), bytes);
    writeFile(renderer, rendererHtml(fingerprint));
    writeJson(path.join(dist, "server", "app", "page.js.nft.json"), {
      version: 1,
      files: ["../../node_modules/next/dist/compiled/ws/index.js"],
    });

    const result = await runSecurityCheck({
      mode: "artifact",
      root,
      dist,
      renderer,
      vendored: writeVendored(root, [vendoredEntry(bytes)]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "server/app/page.js.nft.json",
          reason: expect.stringContaining("missing compiled dependency"),
        }),
      ]),
    );
  });

  it("accepts traces that resolve compiled dependencies outside the dist tree", async () => {
    const root = tempDir();
    const dist = path.join(root, "standalone");
    const renderer = path.join(root, "mermaid.html");
    const bytes = "artifact-vendored-vulnerable";
    const fingerprint = writeRendererEvidence(root);
    writeFile(path.join(dist, VENDORED_NEXT_PATH), bytes);
    writeFile(path.join(root, "node_modules", "next", "dist", "compiled", "ws", "index.js"), bytes);
    writeFile(renderer, rendererHtml(fingerprint));
    writeJson(path.join(dist, "server", "app", "page.js.nft.json"), {
      version: 1,
      files: ["../../../node_modules/next/dist/compiled/ws/index.js"],
    });

    const result = await runSecurityCheck({
      mode: "artifact",
      root,
      dist,
      renderer,
      vendored: writeVendored(root, [
        vendoredEntry(bytes),
        vendoredEntry(bytes, {
          id: "next-compiled-ws",
          path: "node_modules/next/dist/compiled/ws/index.js",
          package: "ws",
          observedVersion: "8.21.0",
          advisories: ["GHSA-8862-65x6-997w"],
        }),
      ]),
    });

    expect(result.exitCode).toBe(1);
    expect(result.incomplete).toEqual([]);
    expect(
      result.report.components.find(
        (entry) =>
          entry["bom-ref"] === "artifact:trace:node_modules/next/dist/compiled/ws/index.js",
      ),
    ).toBeDefined();
  });

  it("blocks renderer artifacts with stale fingerprints or missing evidence", async () => {
    const stale = tempDir();
    const staleDist = path.join(stale, "standalone");
    const staleRenderer = path.join(stale, "mermaid.html");
    const bytes = "artifact-vulnerable-vendored-bytes";
    writeRendererEvidence(stale);
    writeFile(path.join(staleDist, VENDORED_NEXT_PATH), bytes);
    writeFile(staleRenderer, rendererHtml("0".repeat(64)));
    const staleResult = await runSecurityCheck({
      mode: "artifact",
      root: stale,
      dist: staleDist,
      renderer: staleRenderer,
      vendored: writeVendored(stale, [vendoredEntry(bytes)]),
    });
    expect(staleResult.exitCode).toBe(2);
    expect(staleResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("does not match") }),
      ]),
    );
    expect(
      staleResult.report.components.find((entry) => entry.name === "livemaid-mermaid-renderer")
        ?.properties,
    ).toEqual(
      expect.arrayContaining([
        { name: "evidence", value: "unknown" },
        { name: "advisory-coverage", value: "unverified" },
      ]),
    );

    const missingEvidence = tempDir();
    const missingEvidenceDist = path.join(missingEvidence, "standalone");
    const missingEvidenceRenderer = path.join(missingEvidence, "mermaid.html");
    const fingerprint = writeRendererEvidence(missingEvidence);
    writeFile(path.join(missingEvidenceDist, VENDORED_NEXT_PATH), bytes);
    writeFile(missingEvidenceRenderer, rendererHtml(fingerprint));
    fs.rmSync(path.join(missingEvidence, "src/lib/mermaid/renderer.ts"));
    const missingEvidenceResult = await runSecurityCheck({
      mode: "artifact",
      root: missingEvidence,
      dist: missingEvidenceDist,
      renderer: missingEvidenceRenderer,
      vendored: writeVendored(missingEvidence, [vendoredEntry(bytes)]),
    });
    expect(missingEvidenceResult.exitCode).toBe(2);
    expect(missingEvidenceResult.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining("cannot be verified") }),
      ]),
    );
  });

  it("blocks stale compiled dependencies resolved outside the dist tree", async () => {
    const root = tempDir();
    const dist = path.join(root, "standalone");
    const renderer = path.join(root, "mermaid.html");
    const bytes = "artifact-vendored-vulnerable";
    const fingerprint = writeRendererEvidence(root);
    writeFile(path.join(dist, VENDORED_NEXT_PATH), bytes);
    writeFile(
      path.join(root, "node_modules", "next", "dist", "compiled", "ws", "index.js"),
      "stale bytes",
    );
    writeFile(renderer, rendererHtml(fingerprint));
    writeJson(path.join(dist, "server", "app", "page.js.nft.json"), {
      version: 1,
      files: ["../../../node_modules/next/dist/compiled/ws/index.js"],
    });

    const result = await runSecurityCheck({
      mode: "artifact",
      root,
      dist,
      renderer,
      vendored: writeVendored(root, [
        vendoredEntry(bytes),
        vendoredEntry(bytes, {
          id: "next-compiled-ws",
          path: "node_modules/next/dist/compiled/ws/index.js",
          package: "ws",
          observedVersion: "8.21.0",
          advisories: ["GHSA-8862-65x6-997w"],
        }),
      ]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "node_modules/next/dist/compiled/ws/index.js",
          reason: expect.stringContaining("unknown component"),
        }),
      ]),
    );
  });

  it("writes CycloneDX output from the command line and keeps paths relative", async () => {
    const { root, lock } = baseFixture();
    addInstalled(root, lock, "ws", "8.21.0");
    const vendored = writeVendored(root, []);
    finalizeFixture(root, lock);
    const output = path.join(tempDir(), "nested", "report.cdx.json");

    const run = spawnSync(
      process.execPath,
      [SCRIPT, "--root", root, "--mode", "installed", "--vendored", vendored, "--output", output],
      { encoding: "utf8" },
    );

    expect(run.status).toBe(1);
    expect(run.stdout).toContain("exit code: 1");
    expect(run.stdout).toContain("GHSA-8862-65x6-997w");
    expect(run.stdout).toContain("node_modules/ws");
    expect(run.stdout).not.toContain(root);
    const text = fs.readFileSync(output, "utf8");
    expect(text.startsWith('{\n  "bomFormat": "CycloneDX"')).toBe(true);
    const report = JSON.parse(text) as Report;
    expect(report.bomFormat).toBe("CycloneDX");
    expect(report.specVersion).toBe("1.6");
    expect(report.components.some((entry) => entry.name === "ws")).toBe(true);
  });
});

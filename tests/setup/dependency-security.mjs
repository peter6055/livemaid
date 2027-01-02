#!/usr/bin/env node
/**
 * #258 dependency security checker contract.
 * Modes: installed (lockfile vs physical manifests, advisories, vendored hashes),
 * audit (strict npm audit JSON validation), artifact (dist vendored copies,
 * Next traces, renderer fingerprint). Exit 0 clean+complete, 1 vulnerable
 * findings, 2 incomplete/blocked evidence (takes precedence). Output is sanitized
 * to relative paths and never reads environment variables or secrets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeFingerprint as computeRendererFingerprint } from "../../scripts/build-mermaid-renderer.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_NAME = "livemaid-dependency-security";
const TOOL_VERSION = "1.0.0";
const WALK_LIMIT = 50_000;
const GHSA_PATTERN = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/gi;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const RENDERER_FINGERPRINT_META = "livemaid-mermaid-renderer";
const TRACE_COMPILED = /(?:^|\/)node_modules\/next\/dist\/compiled\/(?:cross-spawn|ws|zod)\//;
const NEXT_VENDORED_NAMES =
  /(?:^|\/)node_modules\/next\/dist\/compiled\/(?:cross-spawn\/index\.js|ws\/index\.js|zod\/index\.cjs|next-devtools\/index\.js)$/;
const SEVERITIES = new Set(["critical", "high", "medium", "low", "info", "none", "unknown"]);
const AUDIT_FIELDS = ["info", "low", "moderate", "high", "critical", "total"];

const toPosix = (value) => value.split(path.sep).join("/");
const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const isValidSha256 = (value) => typeof value === "string" && SHA256_PATTERN.test(value);
const prop = (name, value) => ({ name, value });

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

function displayPath(base, absolutePath) {
  const relative = path.relative(base, absolutePath);
  return !relative || relative.startsWith("..") || path.isAbsolute(relative)
    ? path.basename(absolutePath)
    : toPosix(relative);
}

function block(list, reason, relativePath, extra = {}) {
  list.push({
    kind: "incomplete",
    reason,
    ...(relativePath ? { path: relativePath } : {}),
    ...extra,
  });
}

export function parseVersion(value) {
  if (typeof value !== "string") throw new Error("invalid version");
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!m) throw new Error("invalid version");
  const prerelease = m[4] ? m[4].split(".") : [];
  if (prerelease.some((part) => !part)) throw new Error("invalid version");
  return { major: +m[1], minor: +m[2], patch: +m[3], prerelease };
}

function comparePrerelease(left, right) {
  if (!left.length && !right.length) return 0;
  if (!left.length) return 1;
  if (!right.length) return -1;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (i >= left.length) return -1;
    if (i >= right.length) return 1;
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return +a < +b ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function satisfiesClause(version, clause) {
  const trimmed = clause.trim();
  if (!trimmed || trimmed === "*") return true;
  const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!m) throw new Error("invalid range clause");
  const op = m[1] || "=";
  const target = m[2].trim();
  if (target === "*") return true;
  const cmp = compareVersions(version, target);
  return op === ">="
    ? cmp >= 0
    : op === "<="
      ? cmp <= 0
      : op === ">"
        ? cmp > 0
        : op === "<"
          ? cmp < 0
          : cmp === 0;
}

export function satisfiesRange(version, range) {
  parseVersion(version);
  if (typeof range !== "string") throw new Error("invalid range");
  const trimmed = range.trim();
  if (!trimmed || trimmed === "*") return true;
  return trimmed.split("||").some((alternative) => {
    const clauses = alternative.split(",").map((clause) => clause.trim());
    if (clauses.some((clause) => !clause)) throw new Error("invalid range");
    return clauses.every((clause) => satisfiesClause(version, clause));
  });
}

function validateRange(range) {
  ensure(typeof range === "string" && range.trim(), "invalid empty range");
  satisfiesRange("0.0.0", range);
}

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`${label} is missing or unreadable`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

export function loadInventories(options = {}) {
  const advisoriesPath =
    options.advisories ||
    options.advisoriesPath ||
    path.join(SCRIPT_DIR, "dependency-advisories.json");
  const vendoredPath =
    options.vendored || options.vendoredPath || path.join(SCRIPT_DIR, "vendored-dependencies.json");
  const advisoryData = readJson(advisoriesPath, "advisory inventory");
  ensure(
    isPlainObject(advisoryData) &&
      advisoryData.schemaVersion === 1 &&
      Array.isArray(advisoryData.advisories),
    "advisory inventory has an unsupported format",
  );
  const advisories = advisoryData.advisories.map((entry, index) => {
    ensure(
      isPlainObject(entry) &&
        typeof entry.ghsa === "string" &&
        /^GHSA-/i.test(entry.ghsa) &&
        typeof entry.package === "string" &&
        Array.isArray(entry.vulnerableRanges) &&
        entry.vulnerableRanges.length > 0,
      `advisory inventory entry ${index} is malformed`,
    );
    for (const range of entry.vulnerableRanges) {
      try {
        validateRange(range);
      } catch {
        throw new Error(`advisory inventory entry ${index} has an invalid range`);
      }
    }
    return {
      ghsa: entry.ghsa,
      cve: typeof entry.cve === "string" ? entry.cve : null,
      package: entry.package,
      severity: (entry.severity || "unknown").toLowerCase(),
      vulnerableRanges: [...entry.vulnerableRanges],
      patchedVersions: (entry.patchedVersions || []).map(String),
      summary: entry.summary || "",
    };
  });
  const vendoredData = readJson(vendoredPath, "vendored inventory");
  ensure(
    isPlainObject(vendoredData) &&
      vendoredData.schemaVersion === 1 &&
      Array.isArray(vendoredData.vendored),
    "vendored inventory has an unsupported format",
  );
  const vendored = vendoredData.vendored.map((entry, index) => {
    ensure(
      isPlainObject(entry) &&
        typeof entry.id === "string" &&
        typeof entry.path === "string" &&
        entry.path.length > 0 &&
        typeof entry.package === "string" &&
        isValidSha256(entry.sha256) &&
        (entry.status === "vulnerable" || entry.status === "verified"),
      `vendored inventory entry ${index} is malformed`,
    );
    return {
      id: entry.id,
      path: toPosix(entry.path).replace(/^\.\//, ""),
      package: entry.package,
      observedVersion: entry.observedVersion || "0.0.0",
      status: entry.status,
      sha256: entry.sha256.toLowerCase(),
      advisories: (entry.advisories || []).map(String),
      evidence: entry.evidence || "",
    };
  });
  return { advisories, vendored };
}

function readRootPackage(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return isPlainObject(data) ? data : {};
  } catch {
    return {};
  }
}

function extractLicense(packageJson) {
  let value = packageJson.license;
  if (isPlainObject(value)) value = value.type;
  if (!value && Array.isArray(packageJson.licenses)) {
    value = packageJson.licenses
      .map((license) => (typeof license === "string" ? license : license?.type))
      .find((license) => typeof license === "string" && license.trim());
  }
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const npmPurl = (name, version) =>
  `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`;

function makeComponent(
  ref,
  name,
  version,
  license,
  hash,
  relativePath,
  scope,
  evidence,
  extra = [],
) {
  const component = {
    type: "library",
    "bom-ref": ref,
    name,
    version,
    purl: npmPurl(name, version),
    hashes: [{ alg: "SHA-256", content: hash }],
    properties: [
      prop("path", relativePath),
      prop("scope", scope),
      prop("evidence", evidence),
      ...extra,
    ],
  };
  if (license) {
    component.licenses = [
      /^[A-Za-z0-9.+-]+$/.test(license)
        ? { license: { id: license } }
        : { license: { name: license } },
    ];
  }
  return component;
}

function matchAdvisories(advisories, packageName, version) {
  const matching = [];
  const relevant = advisories.filter((advisory) => advisory.package === packageName);
  if (!relevant.length) return { matching, invalidVersion: false };
  for (const advisory of relevant) {
    for (const range of advisory.vulnerableRanges) {
      try {
        if (satisfiesRange(version, range)) {
          matching.push(advisory);
          break;
        }
      } catch {
        return { matching, invalidVersion: true };
      }
    }
  }
  return { matching, invalidVersion: false };
}

function normalizeSeverity(value) {
  const normalized = typeof value === "string" ? value.toLowerCase() : "unknown";
  const mapped = normalized === "moderate" ? "medium" : normalized;
  return SEVERITIES.has(mapped) ? mapped : "unknown";
}

function buildVulnerabilities(findings, advisoriesByGhsa) {
  const byId = new Map();
  const add = (rawId, severity, summary, ref) => {
    if (!rawId) return;
    const advisory = advisoriesByGhsa.get(rawId.toLowerCase());
    const id = advisory?.ghsa || rawId;
    let vulnerability = byId.get(id.toLowerCase());
    if (!vulnerability) {
      vulnerability = {
        id,
        source: { name: "GitHub", url: `https://github.com/advisories/${id}` },
        ratings: [{ severity: normalizeSeverity(severity || advisory?.severity || "unknown") }],
        affects: [],
      };
      const description = summary || advisory?.summary || "";
      if (description) vulnerability.description = description;
      byId.set(id.toLowerCase(), vulnerability);
    }
    if (ref && !vulnerability.affects.some((affect) => affect.ref === ref)) {
      vulnerability.affects.push({ ref });
    }
  };
  for (const finding of findings) {
    if (finding.kind === "advisory")
      add(finding.ghsa, finding.severity, finding.summary, finding.ref);
    else if (finding.kind === "vendored")
      for (const ghsa of finding.ghsas || []) add(ghsa, null, null, finding.ref);
    else if (finding.kind === "audit")
      for (const ghsa of finding.ghsas || []) add(ghsa, finding.severity, finding.summary, null);
  }
  return [...byId.values()]
    .map((vulnerability) => {
      if (!vulnerability.affects.length) delete vulnerability.affects;
      return vulnerability;
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

function makeReport(rootPackage, components, dependencies, findings, advisories) {
  const advisoriesByGhsa = new Map(
    advisories.map((advisory) => [advisory.ghsa.toLowerCase(), advisory]),
  );
  const name =
    typeof rootPackage.name === "string" && rootPackage.name ? rootPackage.name : "unknown";
  const version =
    typeof rootPackage.version === "string" && rootPackage.version ? rootPackage.version : "0.0.0";
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: { components: [{ type: "application", name: TOOL_NAME, version: TOOL_VERSION }] },
      component: { type: "application", "bom-ref": "root-application", name, version },
    },
    components,
    dependencies,
    vulnerabilities: buildVulnerabilities(findings, advisoriesByGhsa),
  };
}

function derivePackageName(lockKey, entry) {
  if (typeof entry.name === "string" && entry.name) return entry.name;
  const marker = "node_modules/";
  const index = lockKey.lastIndexOf(marker);
  return index >= 0 ? lockKey.slice(index + marker.length) : lockKey;
}

function resolveLockedDependency(fromKey, dependencyName, refs) {
  let base = fromKey;
  for (;;) {
    const candidate = `${base ? `${base}/node_modules` : "node_modules"}/${dependencyName}`;
    if (refs.has(candidate)) return candidate;
    if (!base) return null;
    const index = base.lastIndexOf("/node_modules/");
    if (index >= 0) base = base.slice(0, index);
    else if (base.startsWith("node_modules/")) base = "";
    else return null;
  }
}

function dependencyNamesOf(entry, includeDev = false) {
  const names = new Set();
  const fields = includeDev
    ? ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
    : ["dependencies", "optionalDependencies", "peerDependencies"];
  for (const field of fields) {
    if (isPlainObject(entry[field])) for (const name of Object.keys(entry[field])) names.add(name);
  }
  return [...names].sort();
}

function vendoredComponent(entry, ref, relativePath, hash, evidence) {
  return makeComponent(
    ref,
    entry.package,
    entry.observedVersion,
    null,
    hash,
    relativePath,
    "runtime",
    evidence,
    [
      prop("kind", "vendored"),
      prop("hash-basis", "file"),
      prop("advisories", entry.advisories.join(",")),
    ],
  );
}

function recordVendored(entry, hash, relativePath, ref, components, findings, incomplete) {
  if (hash !== entry.sha256) {
    block(incomplete, "vendored hash mismatch (unknown component)", relativePath, {
      package: entry.package,
    });
    components.push(vendoredComponent(entry, ref, relativePath, hash, "unknown"));
    return;
  }
  const evidence = entry.status === "vulnerable" ? "vulnerable" : "verified";
  components.push(vendoredComponent(entry, ref, relativePath, hash, evidence));
  if (entry.status === "vulnerable") {
    findings.push({
      kind: "vendored",
      id: entry.id,
      package: entry.package,
      version: entry.observedVersion,
      path: relativePath,
      ghsas: [...entry.advisories],
      ref,
      summary: `Vulnerable vendored ${entry.package} copy (${entry.id})`,
    });
  }
}

function walkInstalledPackages(manifestDir) {
  const packages = [];
  const visitNodeModules = (nodeModulesDir, parentKey) => {
    let entries;
    try {
      entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name.startsWith("@")) {
        const scopeDir = path.join(nodeModulesDir, entry.name);
        let scoped;
        try {
          scoped = fs.readdirSync(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        scoped.sort((left, right) => left.name.localeCompare(right.name));
        for (const child of scoped) {
          if (child.isSymbolicLink() || !child.isDirectory()) continue;
          visitPackage(path.join(scopeDir, child.name), `${entry.name}/${child.name}`, parentKey);
        }
      } else {
        visitPackage(path.join(nodeModulesDir, entry.name), entry.name, parentKey);
      }
    }
  };
  const visitPackage = (packageDir, name, parentKey) => {
    const key = `${parentKey ? `${parentKey}/` : ""}node_modules/${name}`;
    const manifestPath = path.join(packageDir, "package.json");
    if (fs.existsSync(manifestPath)) packages.push({ key, name, manifestPath });
    visitNodeModules(path.join(packageDir, "node_modules"), key);
  };
  visitNodeModules(path.join(manifestDir, "node_modules"), "");
  return packages;
}

function runInstalled({ root, rootPackage, inventories }) {
  const components = [];
  const dependencies = [];
  const findings = [];
  const incomplete = [];
  const rootDependencyRefs = [];
  const manifests = [{ dir: root, prefix: "", lockRel: "package-lock.json" }];
  if (fs.existsSync(path.join(root, "docs", "package-lock.json"))) {
    manifests.push({
      dir: path.join(root, "docs"),
      prefix: "docs",
      lockRel: "docs/package-lock.json",
    });
  }
  for (const manifest of manifests) {
    let lock;
    try {
      lock = readJson(path.join(manifest.dir, "package-lock.json"), "lockfile");
    } catch (error) {
      block(
        incomplete,
        error instanceof Error ? error.message : "lockfile is invalid",
        manifest.lockRel,
      );
      continue;
    }
    if (!isPlainObject(lock) || !isPlainObject(lock.packages)) {
      block(incomplete, "lockfile packages map is missing", manifest.lockRel);
      continue;
    }
    const entries = Object.entries(lock.packages)
      .filter(([key, entry]) => key !== "" && isPlainObject(entry) && !entry.link)
      .sort(([left], [right]) => left.localeCompare(right));
    const refs = new Map(
      entries.map(([key]) => [key, manifest.prefix ? `${manifest.prefix}/${key}` : key]),
    );
    const lockKeys = new Set(Object.keys(lock.packages));
    for (const installed of walkInstalledPackages(manifest.dir)) {
      if (lockKeys.has(installed.key)) continue;
      const relativePackageDir = toPosix(path.join(manifest.prefix, installed.key));
      const relativePackageJson = `${relativePackageDir}/package.json`;
      let name = installed.name;
      let version;
      try {
        const manifestData = JSON.parse(fs.readFileSync(installed.manifestPath, "utf8"));
        if (isPlainObject(manifestData)) {
          if (typeof manifestData.name === "string" && manifestData.name) name = manifestData.name;
          if (typeof manifestData.version === "string" && manifestData.version)
            version = manifestData.version;
        }
      } catch {
        // The unlisted package is drift even if its manifest cannot be parsed.
      }
      block(incomplete, "installed package is not in the lockfile", relativePackageJson, {
        package: name,
        ...(version ? { version } : {}),
      });
    }
    for (const [key, entry] of entries) {
      const name = derivePackageName(key, entry);
      const version = entry.version;
      const relativePackageDir = toPosix(path.join(manifest.prefix, key));
      const relativePackageJson = `${relativePackageDir}/package.json`;
      if (typeof version !== "string" || !version) {
        block(incomplete, "lockfile entry missing version", relativePackageDir, { package: name });
        continue;
      }
      let manifestBytes;
      try {
        manifestBytes = fs.readFileSync(path.join(manifest.dir, key, "package.json"));
      } catch {
        // Platform-specific optional packages are absent from the matching OS by design.
        if (entry.optional) continue;
        block(incomplete, "package manifest missing", relativePackageJson, {
          package: name,
          version,
        });
        continue;
      }
      let packageJson;
      try {
        packageJson = JSON.parse(manifestBytes.toString("utf8"));
        if (!isPlainObject(packageJson)) throw new Error("not an object");
      } catch {
        block(incomplete, "package manifest invalid JSON", relativePackageJson, { package: name });
        continue;
      }
      if (packageJson.version !== version) {
        block(
          incomplete,
          `installed version ${String(packageJson.version)} does not match lockfile version ${version}`,
          relativePackageJson,
          { package: name },
        );
        continue;
      }
      const { matching, invalidVersion } = matchAdvisories(inventories.advisories, name, version);
      if (invalidVersion) {
        block(incomplete, "installed version is not valid semver", relativePackageJson, {
          package: name,
          version,
        });
      }
      const ref = refs.get(key);
      components.push(
        makeComponent(
          ref,
          name,
          version,
          extractLicense(packageJson),
          sha256(manifestBytes),
          relativePackageDir,
          entry.optional ? "optional" : entry.dev ? "development" : "runtime",
          matching.length ? "vulnerable" : "verified",
          [prop("hash-basis", "package.json")],
        ),
      );
      for (const advisory of matching) {
        findings.push({
          kind: "advisory",
          ghsa: advisory.ghsa,
          cve: advisory.cve,
          severity: advisory.severity,
          package: name,
          version,
          path: relativePackageDir,
          ref,
          summary: advisory.summary,
        });
      }
      const dependsOn = dependencyNamesOf(entry)
        .map((dependencyName) => resolveLockedDependency(key, dependencyName, refs))
        .filter(Boolean)
        .map((resolved) => refs.get(resolved));
      dependencies.push({ ref, dependsOn });
    }
    if (!manifest.prefix) {
      const rootEntry = isPlainObject(lock.packages[""]) ? lock.packages[""] : {};
      for (const dependencyName of dependencyNamesOf(rootEntry, true)) {
        const resolved = resolveLockedDependency("", dependencyName, refs);
        const resolvedRef = resolved && refs.get(resolved);
        if (resolvedRef && !rootDependencyRefs.includes(resolvedRef))
          rootDependencyRefs.push(resolvedRef);
      }
    }
  }
  const emittedRefs = new Set(components.map((component) => component["bom-ref"]));
  for (const edge of dependencies) {
    edge.dependsOn = edge.dependsOn.filter((ref) => emittedRefs.has(ref));
  }
  dependencies.unshift({
    ref: "root-application",
    dependsOn: rootDependencyRefs.filter((ref) => emittedRefs.has(ref)),
  });
  for (const entry of [...inventories.vendored].sort((a, b) => a.path.localeCompare(b.path))) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(root, entry.path));
    } catch {
      block(incomplete, "vendored file missing or unreadable", entry.path, {
        package: entry.package,
      });
      continue;
    }
    recordVendored(
      entry,
      sha256(bytes),
      entry.path,
      `vendored:${entry.id}`,
      components,
      findings,
      incomplete,
    );
  }
  return {
    exitCode: incomplete.length ? 2 : findings.length ? 1 : 0,
    report: makeReport(rootPackage, components, dependencies, findings, inventories.advisories),
    findings,
    incomplete,
    mode: "installed",
  };
}

function extractGhsas(value) {
  const found = new Set();
  const visit = (item) => {
    if (typeof item === "string")
      for (const match of item.match(GHSA_PATTERN) || []) found.add(match);
    else if (Array.isArray(item)) item.forEach(visit);
    else if (isPlainObject(item))
      ["url", "title", "id", "source"].forEach((key) => visit(item[key]));
  };
  visit(value);
  return [...found];
}

function runAudit({ rootPackage, auditPath }) {
  const components = [];
  const dependencies = [{ ref: "root-application", dependsOn: [] }];
  const findings = [];
  const incomplete = [];
  const finish = () => ({
    exitCode: incomplete.length ? 2 : findings.length ? 1 : 0,
    report: makeReport(rootPackage, components, dependencies, findings, []),
    findings,
    incomplete,
    mode: "audit",
  });
  if (!auditPath) {
    block(incomplete, "audit mode requires --audit FILE");
    return finish();
  }
  let data;
  try {
    const text = fs.readFileSync(auditPath, "utf8");
    try {
      data = JSON.parse(text);
    } catch {
      block(incomplete, "audit report is not valid JSON");
    }
  } catch {
    block(incomplete, "audit report is missing or unreadable");
  }
  if (!isPlainObject(data)) {
    if (!incomplete.length) block(incomplete, "audit report is not a JSON object");
    return finish();
  }
  if (data.auditReportVersion !== 2) block(incomplete, "audit report auditReportVersion is not 2");
  if (data.error !== undefined) block(incomplete, "audit report contains an error field");
  const vulnsValid = isPlainObject(data.vulnerabilities);
  if (!vulnsValid) block(incomplete, "audit report vulnerabilities map is missing or malformed");
  const meta = isPlainObject(data.metadata) ? data.metadata.vulnerabilities : null;
  if (!isPlainObject(meta)) {
    block(incomplete, "audit report metadata.vulnerabilities is missing or malformed");
  } else if (
    !AUDIT_FIELDS.every(
      (field) =>
        typeof meta[field] === "number" && Number.isFinite(meta[field]) && meta[field] >= 0,
    )
  ) {
    block(incomplete, "audit report metadata.vulnerabilities counts are missing or non-numeric");
  } else if (vulnsValid && meta.total !== Object.keys(data.vulnerabilities).length) {
    block(
      incomplete,
      `audit report metadata total ${meta.total} does not match ${Object.keys(data.vulnerabilities).length} vulnerability entries`,
    );
  } else if (meta.info + meta.low + meta.moderate + meta.high + meta.critical !== meta.total) {
    block(incomplete, `audit report metadata severity counts do not sum to total ${meta.total}`);
  }
  if (vulnsValid) {
    for (const [packageName, vulnerability] of Object.entries(data.vulnerabilities).sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      if (!isPlainObject(vulnerability)) {
        block(incomplete, "audit report vulnerability entry is malformed", undefined, {
          package: packageName,
        });
        continue;
      }
      const titles = Array.isArray(vulnerability.via)
        ? vulnerability.via
            .map((item) =>
              typeof item === "string"
                ? item
                : isPlainObject(item) && typeof item.title === "string"
                  ? item.title
                  : null,
            )
            .filter(Boolean)
        : [];
      findings.push({
        kind: "audit",
        package: packageName,
        severity: normalizeSeverity(vulnerability.severity),
        ghsas: extractGhsas(vulnerability.via),
        summary: titles.join("; ") || `npm audit vulnerability in ${packageName}`,
      });
    }
  }
  return finish();
}

function walkDirectory(dist, limit) {
  const files = [];
  const visited = new Set();
  let seen = 0;
  let truncated = false;
  const walk = (absoluteDir, relativeDir) => {
    if (truncated) return;
    let realDir;
    try {
      realDir = fs.realpathSync(absoluteDir);
    } catch {
      return;
    }
    if (visited.has(realDir)) return;
    visited.add(realDir);
    let entries;
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (truncated) break;
      seen += 1;
      if (seen > limit) {
        truncated = true;
        break;
      }
      const absolute = path.join(absoluteDir, entry.name);
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk(dist, "");
  files.sort();
  return { files, truncated };
}

function matchArtifactVendored(relativePath, vendored) {
  for (const entry of vendored) {
    const withoutNodeModules = entry.path.startsWith("node_modules/")
      ? entry.path.slice("node_modules/".length)
      : entry.path;
    if (
      relativePath === entry.path ||
      relativePath.endsWith(`/${entry.path}`) ||
      relativePath === withoutNodeModules ||
      relativePath.endsWith(`/${withoutNodeModules}`)
    ) {
      return { entry };
    }
  }
  return NEXT_VENDORED_NAMES.test(relativePath) ? { entry: null } : null;
}

function readMetaTags(html) {
  const tags = new Map();
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const name = /\bname\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (name && content !== undefined) tags.set(name.toLowerCase(), content);
  }
  return tags;
}

function runArtifact({ root, rootPackage, inventories, distPath, rendererPath }) {
  const components = [];
  const dependencies = [{ ref: "root-application", dependsOn: [] }];
  const findings = [];
  const incomplete = [];
  let distExists = false;
  let files = [];
  if (!distPath) {
    block(incomplete, "artifact mode requires --dist DIST");
  } else {
    try {
      distExists = fs.statSync(distPath).isDirectory();
    } catch {
      distExists = false;
    }
    if (!distExists) {
      block(incomplete, "artifact dist directory is missing");
    } else {
      // shortcut: walk caps at 50000 entries and skips symlinks; stream a manifest if builds grow past that.
      const walked = walkDirectory(distPath, WALK_LIMIT);
      files = walked.files;
      if (walked.truncated) block(incomplete, `artifact scan exceeded ${WALK_LIMIT} entries`);
    }
  }
  if (!rendererPath) {
    block(incomplete, "artifact mode requires --renderer PATH");
  } else {
    const rendererDisplay = displayPath(root, rendererPath);
    let bytes;
    try {
      bytes = fs.readFileSync(rendererPath);
    } catch {
      block(incomplete, "renderer artifact missing or unreadable", rendererDisplay);
    }
    if (bytes) {
      if (!bytes.length) {
        block(incomplete, "renderer artifact is empty", rendererDisplay);
      } else {
        const fingerprint = readMetaTags(bytes.toString("utf8")).get(RENDERER_FINGERPRINT_META);
        let rendererVerified = false;
        if (fingerprint === undefined) {
          block(incomplete, "renderer artifact lacks fingerprint meta tag", rendererDisplay);
        } else if (!isValidSha256(fingerprint)) {
          block(incomplete, "renderer fingerprint meta tag is malformed", rendererDisplay);
        } else {
          let expectedFingerprint = null;
          try {
            expectedFingerprint = computeRendererFingerprint(root);
          } catch {
            block(
              incomplete,
              "renderer fingerprint cannot be verified: build/dependency evidence is missing",
              rendererDisplay,
            );
          }
          if (expectedFingerprint !== null) {
            if (expectedFingerprint.toLowerCase() !== fingerprint.toLowerCase()) {
              block(
                incomplete,
                "renderer fingerprint does not match current build/dependency evidence",
                rendererDisplay,
              );
            } else {
              rendererVerified = true;
            }
          }
        }
        const version =
          typeof rootPackage.version === "string" && rootPackage.version
            ? rootPackage.version
            : "0.0.0";
        components.push({
          type: "library",
          "bom-ref": "artifact:renderer",
          name: "livemaid-mermaid-renderer",
          version,
          purl: `pkg:generic/livemaid-mermaid-renderer@${encodeURIComponent(version)}`,
          hashes: [{ alg: "SHA-256", content: sha256(bytes) }],
          properties: [
            prop("path", rendererDisplay),
            prop("scope", "runtime"),
            prop("evidence", rendererVerified ? "verified" : "unknown"),
            prop("hash-basis", "file"),
            prop(
              "advisory-coverage",
              rendererVerified ? "verified-by-dependency-lock" : "unverified",
            ),
          ],
        });
      }
    }
  }
  if (distExists) {
    let matchedVendored = 0;
    const scannedTargets = new Set();
    for (const relativePath of files) {
      const match = matchArtifactVendored(relativePath, inventories.vendored);
      if (!match) continue;
      if (!match.entry) {
        block(incomplete, "unrecognized vendored Next.js compiled file", relativePath);
        continue;
      }
      matchedVendored += 1;
      const entry = match.entry;
      const absolute = path.resolve(distPath, relativePath);
      scannedTargets.add(absolute);
      let bytes;
      try {
        bytes = fs.readFileSync(absolute);
      } catch {
        block(incomplete, "vendored file unreadable", relativePath, { package: entry.package });
        continue;
      }
      recordVendored(
        entry,
        sha256(bytes),
        relativePath,
        `artifact:${relativePath}`,
        components,
        findings,
        incomplete,
      );
    }
    if (!matchedVendored)
      block(incomplete, "no vendored Next.js compiled copies found in dist artifact");
    for (const traceRelative of files.filter((file) => file.endsWith(".nft.json"))) {
      const traceAbsolute = path.join(distPath, traceRelative);
      let trace;
      try {
        trace = JSON.parse(fs.readFileSync(traceAbsolute, "utf8"));
      } catch {
        block(incomplete, "trace file is not valid JSON", traceRelative);
        continue;
      }
      if (!isPlainObject(trace) || !Array.isArray(trace.files)) continue;
      for (const item of trace.files) {
        if (typeof item !== "string" || !TRACE_COMPILED.test(item)) continue;
        // Non-standalone traces resolve compiled dependencies from the project node_modules;
        // standalone traces resolve them inside their own copied tree.
        const resolved = path.resolve(path.dirname(traceAbsolute), item);
        if (!fs.existsSync(resolved)) {
          block(incomplete, "trace references a missing compiled dependency", traceRelative, {
            target: displayPath(root, resolved),
          });
          continue;
        }
        if (scannedTargets.has(resolved)) continue;
        scannedTargets.add(resolved);
        const match = matchArtifactVendored(toPosix(resolved), inventories.vendored);
        if (!match) continue;
        const targetDisplay = displayPath(root, resolved);
        if (!match.entry) {
          block(incomplete, "unrecognized compiled dependency referenced by trace", targetDisplay);
          continue;
        }
        let bytes;
        try {
          bytes = fs.readFileSync(resolved);
        } catch {
          block(
            incomplete,
            "compiled dependency referenced by trace is unreadable",
            targetDisplay,
            {
              package: match.entry.package,
            },
          );
          continue;
        }
        recordVendored(
          match.entry,
          sha256(bytes),
          targetDisplay,
          `artifact:trace:${targetDisplay}`,
          components,
          findings,
          incomplete,
        );
      }
    }
  }
  return {
    exitCode: incomplete.length ? 2 : findings.length ? 1 : 0,
    report: makeReport(rootPackage, components, dependencies, findings, inventories.advisories),
    findings,
    incomplete,
    mode: "artifact",
  };
}

export async function runSecurityCheck(options = {}) {
  const mode = options.mode;
  const root = path.resolve(options.root || process.cwd());
  const rootPackage = readRootPackage(root);
  const incomplete = [];
  if (!["installed", "audit", "artifact"].includes(mode)) {
    block(incomplete, "mode must be installed, audit, or artifact");
    return {
      exitCode: 2,
      report: makeReport(rootPackage, [], [], [], []),
      findings: [],
      incomplete,
      mode: typeof mode === "string" ? mode : "unknown",
    };
  }
  let inventories;
  try {
    inventories = loadInventories({ advisories: options.advisories, vendored: options.vendored });
  } catch (error) {
    block(incomplete, error instanceof Error ? error.message : "inventory could not be loaded");
    return {
      exitCode: 2,
      report: makeReport(rootPackage, [], [], [], []),
      findings: [],
      incomplete,
      mode,
    };
  }
  if (mode === "installed") return runInstalled({ root, rootPackage, inventories });
  if (mode === "audit")
    return runAudit({ rootPackage, auditPath: options.audit ? path.resolve(options.audit) : null });
  return runArtifact({
    root,
    rootPackage,
    inventories,
    distPath: options.dist ? path.resolve(options.dist) : null,
    rendererPath: options.renderer ? path.resolve(options.renderer) : null,
  });
}

function parseArgs(argv) {
  const options = {};
  const flags = {
    "--root": "root",
    "--mode": "mode",
    "--output": "output",
    "--dist": "dist",
    "--renderer": "renderer",
    "--audit": "audit",
    "--advisories": "advisories",
    "--vendored": "vendored",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const key = flags[flag];
    if (!key) return { options, error: `unknown argument ${flag}` };
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      return { options, error: `missing value for ${flag}` };
    options[key] = value;
    index += 1;
  }
  return { options, error: null };
}

function printSummary(result) {
  const lines = [
    "livemaid dependency security check",
    `mode: ${result.mode || "unknown"}`,
    `exit code: ${result.exitCode}`,
    `components: ${result.report.components.length}`,
    `findings: ${result.findings.length}`,
    `incomplete: ${result.incomplete.length}`,
  ];
  const findingLine = (finding) =>
    finding.kind === "advisory"
      ? `- [${finding.severity}] ${finding.ghsa} ${finding.package}@${finding.version} (${finding.path})`
      : finding.kind === "vendored"
        ? `- [vendored] ${(finding.ghsas || []).join(", ") || finding.id} ${finding.package}@${finding.version} (${finding.path})`
        : `- [audit ${finding.severity}] ${finding.package} ${(finding.ghsas || []).join(", ") || "(no GHSA)"}`;
  if (result.findings.length) {
    lines.push("findings:", ...result.findings.slice(0, 60).map(findingLine));
    if (result.findings.length > 60)
      lines.push(`- ... ${result.findings.length - 60} more findings`);
  }
  if (result.incomplete.length) {
    lines.push("incomplete:");
    for (const entry of result.incomplete.slice(0, 60)) {
      const location = [entry.path, entry.package].filter(Boolean).join(" ");
      lines.push(`- ${entry.reason}${location ? ` (${location})` : ""}`);
    }
    if (result.incomplete.length > 60) {
      lines.push(`- ... ${result.incomplete.length - 60} more incomplete entries`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  let result;
  if (parsed.error) {
    result = {
      exitCode: 2,
      report: makeReport({}, [], [], [], []),
      findings: [],
      incomplete: [{ kind: "incomplete", reason: parsed.error }],
      mode: "unknown",
    };
  } else {
    result = await runSecurityCheck(parsed.options);
  }
  if (parsed.options.output) {
    try {
      const outputPath = path.resolve(parsed.options.output);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, `${JSON.stringify(result.report, null, 2)}\n`);
    } catch {
      block(result.incomplete, "could not write output report");
      result.exitCode = 2;
    }
  }
  printSummary(result);
  process.exitCode = result.exitCode;
}

const invokedAsCli =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedAsCli) {
  main().catch(() => {
    process.stderr.write("dependency security check failed with an internal error\n");
    process.exitCode = 2;
  });
}

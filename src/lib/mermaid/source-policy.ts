import * as yaml from "js-yaml";
import { FONT_OPTIONS } from "@/lib/diagrams/constants";

/**
 * Mermaid source policy.
 *
 * Diagram source is authored content. Mermaid honours YAML frontmatter and
 * `%%{init: …}%%` directives, which can override `securityLevel`, swap the label
 * sanitizer (`dompurifyConfig`) or inject `themeCSS`. Those blocks are therefore
 * removed from the render copy and replaced with a bounded, own-property config
 * built here. The stored source is never rewritten.
 */

export const MERMAID_POLICY_VERSION = "245.2";
export const MAX_MERMAID_CODE_BYTES = 512 * 1024;

export class MermaidPolicyError extends Error {
  readonly reason: "policy" | "syntax" | "timeout" | "renderer";
  constructor(reason: "policy" | "syntax" | "timeout" | "renderer", message: string) {
    super(message);
    this.name = "MermaidPolicyError";
    this.reason = reason;
  }
}

export interface PreparedMermaidSource {
  code: string;
  config: Record<string, unknown>;
}

const THEMES = new Set(["default", "forest", "dark", "neutral", "base", "redux"]);
const FONT_VALUES = new Set(FONT_OPTIONS.map((option) => option.value));
const LOOKS = new Set(["classic", "handDrawn"]);
const LAYOUTS = new Set(["dagre"]);
// d3-shape curve names Mermaid documents (see flowcharts.md "curve").
const CURVES = new Set([
  "basis",
  "bumpX",
  "bumpY",
  "cardinal",
  "catmullRom",
  "linear",
  "monotoneX",
  "monotoneY",
  "natural",
  "step",
  "stepAfter",
  "stepBefore",
]);
const FLOWCHART_NUMBER_KEYS = new Set([
  "nodeSpacing",
  "rankSpacing",
  "padding",
  "diagramPadding",
  "wrappingWidth",
]);
const TOP_LEVEL_NUMBER_KEYS = new Set(["fontSize", "handDrawnSeed"]);
const TOP_LEVEL_BOOLEAN_KEYS = new Set(["darkMode", "markdownAutoWrap"]);
const TOP_LEVEL_KEYS = new Set([
  "theme",
  "look",
  "layout",
  "fontFamily",
  "altFontFamily",
  "htmlLabels",
  "flowchart",
  "themeVariables",
  ...TOP_LEVEL_NUMBER_KEYS,
  ...TOP_LEVEL_BOOLEAN_KEYS,
]);

const MAX_DEPTH = 8;
const MAX_NODES = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    key === "__proto__" ||
    key === "constructor" ||
    key === "prototype" ||
    key === "<<" ||
    lower.includes("proto") ||
    lower.includes("constr")
  );
}

/**
 * Walks parsed YAML and rejects aliases, cycles, prototype-pollution keys and
 * values outside the JSON data model. Aliases surface as the same object/array
 * reference appearing twice, which this identity check detects.
 */
function assertDataOnly(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  count: { n: number },
) {
  if (depth > MAX_DEPTH) throw new MermaidPolicyError("policy", "Mermaid config is too deep");
  if (++count.n > MAX_NODES) throw new MermaidPolicyError("policy", "Mermaid config is too large");
  if (value === null || typeof value === "string" || typeof value === "number") return;
  if (typeof value === "boolean") return;
  if (typeof value !== "object") {
    throw new MermaidPolicyError("policy", "Mermaid config contains an unsupported value");
  }
  if (seen.has(value)) {
    throw new MermaidPolicyError("policy", "Mermaid config aliases or cycles are not allowed");
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) assertDataOnly(entry, seen, depth + 1, count);
    return;
  }
  if (!isPlainObject(value)) {
    throw new MermaidPolicyError("policy", "Mermaid config contains a non-plain object");
  }
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key)) {
      throw new MermaidPolicyError("policy", "Mermaid config contains a forbidden key");
    }
    assertDataOnly(value[key], seen, depth + 1, count);
  }
}

function isSafeCssColor(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const v = value.trim();
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return true;
  if (/^rgba?\(\s*[\d\s%,.]+\)$/i.test(v)) return true;
  if (/^hsla?\(\s*[\d\s%,.]+\)$/i.test(v)) return true;
  return /^[a-z]{1,20}$/i.test(v);
}

function isBoundedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isFontFamily(value: unknown): value is string {
  return typeof value === "string" && FONT_VALUES.has(value);
}

function sanitizeThemeVariables(value: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (!isPlainObject(value)) return out;
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key) || !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key)) continue;
    const raw = value[key];
    if (/fontFamily$/i.test(key)) {
      if (isFontFamily(raw)) out[key] = raw;
      continue;
    }
    if (/fontSize$/i.test(key)) {
      if (isBoundedNumber(raw, 1, 200)) out[key] = raw;
      else if (typeof raw === "string" && /^\d{1,3}px$/.test(raw)) out[key] = raw;
      continue;
    }
    if (isSafeCssColor(raw)) out[key] = raw;
  }
  return out;
}

function sanitizeFlowchart(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { htmlLabels: true };
  if (!isPlainObject(value)) return out;
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key)) continue;
    const raw = value[key];
    if (key === "curve" && typeof raw === "string" && CURVES.has(raw)) out.curve = raw;
    else if (key === "htmlLabels") out.htmlLabels = true;
    else if (key === "useMaxWidth" && typeof raw === "boolean") out.useMaxWidth = raw;
    else if (FLOWCHART_NUMBER_KEYS.has(key) && isBoundedNumber(raw, 0, 10000)) out[key] = raw;
  }
  return out;
}

/**
 * Reduces an authored config object to the typed safe subset the app accepts.
 * Everything not understood is dropped; nothing is merged from authoritative
 * Mermaid defaults.
 */
function sanitizeConfig(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(input)) return out;
  for (const key of Object.keys(input)) {
    if (isForbiddenKey(key) || !TOP_LEVEL_KEYS.has(key)) continue;
    const raw = input[key];
    switch (key) {
      case "theme":
        if (typeof raw === "string" && THEMES.has(raw)) out.theme = raw;
        break;
      case "look":
        if (typeof raw === "string" && LOOKS.has(raw)) out.look = raw;
        break;
      case "layout":
        if (typeof raw === "string" && LAYOUTS.has(raw)) out.layout = raw;
        break;
      case "fontFamily":
      case "altFontFamily":
        if (isFontFamily(raw)) out[key] = raw;
        break;
      case "htmlLabels":
        out.htmlLabels = true;
        break;
      case "flowchart":
        out.flowchart = sanitizeFlowchart(raw);
        break;
      case "themeVariables": {
        const vars = sanitizeThemeVariables(raw);
        if (Object.keys(vars).length > 0) out.themeVariables = vars;
        break;
      }
      default:
        if (TOP_LEVEL_NUMBER_KEYS.has(key) && isBoundedNumber(raw, 0, 10000)) out[key] = raw;
        else if (TOP_LEVEL_BOOLEAN_KEYS.has(key) && typeof raw === "boolean") out[key] = raw;
    }
  }
  return out;
}

const FRONTMATTER_RE = /^([^\S\n\r]*)-{3}\s*[\n\r]([\s\S]*?)[\n\r]\1-{3}\s*[\n\r]+/;
const DIRECTIVE_RE =
  /%{2}{\s*(?:(\w+)\s*:|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/gi;

function parseFrontmatter(yamlBody: string): {
  title?: string;
  displayMode?: string;
  config: Record<string, unknown>;
} {
  let parsed: unknown;
  try {
    parsed = yaml.load(yamlBody, { schema: yaml.JSON_SCHEMA });
  } catch {
    throw new MermaidPolicyError("policy", "Mermaid frontmatter is not valid YAML");
  }
  if (parsed === undefined || parsed === null) return { config: {} };
  assertDataOnly(parsed, new WeakSet(), 0, { n: 0 });
  if (!isPlainObject(parsed)) return { config: {} };

  const result: { title?: string; displayMode?: string; config: Record<string, unknown> } = {
    config: sanitizeConfig(parsed.config),
  };
  if (
    typeof parsed.title === "string" &&
    parsed.title.length <= 200 &&
    !/[\r\n]/.test(parsed.title)
  ) {
    result.title = parsed.title;
  }
  if (typeof parsed.displayMode === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(parsed.displayMode)) {
    result.displayMode = parsed.displayMode;
  }
  return result;
}

/** Re-emits only the metadata keys the app keeps, so Mermaid still renders a title. */
function serializeFrontmatter(meta: { title?: string; displayMode?: string }): string {
  if (!meta.title && !meta.displayMode) return "";
  const lines = ["---"];
  if (meta.title) lines.push(`title: ${JSON.stringify(meta.title)}`);
  if (meta.displayMode) lines.push(`displayMode: ${JSON.stringify(meta.displayMode)}`);
  lines.push("---", "");
  return lines.join("\n");
}

function parseDirectives(code: string): { code: string; config: Record<string, unknown> } {
  let config: Record<string, unknown> = {};
  const matches = code.match(DIRECTIVE_RE) ?? [];
  for (const match of matches) {
    const body = match
      .replace(/^%{2}{?/, "")
      .replace(/}%{2}$/, "")
      .trim();
    const colon = body.indexOf(":");
    const type = (colon === -1 ? body : body.slice(0, colon)).trim().toLowerCase();
    const args = colon === -1 ? "" : body.slice(colon + 1).trim();
    if (type === "init" || type === "initialize") {
      if (!args) continue;
      let parsed: unknown;
      try {
        parsed = yaml.load(args, { schema: yaml.JSON_SCHEMA });
      } catch {
        throw new MermaidPolicyError("policy", "Mermaid init directive is not valid YAML");
      }
      assertDataOnly(parsed, new WeakSet(), 0, { n: 0 });
      config = { ...config, ...sanitizeConfig(parsed) };
    }
    // `wrap` and any unknown directive are display hints only; they are removed.
  }
  return { code: code.replace(DIRECTIVE_RE, ""), config };
}

/**
 * Source text must not carry CSS/URL constructs that could fetch resources while
 * Mermaid measures the diagram in its temporary document (before the final SVG
 * is sanitized). Rejecting is safer than rewriting authored syntax.
 */
function assertNoActiveSource(code: string) {
  const lower = code.toLowerCase();
  if (lower.includes("@import") || lower.includes("expression(")) {
    throw new MermaidPolicyError("policy", "Mermaid source may not import CSS");
  }
  if (/url\(\s*(?!['"]?#)/i.test(code)) {
    throw new MermaidPolicyError("policy", "Mermaid source may not load external URLs");
  }
  if (/(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(|\bimage\s*\(\s*['"]/i.test(code)) {
    throw new MermaidPolicyError("policy", "Mermaid source may not load external images");
  }
  if (lower.includes("<script") || lower.includes("<!entity")) {
    throw new MermaidPolicyError("policy", "Mermaid source may not contain script content");
  }
}

/**
 * Extracts the leading YAML frontmatter and `%%{init}%%` directives from authored
 * source, replaces them with a bounded safe config, and returns a render copy
 * whose title metadata survived. The caller's stored source is untouched.
 */
export function prepareMermaidSource(rawCode: string): PreparedMermaidSource {
  if (typeof rawCode !== "string") {
    throw new MermaidPolicyError("policy", "Mermaid source must be text");
  }
  if (new TextEncoder().encode(rawCode).length > MAX_MERMAID_CODE_BYTES) {
    throw new MermaidPolicyError("policy", "Mermaid source is too large");
  }

  let code = rawCode;
  let config: Record<string, unknown> = {};
  let meta: { title?: string; displayMode?: string } = {};

  const frontmatter = code.match(FRONTMATTER_RE);
  if (frontmatter) {
    const parsed = parseFrontmatter(frontmatter[2]);
    config = { ...config, ...parsed.config };
    meta = { title: parsed.title, displayMode: parsed.displayMode };
    code = code.slice(frontmatter[0].length);
  }

  const directives = parseDirectives(code);
  code = directives.code;
  config = { ...config, ...directives.config };

  assertNoActiveSource(code);

  return { code: serializeFrontmatter(meta) + code.trimStart(), config };
}

import * as cssTreeModule from "css-tree";
import DOMPurify from "dompurify";

/**
 * Mermaid SVG policy.
 *
 * Mermaid emits a full SVG document; authored content can reach it through
 * labels, links, class styles, image shapes and foreignObject HTML. The render
 * output is parsed as inert XML, run through DOMPurify, then walked with
 * explicit element/attribute/URL allowlists and a CSS-tree AST pass. Nothing in
 * this module executes or fetches the document.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const MAX_HREF_LENGTH = 2048;
const MAX_RASTER_BYTES = 256 * 1024;
const MAX_RASTER_DIMENSION = 4096;
const MAX_RASTER_PIXELS = 16 * 1024 * 1024;

const DANGEROUS_TAGS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "base",
  "meta",
  "link",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "img",
  "math",
  "template",
  "dialog",
  "handler",
  "listener",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
  "discard",
]);

const FOREIGN_STRUCTURAL = new Set(["span", "div", "p"]);
const FOREIGN_INLINE = new Set(["b", "strong", "i", "em", "u", "s", "br", "code", "a"]);
const FOREIGN_ALLOWED = new Set([...FOREIGN_STRUCTURAL, ...FOREIGN_INLINE]);
const FOREIGN_DANGEROUS = new Set([
  "img",
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "form",
]);

type Purifier = { sanitize: (dirty: string, config?: Record<string, unknown>) => string };
type PurifierFactory = Purifier & ((window: Window) => Purifier);

let boundPurifier: Purifier | null = null;

function getPurifier(): Purifier {
  if (boundPurifier) return boundPurifier;
  const candidate = DOMPurify as unknown as PurifierFactory;
  if (typeof candidate.sanitize === "function") {
    boundPurifier = candidate;
  } else if (typeof window !== "undefined") {
    boundPurifier = candidate(window);
  } else {
    throw new Error("Mermaid SVG sanitizer requires a DOM");
  }
  return boundPurifier;
}

/** Decodes the entity forms that can appear in authored URLs before validation. */
export function decodeUrlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|amp|lt|gt|quot|apos|#39);/gi,
    (match, hex: string | undefined, dec: string | undefined) => {
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      switch (match.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        case "&apos;":
        case "&#39;":
          return "'";
        default:
          return match;
      }
    },
  );
}

/**
 * Accepts only HTTP(S) links on the canonical app origin whose pathname is the
 * app prefix (or below it). Everything else — credentials, controls,
 * backslashes, encoded traversal/separators, protocol-relative and non-app
 * hosts — is rejected.
 */
export function safeDiagramHref(value: string, appBaseUrl: string): string | null {
  if (typeof value !== "string") return null;
  const decoded = decodeUrlEntities(value).trim();
  if (!decoded || decoded.length > MAX_HREF_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  if (decoded.includes("\\") || decoded.startsWith("//")) return null;
  if (/%(?:2e|2f|5c)/i.test(decoded)) return null;
  if (!/^https?:\/\//i.test(decoded) && !decoded.startsWith("/")) return null;

  let base: URL;
  try {
    base = new URL(appBaseUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return null;

  let url: URL;
  try {
    url = new URL(decoded, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin !== base.origin) return null;
  if (url.username || url.password) return null;

  const prefix = base.pathname.replace(/\/+$/, "");
  const pathname = url.pathname;
  if (prefix) {
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  } else if (!pathname.startsWith("/") || pathname.startsWith("//")) {
    return null;
  }
  return url.href;
}

function readUint(bytes: Uint8Array, offset: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + bytes[offset + i];
  return value;
}

function readUintLE(bytes: Uint8Array, offset: number, length: number): number {
  let value = 0;
  for (let i = length - 1; i >= 0; i--) value = value * 256 + bytes[offset + i];
  return value;
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function rasterDimensions(
  mime: "png" | "jpeg" | "webp",
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (mime === "png") {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 24 || signature.some((b, i) => bytes[i] !== b)) return null;
    return { width: readUint(bytes, 16, 4), height: readUint(bytes, 20, 4) };
  }
  if (mime === "jpeg") {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = readUint(bytes, offset + 2, 2);
      if (length < 2) return null;
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { height: readUint(bytes, offset + 5, 2), width: readUint(bytes, offset + 7, 2) };
      }
      offset += 2 + length;
    }
    return null;
  }
  if (bytes.length < 30) return null;
  if (String.fromCharCode(...bytes.slice(0, 4)) !== "RIFF") return null;
  if (String.fromCharCode(...bytes.slice(8, 12)) !== "WEBP") return null;
  const chunk = String.fromCharCode(...bytes.slice(12, 16));
  if (chunk === "VP8 ") {
    return {
      width: readUintLE(bytes, 26, 2) & 0x3fff,
      height: readUintLE(bytes, 28, 2) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    const packed = readUintLE(bytes, 21, 4);
    return { width: (packed & 0x3fff) + 1, height: ((packed >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { width: readUintLE(bytes, 24, 3) + 1, height: readUintLE(bytes, 27, 3) + 1 };
  }
  return null;
}

/**
 * Validates a diagram image URL: canonical base64 PNG/JPEG/WebP only, with the
 * decoded magic bytes agreeing with the declared MIME, bounded byte length,
 * dimensions and pixel count. Remote/blob/file/protocol-relative URLs, SVG and
 * animated data are rejected.
 */
export function isSafeRasterDataUrl(value: string): boolean {
  if (typeof value !== "string" || value.length > MAX_RASTER_BYTES * 2) return false;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim());
  if (!match) return false;
  const mime = match[1].toLowerCase() as "png" | "jpeg" | "webp";
  const bytes = decodeBase64(match[2]);
  if (!bytes || bytes.length === 0 || bytes.length > MAX_RASTER_BYTES) return false;
  const dimensions = rasterDimensions(mime, bytes);
  if (!dimensions) return false;
  const { width, height } = dimensions;
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_RASTER_DIMENSION ||
    height > MAX_RASTER_DIMENSION ||
    width * height > MAX_RASTER_PIXELS
  ) {
    return false;
  }
  return true;
}

type CssList = { remove: (item: unknown) => void };
type CssNode = {
  type: string;
  property?: string;
  name?: string;
  value?: unknown;
  children?: unknown;
};
type CssTree = {
  parse: (css: string, options: Record<string, unknown>) => unknown;
  generate: (ast: unknown) => string;
  walk: (ast: unknown, visitor: Record<string, unknown> | ((node: CssNode) => void)) => void;
};

const CSS = ((cssTreeModule as unknown as { default?: CssTree }).default ??
  (cssTreeModule as unknown as CssTree)) as CssTree;

const FORBIDDEN_CSS_PROPERTIES = new Set(["behavior", "-moz-binding", "src"]);
const FORBIDDEN_AT_RULES = new Set(["import", "font-face", "namespace", "charset", "page"]);
const PRESENTATION_URL_ATTRIBUTES = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "mask-image",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "color-profile",
  "background",
  "background-image",
  "list-style-image",
  "border-image",
  "border-image-source",
]);

function cssUrlIsSafe(url: string): boolean {
  return /^#[A-Za-z_][\w:.-]*$/.test(url.trim());
}

function sameDocumentFragment(value: string): boolean {
  return cssUrlIsSafe(value);
}

function isImageSetFunction(name: unknown): boolean {
  return /^(?:-webkit-)?image-set$/i.test(String(name ?? ""));
}

function cssReferencesAreSameDocument(value: string): boolean {
  if (/image-set\s*\(/i.test(value)) return false;
  let invalid = false;
  const withoutUrls = value.replace(
    /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
    (
      _match,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      const url = doubleQuoted ?? singleQuoted ?? bare ?? "";
      if (!sameDocumentFragment(url)) invalid = true;
      return "";
    },
  );
  if (invalid) return false;
  // A leftover `url(` means the reference was malformed; reject rather than pass it through.
  return !/url\s*\(/i.test(withoutUrls);
}

function declarationIsSafe(node: CssNode): boolean {
  const property = (node.property ?? "").toLowerCase();
  if (!property || FORBIDDEN_CSS_PROPERTIES.has(property)) return false;
  let safe = true;
  CSS.walk(node.value, (child: CssNode) => {
    if (child.type === "Url") {
      const url = typeof child.value === "string" ? child.value : "";
      if (!cssUrlIsSafe(url)) safe = false;
      return;
    }
    if (child.type === "Function" && isImageSetFunction(child.name)) {
      safe = false;
      return;
    }
    // var(--x, url(...)) fallbacks survive parsing as a Raw node, so a Url-only
    // walk would miss the external fetch hidden inside the fallback.
    if (child.type === "Raw" && /url\s*\(|image-set\s*\(/i.test(String(child.value ?? ""))) {
      safe = false;
    }
  });
  return safe;
}

/**
 * Parses CSS with CSS-tree and drops anything that can fetch a resource or run
 * code: @import/@font-face/@namespace, `url()` values that are not same-document
 * fragment references, and known active properties. A stylesheet that cannot be
 * parsed is dropped entirely.
 */
export function sanitizeCss(cssText: string, context: "stylesheet" | "declarationList"): string {
  if (typeof cssText !== "string" || cssText.length === 0 || cssText.length > 256 * 1024) return "";
  let ast: unknown;
  try {
    ast = CSS.parse(cssText, {
      context,
      positions: false,
      onParseError: () => {
        throw new Error("invalid css");
      },
    });
  } catch {
    return "";
  }
  CSS.walk(ast, {
    visit: "Declaration",
    enter(node: CssNode, item: unknown, list: CssList) {
      if (!declarationIsSafe(node)) list.remove(item);
    },
  });
  CSS.walk(ast, {
    visit: "Atrule",
    enter(node: CssNode, item: unknown, list: CssList) {
      const name = (node.name ?? "").toLowerCase();
      if (
        FORBIDDEN_AT_RULES.has(name) ||
        !["media", "keyframes", "layer", "supports"].includes(name)
      ) {
        list.remove(item);
      }
    },
  });
  try {
    return CSS.generate(ast);
  } catch {
    return "";
  }
}

/**
 * Parses sanitized Mermaid output with the inert HTML parser. Mermaid emits
 * HTML-style label markup (`<br>`, entities) inside SVG foreignObject, which is
 * not well-formed XML; the HTML parser accepts it without executing anything,
 * and the resulting SVG subtree is then walked and re-serialized as XML.
 */
function parseSanitizedSvg(svg: string): { document: Document; root: Element } {
  if (/<!(?:doctype|entity)/i.test(svg)) {
    throw new Error("Mermaid SVG may not contain a DTD");
  }
  const document = new DOMParser().parseFromString(
    `<!doctype html><html><body>${svg}</body></html>`,
    "text/html",
  );
  const body = document.body;
  const roots = Array.from(body.children);
  if (roots.length !== 1) throw new Error("Mermaid output must have exactly one root element");
  const root = roots[0];
  if (root.localName.toLowerCase() !== "svg" || root.namespaceURI !== SVG_NS) {
    throw new Error("Mermaid output is not an SVG document");
  }
  return { document, root };
}

function elementAttributes(element: Element): Attr[] {
  return Array.from(element.attributes);
}

function unwrap(element: Element) {
  const parent = element.parentNode;
  if (!parent) return;
  while (element.firstChild) parent.insertBefore(element.firstChild, element);
  parent.removeChild(element);
}

function readHref(element: Element): string | null {
  return element.getAttribute("href") ?? element.getAttributeNS(XLINK_NS, "href");
}

function sanitizeAnchor(element: Element, appBaseUrl: string) {
  const raw = readHref(element);
  const safe = raw === null ? null : safeDiagramHref(raw, appBaseUrl);
  for (const attr of elementAttributes(element)) {
    const name = attr.name.toLowerCase();
    if (name !== "class") element.removeAttributeNode(attr);
  }
  if (!safe) {
    unwrap(element);
    return;
  }
  element.setAttribute("href", safe);
  element.setAttribute("target", "_blank");
  element.setAttribute("rel", "noopener noreferrer");
}

function sanitizeForeignObject(element: Element, appBaseUrl: string) {
  const descendants = Array.from(element.querySelectorAll("*"));
  for (const child of descendants) {
    if (!child.parentNode) continue;
    const tag = child.localName.toLowerCase();
    if (FOREIGN_DANGEROUS.has(tag)) {
      child.remove();
      continue;
    }
    if (!FOREIGN_ALLOWED.has(tag)) {
      unwrap(child);
      continue;
    }
    if (FOREIGN_STRUCTURAL.has(tag)) {
      // Alignment blocks become block-level spans; no authored element identity survives.
      const style = child.getAttribute("style") ?? "";
      const align = /text-align\s*:\s*(left|center|right|start|end|justify)/i.exec(style);
      const span = element.ownerDocument.createElementNS(XHTML_NS, "span");
      if (align) span.setAttribute("style", `display:block;text-align:${align[1].toLowerCase()}`);
      while (child.firstChild) span.appendChild(child.firstChild);
      child.parentNode?.replaceChild(span, child);
      continue;
    }
    const isAnchor = tag === "a";
    for (const attr of elementAttributes(child)) {
      const name = attr.name.toLowerCase();
      if (name === "class") continue;
      if (isAnchor && (name === "href" || attr.namespaceURI === XLINK_NS)) continue;
      if (name === "style") {
        const safe = sanitizeCss(attr.value, "declarationList");
        if (safe) child.setAttribute("style", safe);
        else child.removeAttributeNode(attr);
        continue;
      }
      if (name === "xmlns") continue;
      child.removeAttributeNode(attr);
    }
    if (isAnchor) sanitizeAnchor(child, appBaseUrl);
  }
}

function sanitizeStyleElement(element: Element) {
  const safe = sanitizeCss(element.textContent ?? "", "stylesheet");
  if (safe) element.textContent = safe;
  else element.remove();
}

function attributeIsAllowed(element: Element, attr: Attr): boolean {
  const name = attr.name.toLowerCase();
  if (name.startsWith("on")) return false;
  if (name === "nonce" || name === "ping" || name === "download" || name === "srcset") return false;
  const ns = attr.namespaceURI;
  if (ns && ns !== XLINK_NS && ns !== XML_NS && ns !== XMLNS_NS) return false;
  if (ns === XMLNS_NS) return true;
  const tag = element.localName.toLowerCase();
  if (ns === XLINK_NS) {
    return (
      (attr.localName === "href" && (tag === "a" || tag === "use" || tag === "image")) || false
    );
  }
  return true;
}

/**
 * Shared attribute pass: allowlist, authored style sanitization and
 * same-document-only hrefs. Anchors are handled by `sanitizeAnchor`; image/use
 * hrefs are validated by their tag rules before this runs.
 */
function sanitizeElementAttributes(element: Element) {
  const tag = element.localName.toLowerCase();
  for (const attr of elementAttributes(element)) {
    if (!attributeIsAllowed(element, attr)) {
      element.removeAttributeNode(attr);
      continue;
    }
    const name = attr.name.toLowerCase();
    if (name === "style" || attr.localName === "style") {
      const safe = sanitizeCss(attr.value, "declarationList");
      if (safe) attr.value = safe;
      else element.removeAttributeNode(attr);
      continue;
    }
    const localName = attr.localName.toLowerCase();
    // Paint-server/textPath/gradient hrefs may only point at elements in this
    // same document; an external URL would be an authored fetch.
    if (localName === "href" && tag !== "a" && tag !== "image") {
      if (!sameDocumentFragment(attr.value)) element.removeAttributeNode(attr);
      continue;
    }
    // Presentation attributes (fill, filter, cursor, ...) can carry url(...)
    // references too, bypassing the style/stylesheet CSS sanitizer.
    if (
      PRESENTATION_URL_ATTRIBUTES.has(localName) ||
      /url\s*\(|(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(attr.value)
    ) {
      if (!cssReferencesAreSameDocument(attr.value)) element.removeAttributeNode(attr);
    }
  }
}

function sanitizeSvgTree(root: Element, context: SanitizeContext) {
  const all = [root, ...Array.from(root.getElementsByTagName("*"))];
  for (const element of all) {
    if (!element.parentNode && element !== root) continue;
    if (element === root) {
      sanitizeElementAttributes(element);
      continue;
    }
    const tag = element.localName.toLowerCase();
    const ns = element.namespaceURI;
    if (tag === "foreignobject") {
      if (ns !== SVG_NS) {
        element.remove();
        continue;
      }
      // The foreignObject element itself carries layout/style attributes too;
      // authored `style`/`href` there must not bypass the child pass.
      sanitizeElementAttributes(element);
      sanitizeForeignObject(element, context.appBaseUrl);
      continue;
    }
    if (ns === XHTML_NS) {
      // XHTML inside foreignObject is handled (and allowlisted) there; a stray
      // XHTML node elsewhere in the SVG tree is unwrapped.
      if (!element.closest("foreignObject")) unwrap(element);
      continue;
    }
    if (ns !== SVG_NS) {
      element.remove();
      continue;
    }
    if (DANGEROUS_TAGS.has(tag)) {
      element.remove();
      continue;
    }
    if (tag === "style") {
      sanitizeStyleElement(element);
      continue;
    }
    if (tag === "feimage") {
      element.remove();
      continue;
    }
    if (tag === "use") {
      const href = readHref(element);
      if (!href || !/^#[A-Za-z_][\w:.-]*$/.test(href.trim())) {
        element.remove();
        continue;
      }
    }
    if (tag === "image") {
      const href = readHref(element);
      if (!href || !isSafeRasterDataUrl(href)) {
        element.remove();
        continue;
      }
    }
    if (tag === "a") {
      sanitizeAnchor(element, context.appBaseUrl);
      continue;
    }
    sanitizeElementAttributes(element);
  }
}

export interface SanitizeContext {
  id: string;
  appBaseUrl: string;
  /** Reserved for the document-scoped nonce added after sanitization (#246). */
  styleNonce?: string;
}

/**
 * Parses, purifies and walks Mermaid output. Returns a safe SVG string or throws;
 * callers keep the last-good canvas on failure.
 */
export function sanitizeMermaidSvg(svg: string, context: SanitizeContext): string {
  if (typeof svg !== "string" || svg.length === 0) {
    throw new Error("Mermaid renderer returned no SVG");
  }
  if (svg.length > 8 * 1024 * 1024) {
    throw new Error("Mermaid SVG is too large");
  }
  // Reject a DTD before and after purification; DOMPurify must never be the
  // component that decides whether an external entity is safe.
  if (/<!(?:doctype|entity)/i.test(svg)) {
    throw new Error("Mermaid SVG may not contain a DTD");
  }

  const purified = getPurifier().sanitize(svg, {
    ADD_TAGS: ["foreignObject"],
    ADD_ATTR: ["dominant-baseline"],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    ALLOW_DATA_ATTR: true,
    KEEP_CONTENT: true,
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "select",
      "textarea",
      "base",
      "meta",
      "link",
      "audio",
      "video",
      "source",
      "track",
      "canvas",
      "img",
      "math",
    ],
    FORBID_ATTR: ["nonce", "ping", "download", "srcset"],
  });

  const document = parseSanitizedSvg(purified);
  sanitizeSvgTree(document.root, context);
  const serialized = new XMLSerializer().serializeToString(document.root);
  // Serializing cannot legitimately produce a DTD; assert the invariant anyway.
  if (/<!(?:doctype|entity)/i.test(serialized)) {
    throw new Error("Mermaid SVG serialization produced a DTD");
  }
  return serialized;
}

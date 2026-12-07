// LiveMaid signed-ingress edge signer (#254), loaded by ngx_http_js_module.
//
// The edge is the only component that sees the real connected peer. It canonicalises that peer,
// builds the canonical application-relative target digest and signs one assertion per request.
// Both getters initialise the same request-local variables exactly once; there is no process-wide
// payload cache, no `nocache` and no client-supplied request id.
//
// This mirrors src/lib/security/ingressProtocol.mjs. The gate and application always revalidate
// every byte against the shared Node parser, so a canonicalisation difference here can only cause
// a rejection, never grant trust to a non-canonical value.
import fs from "fs";
import crypto from "crypto";

var KEY_PATH = "/run/secrets/ingress_key";
var CONTEXT = "livemaid-ingress-v1\n";

function fail(message) {
  throw new Error("livemaid ingress: " + message);
}

var KEY = fs.readFileSync(KEY_PATH);
if (!KEY || KEY.length !== 32) fail("ingress key must be exactly 32 bytes");
if (!crypto.createHmac) fail("ngx_http_js_module has no HMAC support");

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function parseIpv4(value) {
  var parts = value.split(".");
  if (parts.length !== 4) return null;
  var octets = [];
  for (var index = 0; index < parts.length; index += 1) {
    var part = parts[index];
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.charAt(0) === "0") return null;
    var octet = parseInt(part, 10);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseIpv6(value) {
  var index;
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return null;
  if (value.indexOf(".") !== -1) {
    if (!/\.[0-9]{1,3}$/.test(value)) return null;
    var lastColon = value.lastIndexOf(":");
    if (lastColon === -1 || value.indexOf(".") < lastColon) return null;
  }
  var doubled = value.split("::");
  if (doubled.length > 2) return null;
  var compressed = doubled.length === 2;
  var head = compressed ? (doubled[0] === "" ? [] : doubled[0].split(":")) : value.split(":");
  var tail = compressed ? (doubled[1] === "" ? [] : doubled[1].split(":")) : [];

  function groupsOf(parts) {
    var groups = [];
    for (var partIndex = 0; partIndex < parts.length; partIndex += 1) {
      var part = parts[partIndex];
      if (part === "") return null;
      if (/^[0-9]{1,3}(?:[.][0-9]{1,3}){3}$/.test(part)) {
        var ipv4 = parseIpv4(part);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1]);
        groups.push((ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  }

  var before = groupsOf(head);
  if (before === null) return null;
  var after = groupsOf(tail);
  if (after === null) return null;
  if (compressed) {
    var missing = 8 - before.length - after.length;
    if (missing < 1) return null;
    var zeros = [];
    for (index = 0; index < missing; index += 1) zeros.push(0);
    return before.concat(zeros, after);
  }
  if (before.length !== 8) return null;
  return before;
}

function formatIpv6(groups) {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return (
      (groups[6] >> 8) +
      "." +
      (groups[6] & 0xff) +
      "." +
      (groups[7] >> 8) +
      "." +
      (groups[7] & 0xff)
    );
  }
  var hex = [];
  var index;
  for (index = 0; index < 8; index += 1) hex.push(groups[index].toString(16));
  var bestStart = -1;
  var bestLength = 0;
  for (var start = 0; start < 8; start += 1) {
    if (hex[start] !== "0") continue;
    var end = start;
    while (end < 8 && hex[end] === "0") end += 1;
    var length = end - start;
    if (length > bestLength && length >= 2) {
      bestStart = start;
      bestLength = length;
    }
    start = end - 1;
  }
  if (bestStart === -1) return hex.join(":");
  var left = hex.slice(0, bestStart).join(":");
  var right = hex.slice(bestStart + bestLength).join(":");
  return left + "::" + right;
}

function canonicalIp(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw !== raw.trim()) fail("peer address");
  if (raw.indexOf("%") !== -1 || raw.charAt(0) === "[" || raw.charAt(raw.length - 1) === "]") {
    fail("peer address");
  }
  var ipv4 = parseIpv4(raw);
  if (ipv4) return ipv4.join(".");
  if (raw.indexOf(":") === -1) fail("peer address");
  var groups = parseIpv6(raw);
  if (!groups) fail("peer address");
  return formatIpv6(groups);
}

function canonicalEscapes(value) {
  var out = "";
  for (var index = 0; index < value.length; index += 1) {
    var char = value.charAt(index);
    if (char !== "%") {
      out += char;
      continue;
    }
    var hex = value.slice(index + 1, index + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail("target escape");
    out += "%" + hex.toUpperCase();
    index += 2;
  }
  return out;
}

function decodeAsciiEscapes(segment) {
  return segment.replace(/%([0-9A-F]{2})/g, function (_, hex) {
    var code = parseInt(hex, 16);
    return code < 0x80 ? String.fromCharCode(code) : "%" + hex;
  });
}

function canonicalTarget(raw, prefix) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) fail("target");
  if (
    raw.charAt(0) !== "/" ||
    raw.indexOf("//") === 0 ||
    raw.indexOf("#") !== -1 ||
    raw.indexOf("\\") !== -1
  ) {
    fail("target");
  }
  for (var index = 0; index < raw.length; index += 1) {
    var code = raw.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) fail("target");
  }
  var queryIndex = raw.indexOf("?");
  var pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  var search = queryIndex === -1 ? "" : raw.slice(queryIndex);
  pathname = canonicalEscapes(pathname);
  search = canonicalEscapes(search);
  var segments = pathname.split("/");
  for (index = 0; index < segments.length; index += 1) {
    var decoded = decodeAsciiEscapes(segments[index]);
    if (decoded === "." || decoded === "..") fail("target");
  }
  if (prefix !== "") {
    if (pathname === prefix) {
      pathname = "/";
    } else if (pathname.indexOf(prefix + "/") === 0) {
      pathname = pathname.slice(prefix.length);
    } else {
      fail("target prefix");
    }
  }
  if (pathname.charAt(0) !== "/") fail("target");
  return pathname + search;
}

function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomNonce() {
  if (
    typeof globalThis !== "undefined" &&
    globalThis.crypto &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    var bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    var out = "";
    for (var index = 0; index < bytes.length; index += 1) {
      var hex = bytes[index].toString(16);
      if (hex.length < 2) hex = "0" + hex;
      out += hex;
    }
    return out;
  }
  if (typeof crypto.randomBytes === "function") return crypto.randomBytes(16).toString("hex");
  fail("no random source");
}

function initialize(r) {
  if (r.variables.livemaid_mac !== undefined && r.variables.livemaid_mac !== "") return;
  var audience = r.variables.livemaid_audience;
  if (!audience || !/^[0-9a-f]{16}$/.test(audience)) fail("audience");
  var prefix = r.variables.livemaid_target_prefix;
  if (prefix === undefined) prefix = "";
  if (prefix !== "" && (prefix.charAt(0) !== "/" || prefix.charAt(prefix.length - 1) === "/")) {
    fail("prefix");
  }

  var nonce = randomNonce();
  var payload = [
    1,
    audience,
    canonicalIp(r.remoteAddress),
    Date.now(),
    r.method.toUpperCase(),
    sha256Hex(canonicalTarget(r.variables.request_uri, prefix)),
    nonce,
  ];
  var encoded = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
  var signature = crypto
    .createHmac("sha256", KEY)
    .update(CONTEXT + encoded, "utf8")
    .digest("base64url");
  r.variables.livemaid_payload = encoded;
  r.variables.livemaid_mac = signature;
}

function assertion(r) {
  initialize(r);
  return r.variables.livemaid_payload;
}

function signature(r) {
  initialize(r);
  return r.variables.livemaid_mac;
}

var ingress = { assertion: assertion, signature: signature };
export default ingress;

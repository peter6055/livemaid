// In-process HTTPS reverse proxy for the deployment security runs (#227, #247).
//
// Terminates TLS (self-signed test cert), forwards the path intact to the app and
// sets the standard forwarded headers a real proxy supplies. It never stitches or
// rewrites paths, so Next's own basePath/matcher behaviour is what gets tested.
//
// #247 additions (opt-in, backward compatible): bind to a specific address, pin the
// certificate to one SNI, reject unknown SNI, enforce the exact Host (421) and overwrite
// client-supplied forwarding headers. These mirror deploy/nginx.conf.template.
import https from "node:https";
import http from "node:http";
import tls from "node:tls";

// Mirror deploy/nginx.conf.template's fallback maps: each value is emitted only
// when the upstream omitted the header, so the nonce CSP, the renderer policy
// and repeated Set-Cookie lines always pass through untouched.
const FALLBACK_HEADERS = {
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};
const FALLBACK_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const EXACT_RENDERER = /^\/(?:[^/]+\/)*renderer\/mermaid[.]html$/;

function applyIngressFallbacks(headers, status, pathname) {
  for (const [name, value] of Object.entries(FALLBACK_HEADERS)) {
    if (headers[name] === undefined) headers[name] = value;
  }
  if (headers["content-security-policy"] === undefined) {
    headers["content-security-policy"] = FALLBACK_CSP;
  }
  if (headers["x-frame-options"] === undefined) {
    // Exact renderer 200 owns its framing policy; every other response is denied.
    const exactRenderer = EXACT_RENDERER.test(pathname.split("?")[0]);
    if (!exactRenderer || status !== 200) headers["x-frame-options"] = "DENY";
  }
}

export async function startHttpsProxy({
  key,
  cert,
  targetPort,
  targetHost = "127.0.0.1",
  port = 0,
  bindAddress = "127.0.0.1",
  serverName = null,
  expectedHost = null,
  overwriteForwarded = false,
}) {
  const secureContext = serverName
    ? tls.createSecureContext({ key, cert, minVersion: "TLSv1.2" })
    : null;
  const server = https.createServer(
    {
      key,
      cert,
      minVersion: "TLSv1.2",
      ...(serverName
        ? {
            SNICallback: (name, callback) =>
              name === serverName
                ? callback(null, secureContext)
                : callback(new Error("unknown SNI")),
          }
        : {}),
    },
    (req, res) => {
      if (expectedHost && req.headers.host !== expectedHost) {
        res.writeHead(421, { "content-type": "text/plain" });
        res.end("misdirected request");
        return;
      }
      const headers = { ...req.headers };
      // Forward the public Host unchanged (like a proxy that terminates TLS but keeps
      // the authority); the backend then sees one coherent origin in Host + XFH.
      headers["x-forwarded-host"] = req.headers.host ?? "";
      headers["x-forwarded-proto"] = "https";
      headers["x-forwarded-port"] = req.headers.host?.includes(":")
        ? req.headers.host.split(":").pop()
        : "443";
      headers["x-forwarded-for"] = overwriteForwarded
        ? String(req.socket.remoteAddress ?? "")
        : headers["x-forwarded-for"]
          ? `${headers["x-forwarded-for"]}, ${req.socket.remoteAddress}`
          : String(req.socket.remoteAddress ?? "");

      const upstream = http.request(
        {
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: req.url,
          headers,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const responseHeaders = { ...upstreamRes.headers };
          applyIngressFallbacks(responseHeaders, status, req.url ?? "/");
          res.writeHead(status, responseHeaders);
          upstreamRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) {
          const headers = { "content-type": "text/plain" };
          applyIngressFallbacks(headers, 502, req.url ?? "/");
          res.writeHead(502, headers);
        }
        res.end("proxy upstream error");
      });
      req.pipe(upstream);
    },
  );

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindAddress, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("proxy did not bind a port");

  return {
    port: address.port,
    address: address.address,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve(undefined));
      }),
  };
}

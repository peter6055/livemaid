// Authenticated HTTPS receiver for the dedicated server-side security alert sink.
//
// It accepts only a POST to a Sentry envelope endpoint carrying the configured public key, then
// records the typed event message/tags/extra as sanitized evidence. It never stores request
// headers (beyond the authentication boolean), cookies, bodies from other paths or credentials.
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

const MAX_BODY = 64 * 1024;

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY) {
        request.destroy(new Error("envelope body exceeded receiver cap"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function parseEnvelope(body) {
  const lines = body.split("\n").filter(Boolean);
  if (lines.length < 3) return null;
  try {
    const itemHeader = JSON.parse(lines[1]);
    if (itemHeader?.type !== "event") return null;
    const event = JSON.parse(lines.slice(2).join("\n"));
    return {
      itemType: itemHeader.type,
      message: typeof event?.message === "string" ? event.message : null,
      tags: event?.tags ?? null,
      extra: event?.extra ?? null,
      eventId: typeof event?.event_id === "string" ? event.event_id : null,
    };
  } catch {
    return null;
  }
}

export async function startSecurityAlertReceiver({
  key,
  cert,
  port,
  captureFile,
  publicKey,
  projectId,
}) {
  fs.mkdirSync(path.dirname(captureFile), { recursive: true });
  const server = https.createServer({ key, cert }, async (request, response) => {
    const authenticated = (request.headers["x-sentry-auth"] ?? "").includes(
      `sentry_key=${publicKey}`,
    );
    const projectMatch = (() => {
      try {
        return new URL(request.url ?? "/", "https://localhost").pathname.match(
          /^\/api\/(\d+)\/envelope\/?$/,
        );
      } catch {
        return null;
      }
    })();
    const expectedProject = String(projectId);
    const isEnvelope =
      request.method === "POST" && projectMatch !== null && projectMatch[1] === expectedProject;
    if (!authenticated || !isEnvelope) {
      response.writeHead(authenticated ? 404 : 401, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    let body = "";
    try {
      body = await readBody(request);
    } catch {
      response.writeHead(413, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    const event = parseEnvelope(body);
    if (!event) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    fs.appendFileSync(
      captureFile,
      `${JSON.stringify({
        authentication: true,
        projectId: projectMatch[1],
        receivedAt: new Date().toISOString(),
        ...event,
      })}\n`,
    );
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function readSecurityAlerts(captureFile) {
  if (!fs.existsSync(captureFile)) return [];
  return fs
    .readFileSync(captureFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

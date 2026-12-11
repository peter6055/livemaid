// Shared bounded JSON-object request reader (#238).
//
// One place owns the media/encoding/byte/UTF-8/JSON/object contract so every custom mutation reads
// its body identically. It counts actual streamed bytes (never trusts Content-Length), cancels an
// overflowing stream without awaiting it, and returns one plain object or throws a RouteAuthError
// with the controlled status.
import { MAX_BODY_BYTES } from "./limits";
import { RouteAuthError } from "@/lib/auth/routeAuth";

export type ReadJsonObjectOptions = {
  maxBytes?: number;
  /** Allow a zero-byte body for bodyless operations such as DELETE; still rejects nonempty fields. */
  allowEmpty?: boolean;
};

const INVALID_JSON = "Invalid JSON object";
const TOO_LARGE = "Request body too large";
const UNSUPPORTED_MEDIA = "Unsupported media type";

function invalid(): RouteAuthError {
  return new RouteAuthError(INVALID_JSON, 400);
}

function tooLarge(): RouteAuthError {
  return new RouteAuthError(TOO_LARGE, 413);
}

function unsupportedMedia(): RouteAuthError {
  return new RouteAuthError(UNSUPPORTED_MEDIA, 415);
}

/** Content-Length is only a hint: a malformed value is a client error, an oversize one is 413. */
function declaredLength(request: Request, maxBytes: number): void {
  const raw = request.headers.get("content-length");
  if (raw === null) return;
  if (!/^\d+$/.test(raw)) throw invalid();
  if (Number(raw) > maxBytes) throw tooLarge();
}

async function readBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      // Cancel best-effort; do not let a hostile/slow stream hold the request open.
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function assertSupportedType(request: Request): void {
  const raw = request.headers.get("content-type");
  if (raw === null) throw unsupportedMedia();
  const [mediaType, ...parameters] = raw.split(";").map((part) => part.trim());
  if (mediaType.toLowerCase() !== "application/json") throw unsupportedMedia();
  for (const parameter of parameters) {
    if (!parameter) continue;
    const [name, value] = parameter.split("=");
    if (name?.trim().toLowerCase() === "charset" && value?.trim().toLowerCase() !== "utf-8") {
      throw unsupportedMedia();
    }
  }
}

function assertSupportedEncoding(request: Request): void {
  const encoding = request.headers.get("content-encoding");
  if (encoding === null) return;
  if (encoding.trim().toLowerCase() !== "identity") throw unsupportedMedia();
}

export async function readJsonObject(
  request: Request,
  options: ReadJsonObjectOptions = {},
): Promise<Record<string, unknown>> {
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;
  declaredLength(request, maxBytes);
  const bytes = await readBytes(request, maxBytes);

  // A bodyless DELETE is allowed without a media type; anything nonempty must be JSON.
  if (bytes.byteLength === 0) {
    if (options.allowEmpty) return {};
    throw invalid();
  }

  assertSupportedType(request);
  assertSupportedEncoding(request);

  if (bytes.byteLength > maxBytes) throw tooLarge();

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid();
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid();
  }
  return parsed as Record<string, unknown>;
}

import { describe, it, expect } from "vitest";
import { readJsonObject } from "@/lib/api/requestBody";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import { MAX_BODY_BYTES } from "@/lib/api/limits";

const URL = "http://localhost/api/test";

function jsonRequest(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new Request(URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

async function rejection(request: Request, options?: { maxBytes?: number; allowEmpty?: boolean }) {
  try {
    await readJsonObject(request, options);
  } catch (error) {
    expect(error).toBeInstanceOf(RouteAuthError);
    return error as RouteAuthError;
  }
  throw new Error("expected readJsonObject to reject");
}

describe("readJsonObject", () => {
  it("accepts a plain JSON object", async () => {
    await expect(readJsonObject(jsonRequest('{"a":1}'))).resolves.toEqual({ a: 1 });
  });

  it("accepts a case-insensitive media type with an optional UTF-8 charset", async () => {
    const request = new Request(URL, {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=UTF-8" },
      body: '{"ok":true}',
    });
    await expect(readJsonObject(request)).resolves.toEqual({ ok: true });
  });

  it("accepts identity content-encoding and rejects compressed encodings", async () => {
    await expect(
      readJsonObject(jsonRequest('{"a":1}', { "content-encoding": "identity" })),
    ).resolves.toEqual({ a: 1 });
    for (const encoding of ["gzip", "br", "deflate", "gzip, br"]) {
      const error = await rejection(jsonRequest('{"a":1}', { "content-encoding": encoding }));
      expect(error.status, encoding).toBe(415);
      expect(error.message).toBe("Unsupported media type");
    }
  });

  it("rejects missing or unsupported media types with 415", async () => {
    const missing = new Request(URL, { method: "POST", body: '{"a":1}' });
    expect((await rejection(missing)).status).toBe(415);

    const text = new Request(URL, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: '{"a":1}',
    });
    expect((await rejection(text)).status).toBe(415);

    const latin = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json; charset=latin1" },
      body: '{"a":1}',
    });
    expect((await rejection(latin)).status).toBe(415);
  });

  it("rejects empty, whitespace, null, array and primitive bodies with 400", async () => {
    for (const body of ["", "   ", "null", "[]", '"x"', "42", "true"]) {
      const error = await rejection(jsonRequest(body));
      expect(error.status, body).toBe(400);
      expect(error.message).toBe("Invalid JSON object");
    }
  });

  it("rejects malformed JSON and non-UTF-8 bytes with 400", async () => {
    expect((await rejection(jsonRequest('{"a":'))).status).toBe(400);
    const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]);
    expect((await rejection(jsonRequest(invalidUtf8))).status).toBe(400);
  });

  it("rejects a declared oversize body before reading it", async () => {
    const request = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "999999999" },
    });
    const error = await rejection(request);
    expect(error.status).toBe(413);
    expect(error.message).toBe("Request body too large");
  });

  it("enforces the exact byte cap and cap+1 without trusting Content-Length", async () => {
    const exact = '{"a":"bc"}'; // 10 bytes
    expect((await readJsonObject(jsonRequest(exact), { maxBytes: 10 })).a).toBe("bc");
    const error = await rejection(jsonRequest(exact), { maxBytes: 9 });
    expect(error.status).toBe(413);
  });

  it("counts multibyte bytes, not UTF-16 code units", async () => {
    const body = '{"a":"é"}'; // 10 UTF-8 bytes, 9 UTF-16 code units
    expect(Buffer.byteLength(body, "utf8")).toBe(10);
    expect(body.length).toBe(9);
    expect((await readJsonObject(jsonRequest(body), { maxBytes: 10 })).a).toBe("é");
    expect((await rejection(jsonRequest(body), { maxBytes: 9 })).status).toBe(413);
  });

  it("enforces the default 1 MiB cap", async () => {
    const payload = `{"a":"${"x".repeat(MAX_BODY_BYTES)}"}`;
    expect((await rejection(jsonRequest(payload))).status).toBe(413);
  });

  it("counts streamed chunks without a Content-Length and ignores an understated header", async () => {
    const chunked = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":'));
          controller.enqueue(new TextEncoder().encode("1}"));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    await expect(readJsonObject(chunked)).resolves.toEqual({ a: 1 });

    // The header claims 5 bytes; the stream actually carries more than the cap.
    const understated = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "5" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":"'));
          controller.enqueue(new TextEncoder().encode("x".repeat(64)));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await rejection(understated, { maxBytes: 32 })).status).toBe(413);
  });

  it("cancels an overflowing stream instead of hanging", async () => {
    let cancelled = false;
    const overflowing = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(64)));
        },
        cancel() {
          cancelled = true;
        },
      }),
      duplex: "half",
    } as RequestInit);

    await expect(readJsonObject(overflowing, { maxBytes: 16 })).rejects.toMatchObject({
      status: 413,
    });
    // The reader cancels best-effort; no indefinite await on the source.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it("allows a zero-byte body only when allowEmpty is set", async () => {
    const bodyless = new Request(URL, { method: "DELETE" });
    await expect(readJsonObject(bodyless, { allowEmpty: true })).resolves.toEqual({});
    expect((await rejection(bodyless)).status).toBe(400);

    // An explicit empty JSON object is allowed too; routes still reject nonempty fields.
    await expect(readJsonObject(jsonRequest("{}"), { allowEmpty: true })).resolves.toEqual({});
    await expect(
      readJsonObject(jsonRequest('{"name":"x"}'), { allowEmpty: true }),
    ).resolves.toEqual({ name: "x" });
    // Whitespace is not "zero bytes".
    expect((await rejection(jsonRequest("   "), { allowEmpty: true })).status).toBe(400);
  });
});

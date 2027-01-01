import { describe, expect, it } from "vitest";
import {
  finalizeSessionCookies,
  matchesSessionCookie,
  type SessionCookieDescriptor,
} from "@/lib/auth/sessionCookies";

const descriptor: SessionCookieDescriptor = {
  name: "livemaid.abc1234567890ab.session-token",
  path: "/livemaid",
  secure: true,
};

const protocol = "livemaid.abc1234567890ab.csrf-token";

function requestWith(...cookies: string[]): Request {
  return new Request("https://example.com/livemaid/workspace/1", {
    headers: { cookie: cookies.join("; ") },
  });
}

function responseWith(...lines: string[]): Response {
  const headers = new Headers();
  for (const line of lines) headers.append("set-cookie", line);
  return new Response("body", { status: 200, headers });
}

function attributes(line: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const part of line.split(";").slice(1)) {
    const [key, ...value] = part.trim().split("=");
    parsed[key.toLowerCase()] = value.join("=");
  }
  return parsed;
}

function setCookies(response: Response): string[] {
  return response.headers.getSetCookie();
}

function sessionLines(response: Response): string[] {
  return setCookies(response).filter((line) =>
    matchesSessionCookie(line.split("=", 1)[0], descriptor.name),
  );
}

describe("session cookie finalizer", () => {
  it("clear expires the base and every incoming chunk at the descriptor scope", async () => {
    const response = finalizeSessionCookies(
      requestWith(
        `${descriptor.name}=base`,
        `${descriptor.name}.0=chunk-zero`,
        `${descriptor.name}.1=chunk-one`,
        `${descriptor.name}.nonnumeric=tail`,
        `${protocol}=protocol`,
        "unrelated=keep",
      ),
      responseWith(`${descriptor.name}.0=fresh`, `${protocol}=protocol`, "unrelated=keep"),
      descriptor,
      { kind: "clear" },
    );

    expect(setCookies(response)).toContain(`${protocol}=protocol`);
    expect(setCookies(response)).toContain("unrelated=keep");

    const cleared = sessionLines(response);
    const names = cleared.map((line) => line.split("=", 1)[0]).sort();
    expect(names).toEqual(
      [
        descriptor.name,
        `${descriptor.name}.0`,
        `${descriptor.name}.1`,
        `${descriptor.name}.nonnumeric`,
      ].sort(),
    );
    for (const line of cleared) {
      expect(line.split("=", 2)[1].split(";")[0], "no issued credential after clear").toBe("");
      const attrs = attributes(line);
      expect(attrs["max-age"]).toBe("0");
      expect(attrs.path).toBe("/livemaid");
      expect(attrs.path).not.toContain("/api/auth");
      expect(attrs.domain).toBeUndefined();
      expect(attrs.httponly).toBeDefined();
      expect(attrs.samesite).toBe("Lax");
      expect(attrs.secure).toBeDefined();
    }
  });

  it("issue keeps the descriptor scope and expires stale tails", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 3_600;
    const response = finalizeSessionCookies(
      requestWith(`${descriptor.name}.0=old`, `${descriptor.name}.9=stale`),
      responseWith(
        `${descriptor.name}.0=fresh; Path=/livemaid; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
        `${protocol}=protocol`,
      ),
      descriptor,
      { kind: "issue", expiresAt },
    );

    const issued = setCookies(response).find((line) => line.startsWith(`${descriptor.name}.0=`))!;
    const issuedAttributes = attributes(issued);
    expect(issuedAttributes.path).toBe("/livemaid");
    expect(issuedAttributes.expires).toBe(new Date(expiresAt * 1000).toUTCString());
    expect(Number(issuedAttributes["max-age"])).toBeGreaterThanOrEqual(3_595);
    expect(Number(issuedAttributes["max-age"])).toBeLessThanOrEqual(3_602);

    const stale = setCookies(response).find((line) => line.startsWith(`${descriptor.name}.9=`))!;
    expect(stale).toBeTruthy();
    expect(attributes(stale).path).toBe("/livemaid");
    expect(attributes(stale)["max-age"]).toBe("0");

    expect(setCookies(response)).toContain(`${protocol}=protocol`);
  });

  it("preserve discards a staged session change without expiring browser credentials", async () => {
    const response = finalizeSessionCookies(
      requestWith(`${descriptor.name}=existing`),
      responseWith(`${descriptor.name}=staged-renewal`, `${protocol}=protocol`),
      descriptor,
      { kind: "preserve" },
    );

    expect(sessionLines(response)).toEqual([]);
    expect(setCookies(response)).toEqual([`${protocol}=protocol`]);
    expect(setCookies(response).some((line) => line.includes("Max-Age=0"))).toBe(false);
  });
});

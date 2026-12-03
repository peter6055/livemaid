import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { createAuthConfig } from "@/lib/auth/config";

describe("authorized callback", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = "test-secret";
  });

  async function call(path: string, signedIn: boolean) {
    const config = await createAuthConfig();
    const request = new NextRequest(`http://localhost:3434${path}`);
    const result = await config.callbacks!.authorized!({
      request,
      auth: signedIn
        ? ({ user: { id: "user-1" }, expires: new Date().toISOString() } as never)
        : null,
    });
    return result;
  }

  it("returns 401 JSON for an unauthenticated API request", async () => {
    const result = await call("/api/diagrams", false);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    expect(await (result as Response).json()).toEqual({ error: "Unauthorized" });
  });

  it("redirects unauthenticated page requests (false → sign-in page)", async () => {
    expect(await call("/editor/abc", false)).toBe(false);
  });

  it("allows signed-in requests and the public auth endpoints", async () => {
    expect(await call("/api/diagrams", true)).toBe(true);
    expect(await call("/api/auth/session", false)).toBe(true);
    expect(await call("/login", false)).toBe(true);
  });
});

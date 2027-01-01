import { describe, it, expect, vi, afterEach } from "vitest";
import { getLoginRedirect, safeRedirectPath, loginPath } from "@/lib/auth/redirects";

vi.mock("@/lib/auth", () => ({ isAuthEnabled: () => false }));
vi.mock("next/server", async () => ({
  ...(await vi.importActual<typeof import("next/server")>("next/server")),
  connection: async () => {},
}));

afterEach(() => vi.unstubAllEnvs());

import LoginPage from "@/app/login/page";

describe("login redirect target", () => {
  it.each(["/workspace/ws-1/editor/d-1", "/dashboard?tab=recent"])(
    "keeps the same-app path %s",
    (path) => {
      expect(safeRedirectPath(path)).toBe(path);
      expect(loginPath(path)).toBe(`/login?redirect=${encodeURIComponent(path)}`);
    },
  );

  it.each(["https://evil.test", "//evil.test", "/\\evil.test", "/a\nb", "", null])(
    "rejects %s",
    (path) => {
      expect(safeRedirectPath(path)).toBeNull();
      expect(loginPath(path)).toBe("/login");
    },
  );

  it("drops the default landing page and the login page itself", () => {
    expect(loginPath("/")).toBe("/login");
    expect(loginPath("/login")).toBe("/login");
    expect(loginPath("/login?reason=expired")).toBe("/login");
  });

  it("keeps the expired reason alongside the redirect target", () => {
    expect(loginPath("/dashboard", "expired")).toBe("/login?reason=expired&redirect=%2Fdashboard");
  });

  it("strips the reverse-proxy prefix so the callback target is not prefixed twice", () => {
    vi.stubEnv("BASE_URL", "https://example.test/livemaid");

    expect(safeRedirectPath("/livemaid/workspace/ws-1")).toBe("/workspace/ws-1");
    expect(loginPath("/livemaid/workspace/ws-1?tab=code")).toBe(
      "/login?redirect=%2Fworkspace%2Fws-1%3Ftab%3Dcode",
    );
    expect(safeRedirectPath("/livemaid//evil.test")).toBeNull();
  });
});

describe("already signed in", () => {
  const session = { user: { id: "u1" } } as Parameters<typeof getLoginRedirect>[0];

  it("continues to the redirect target", () => {
    expect(getLoginRedirect(session, true, "/workspace/ws-1/editor/d-1")).toBe(
      "/workspace/ws-1/editor/d-1",
    );
  });

  it("falls back to the dashboard without a usable target", () => {
    expect(getLoginRedirect(session, true)).toBe("/");
    expect(getLoginRedirect(session, true, "/login?reason=expired")).toBe("/");
    expect(getLoginRedirect(session, true, "//evil.test")).toBe("/");
  });

  it("does not redirect anonymous visitors or standalone mode", () => {
    expect(getLoginRedirect(null, true, "/dashboard")).toBeNull();
    expect(getLoginRedirect({ user: {} } as typeof session, true, "/dashboard")).toBeNull();
    expect(getLoginRedirect(session, false, "/dashboard")).toBeNull();
  });
});

describe("login page", () => {
  it("redirects to the app home when auth is disabled", async () => {
    await expect(LoginPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      digest: "NEXT_REDIRECT;replace;/;307;",
    });
  });
});

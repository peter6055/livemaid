import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ isAuthEnabled: () => false }));
vi.mock("next/server", async () => ({
  ...(await vi.importActual<typeof import("next/server")>("next/server")),
  connection: async () => {},
}));

import LoginPage from "@/app/login/page";

describe("login page", () => {
  it("redirects to the app home when auth is disabled", async () => {
    await expect(LoginPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({
      digest: "NEXT_REDIRECT;replace;/;307;",
    });
  });
});

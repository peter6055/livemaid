import { test, expect } from "@playwright/test";
import { MongoClient, ObjectId } from "mongodb";
import { authBaseUrl, seedWorkspace, signInAs, signSessionToken } from "./auth-helpers";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";

const policy = getCookiePolicy(authBaseUrl());
const sessionCookie = policy.sessionName;
const sessionCookiePattern = new RegExp(
  `^${sessionCookie.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.\\d+)?$`,
);
type Revocation = "deactivated user" | "deleted user" | "removed membership";

async function revoke(userId: string, reason: Revocation) {
  const client = new MongoClient(process.env.MONGODB_URI!);
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to modify non-test database "${db.databaseName}"`);
    }
    const _id = new ObjectId(userId);
    if (reason === "deactivated user") {
      await db.collection("users").updateOne({ _id }, { $set: { active: false } });
    } else if (reason === "deleted user") {
      await db.collection("users").deleteOne({ _id });
    } else {
      await db.collection("memberships").deleteMany({ userId: _id });
    }
  } finally {
    await client.close();
  }
}

test.describe("session revocation", () => {
  for (const reason of ["deactivated user", "deleted user", "removed membership"] as const) {
    for (const transport of ["page", "chunked API"] as const) {
      test(`${reason}: ${transport} clears the browser credential`, async ({ page }, testInfo) => {
        const seeded = await seedWorkspace({ role: "member" });
        await signInAs(page, seeded);
        await page
          .context()
          .addCookies([{ name: "unrelated", value: "keep", url: `${authBaseUrl()}/` }]);
        await page.goto(`/workspace/${seeded.workspaceId}`);
        await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("active-session.png") });
        expect(
          (await page.context().cookies()).some((cookie) => sessionCookiePattern.test(cookie.name)),
        ).toBe(true);

        // Freeze the browser on a public page so background requests cannot revoke it early.
        await page.goto("/health");
        if (transport === "chunked API") {
          const token = await signSessionToken(seeded);
          await page.context().clearCookies({ name: sessionCookiePattern });
          const midpoint = Math.ceil(token.length / 2);
          await page.context().addCookies(
            [token.slice(0, midpoint), token.slice(midpoint)].map((value, index) => ({
              name: `${sessionCookie}.${index}`,
              value,
              url: `${authBaseUrl()}/`,
              httpOnly: true,
              secure: false,
              sameSite: "Lax" as const,
            })),
          );
        }
        await revoke(seeded.userId, reason);

        if (transport === "chunked API") {
          const result = await page.evaluate(async () => {
            const response = await fetch("/api/diagrams");
            return { status: response.status, body: await response.json() };
          });
          expect(result).toEqual({ status: 401, body: { error: "Unauthorized" } });
        } else {
          await page.goto(`/workspace/${seeded.workspaceId}`);
          await page.waitForURL(/\/login(\?|$)/);
        }

        const cookies = await page.context().cookies();
        expect(cookies.filter((cookie) => sessionCookiePattern.test(cookie.name))).toEqual([]);
        expect(cookies.find((cookie) => cookie.name === "unrelated")?.value).toBe("keep");
        await page.goto(`/workspace/${seeded.workspaceId}`);
        await expect(page).toHaveURL(/\/login(\?|$)/);
        await expect(page.getByRole("heading", { name: "Sign in to LiveMaid" })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("revoked-session.png") });
      });
    }
  }
});

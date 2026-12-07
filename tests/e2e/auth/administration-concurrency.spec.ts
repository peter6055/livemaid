// Administration race conditions RC-01 … RC-06 (private planning issue #227, section 5.B).
//
// Real HTTP against the auth-mode `next dev` server and a real disposable MongoDB. Two
// synchronized requests per iteration, five iterations each, a fresh workspace per
// iteration. The invariant under test is: after the race at least one usable admin must
// remain, at least one operation must fail, and no success audit may describe an
// operation that did not happen.
import { test, expect } from "@playwright/test";
import { ObjectId } from "mongodb";
import {
  auditRowsIn,
  findMembership,
  seedWorkspace,
  setUserActive,
  signedApi,
  uniqueName,
  withTestDb,
} from "./security-fixtures";

type Ctx = { workspaces: string[]; users: string[] };
const newCtx = (): Ctx => ({ workspaces: [], users: [] });

async function seed(ctx: Ctx, options: Parameters<typeof seedWorkspace>[0] = {}) {
  const seeded = await seedWorkspace(options);
  ctx.users.push(seeded.userId);
  ctx.workspaces.push(seeded.workspaceId);
  return seeded;
}

async function cleanup(ctx: Ctx): Promise<void> {
  const workspaceIds = [...new Set(ctx.workspaces)].map((id) => new ObjectId(id));
  const userIds = [...new Set(ctx.users)].map((id) => new ObjectId(id));
  await withTestDb(async (db) => {
    await db.collection("auditLogs").deleteMany({
      $or: [{ workspaceId: { $in: ctx.workspaces } }, { actorId: { $in: ctx.users } }],
    });
    if (workspaceIds.length > 0) {
      await db.collection("memberships").deleteMany({ workspaceId: { $in: workspaceIds } });
      await db.collection("workspaces").deleteMany({ _id: { $in: workspaceIds } });
    }
    if (userIds.length > 0) {
      await db.collection("users").deleteMany({ _id: { $in: userIds } });
    }
  });
}

async function usableAdminCount(workspaceId: string): Promise<number> {
  return withTestDb(async (db) => {
    const rows = await db
      .collection("memberships")
      .find({ workspaceId: new ObjectId(workspaceId), role: "admin", status: "active" })
      .toArray();
    let count = 0;
    for (const row of rows) {
      if (!row.userId) continue;
      const user = await db.collection("users").findOne({ _id: row.userId });
      if (user && user.active !== false) count += 1;
    }
    return count;
  });
}

async function membershipIdOf(userId: string, workspaceId: string): Promise<string> {
  const membership = await findMembership(userId, workspaceId);
  expect(membership, `no active membership ${userId}@${workspaceId}`).not.toBeNull();
  return (membership!._id as ObjectId).toHexString();
}

/** Two active memberships for one user/workspace would mean the unique index is missing. */
async function duplicateActiveMemberships(workspaceId: string): Promise<number> {
  const rows = await withTestDb((db) =>
    db
      .collection("memberships")
      .aggregate([
        { $match: { workspaceId: new ObjectId(workspaceId), status: "active" } },
        { $group: { _id: { userId: "$userId", workspaceId: "$workspaceId" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
      ])
      .toArray(),
  );
  return rows.length;
}

async function successAuditCount(workspaceId: string): Promise<number> {
  const rows = await auditRowsIn(workspaceId);
  return rows.filter((row) =>
    ["membership.role_change", "membership.remove", "user.active_change"].includes(
      row.action as string,
    ),
  ).length;
}

test.describe("administration concurrency (RC)", () => {
  let ctx: Ctx;

  test.beforeEach(() => {
    ctx = newCtx();
  });

  test.afterEach(async () => {
    await cleanup(ctx);
  });

  test("RC-01: simultaneous demotion of two distinct admins keeps one active admin", async ({
    playwright,
  }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const a = await seed(ctx, { role: "admin" });
      const b = await seed(ctx, { role: "admin", workspaceId: a.workspaceId });
      const aApi = await signedApi(playwright, a);
      const bApi = await signedApi(playwright, b);
      const aId = await membershipIdOf(a.userId, a.workspaceId);
      const bId = await membershipIdOf(b.userId, a.workspaceId);

      const [ra, rb] = await Promise.all([
        aApi.patch(`/api/workspace/${a.workspaceId}/members/${bId}`, { data: { role: "member" } }),
        bApi.patch(`/api/workspace/${a.workspaceId}/members/${aId}`, { data: { role: "member" } }),
      ]);
      const statuses = [ra.status(), rb.status()];
      const bodies = [await ra.text(), await rb.text()];
      const usable = await usableAdminCount(a.workspaceId);
      const successes = statuses.filter((status) => status === 204).length;
      const audit = await successAuditCount(a.workspaceId);
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} usableAdmins=${usable} audit=${audit}`,
      );

      expect
        .soft(
          usable,
          `iteration ${iteration}: zero usable admins after race (statuses ${JSON.stringify(statuses)})`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          statuses.filter((status) => status >= 400).length,
          `iteration ${iteration}: both demotions succeeded ${JSON.stringify(bodies)}`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          audit,
          `iteration ${iteration}: success audit count ${audit} != successes ${successes}`,
        )
        .toBe(successes);
      expect
        .soft(
          await duplicateActiveMemberships(a.workspaceId),
          `iteration ${iteration}: duplicate active memberships`,
        )
        .toBe(0);
    }
    console.log(`[RC-01] ${observations.join(" | ")}`);
  });

  test("RC-02: simultaneous removal of two admins keeps one active admin", async ({
    playwright,
  }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const a = await seed(ctx, { role: "admin" });
      const b = await seed(ctx, { role: "admin", workspaceId: a.workspaceId });
      const aApi = await signedApi(playwright, a);
      const bApi = await signedApi(playwright, b);
      const aId = await membershipIdOf(a.userId, a.workspaceId);
      const bId = await membershipIdOf(b.userId, a.workspaceId);

      const [ra, rb] = await Promise.all([
        aApi.delete(`/api/workspace/${a.workspaceId}/members/${bId}`),
        bApi.delete(`/api/workspace/${a.workspaceId}/members/${aId}`),
      ]);
      const statuses = [ra.status(), rb.status()];
      const bodies = [await ra.text(), await rb.text()];
      const usable = await usableAdminCount(a.workspaceId);
      const successes = statuses.filter((status) => status === 204).length;
      const audit = await successAuditCount(a.workspaceId);
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} usableAdmins=${usable} audit=${audit}`,
      );

      expect
        .soft(
          usable,
          `iteration ${iteration}: zero usable admins after removals (statuses ${JSON.stringify(statuses)})`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          statuses.filter((status) => status >= 400).length,
          `iteration ${iteration}: both removals succeeded ${JSON.stringify(bodies)}`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          audit,
          `iteration ${iteration}: success audit count ${audit} != successes ${successes}`,
        )
        .toBe(successes);
      expect
        .soft(
          await duplicateActiveMemberships(a.workspaceId),
          `iteration ${iteration}: duplicate active memberships`,
        )
        .toBe(0);
    }
    console.log(`[RC-02] ${observations.join(" | ")}`);
  });

  test("RC-03: mixed demote/deactivate pair keeps one active admin", async ({ playwright }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const a = await seed(ctx, { role: "admin" });
      const b = await seed(ctx, { role: "admin", workspaceId: a.workspaceId });
      const aApi = await signedApi(playwright, a);
      const bApi = await signedApi(playwright, b);
      const aId = await membershipIdOf(a.userId, a.workspaceId);
      const bId = await membershipIdOf(b.userId, a.workspaceId);

      const [ra, rb] = await Promise.all([
        aApi.patch(`/api/workspace/${a.workspaceId}/members/${bId}`, { data: { role: "member" } }),
        bApi.patch(`/api/workspace/${a.workspaceId}/members/${aId}`, { data: { active: false } }),
      ]);
      const statuses = [ra.status(), rb.status()];
      const bodies = [await ra.text(), await rb.text()];
      const usable = await usableAdminCount(a.workspaceId);
      const successes = statuses.filter((status) => status === 204).length;
      const audit = await successAuditCount(a.workspaceId);
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} usableAdmins=${usable} audit=${audit}`,
      );

      expect
        .soft(
          usable,
          `iteration ${iteration}: zero usable admins after demote/deactivate (statuses ${JSON.stringify(statuses)})`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          statuses.filter((status) => status >= 400).length,
          `iteration ${iteration}: both mixed operations succeeded ${JSON.stringify(bodies)}`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          audit,
          `iteration ${iteration}: success audit count ${audit} != successes ${successes}`,
        )
        .toBe(successes);
      expect
        .soft(
          await duplicateActiveMemberships(a.workspaceId),
          `iteration ${iteration}: duplicate active memberships`,
        )
        .toBe(0);
    }
    console.log(`[RC-03] ${observations.join(" | ")}`);
  });

  test("RC-04: concurrent normalized duplicate invites create exactly one pending invite", async ({
    playwright,
  }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const admin = await seed(ctx, { role: "admin" });
      const api = await signedApi(playwright, admin);
      const email = `${uniqueName("race")}@example.test`;
      const variants = [` ${email.toUpperCase()} `, email, `  ${email}  `];

      const responses = await Promise.all(
        variants.map((variant) =>
          api.post(`/api/workspace/${admin.workspaceId}/members`, {
            data: { email: variant, role: "member" },
          }),
        ),
      );
      const statuses = responses.map((res) => res.status());
      await Promise.all(responses.map((res) => res.text()));
      const pending = await withTestDb(async (db) =>
        db.collection("memberships").countDocuments({
          workspaceId: new ObjectId(admin.workspaceId),
          invitedEmail: email,
          status: "pending",
        }),
      );
      const audit = (await auditRowsIn(admin.workspaceId)).filter(
        (row) => row.action === "membership.invite",
      ).length;
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} pending=${pending}`,
      );

      expect.soft(pending, `iteration ${iteration}: pending rows ${pending} != 1`).toBe(1);
      expect
        .soft(
          statuses.filter((status) => status === 201).length,
          `iteration ${iteration}: accepted invites ${JSON.stringify(statuses)}`,
        )
        .toBe(1);
      expect
        .soft(
          statuses.filter((status) => status === 409).length,
          `iteration ${iteration}: duplicate conflicts ${JSON.stringify(statuses)}`,
        )
        .toBe(2);
      expect.soft(audit, `iteration ${iteration}: invite success audit ${audit} != 1`).toBe(1);
    }
    console.log(`[RC-04] ${observations.join(" | ")}`);
  });

  test("RC-05: concurrent demote + promote keeps one active admin and consistent roles", async ({
    playwright,
  }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const a = await seed(ctx, { role: "admin" });
      const b = await seed(ctx, { role: "admin", workspaceId: a.workspaceId });
      const c = await seed(ctx, { role: "member", workspaceId: a.workspaceId });
      const api = await signedApi(playwright, a);
      const bId = await membershipIdOf(b.userId, a.workspaceId);
      const cId = await membershipIdOf(c.userId, a.workspaceId);

      const [demote, promote] = await Promise.all([
        api.patch(`/api/workspace/${a.workspaceId}/members/${bId}`, { data: { role: "member" } }),
        api.patch(`/api/workspace/${a.workspaceId}/members/${cId}`, { data: { role: "admin" } }),
      ]);
      const statuses = [demote.status(), promote.status()];
      const bodies = [await demote.text(), await promote.text()];
      const usable = await usableAdminCount(a.workspaceId);
      const successes = statuses.filter((status) => status === 204).length;
      const audit = await successAuditCount(a.workspaceId);
      const roles = [
        ((await findMembership(a.userId, a.workspaceId))?.role as string) ?? "none",
        ((await findMembership(b.userId, a.workspaceId))?.role as string) ?? "none",
        ((await findMembership(c.userId, a.workspaceId))?.role as string) ?? "none",
      ];
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} roles=${JSON.stringify(roles)} usableAdmins=${usable}`,
      );

      expect.soft(usable, `iteration ${iteration}: zero usable admins`).toBeGreaterThanOrEqual(1);
      expect
        .soft(
          audit,
          `iteration ${iteration}: success audit count ${audit} != successes ${successes}`,
        )
        .toBe(successes);
      // A 204 must be reflected in state; a 4xx must not be.
      if (statuses[0] === 204) {
        expect.soft(roles[1], `iteration ${iteration}: demote reported success`).toBe("member");
      } else {
        expect.soft(roles[1], `iteration ${iteration}: failed demote changed role`).toBe("admin");
      }
      if (statuses[1] === 204) {
        expect.soft(roles[2], `iteration ${iteration}: promote reported success`).toBe("admin");
      } else {
        expect.soft(roles[2], `iteration ${iteration}: failed promote changed role`).toBe("member");
      }
      expect
        .soft(
          await duplicateActiveMemberships(a.workspaceId),
          `iteration ${iteration}: duplicate active memberships`,
        )
        .toBe(0);
    }
    console.log(`[RC-05] ${observations.join(" | ")}`);
  });

  test("RC-06: simultaneous deactivation of both admins keeps one usable admin", async ({
    playwright,
  }) => {
    const observations: string[] = [];
    for (let iteration = 1; iteration <= 5; iteration += 1) {
      const a = await seed(ctx, { role: "admin" });
      const b = await seed(ctx, { role: "admin", workspaceId: a.workspaceId });
      const aApi = await signedApi(playwright, a);
      const bApi = await signedApi(playwright, b);
      const aId = await membershipIdOf(a.userId, a.workspaceId);
      const bId = await membershipIdOf(b.userId, a.workspaceId);

      const [ra, rb] = await Promise.all([
        aApi.patch(`/api/workspace/${a.workspaceId}/members/${bId}`, { data: { active: false } }),
        bApi.patch(`/api/workspace/${a.workspaceId}/members/${aId}`, { data: { active: false } }),
      ]);
      const statuses = [ra.status(), rb.status()];
      const bodies = [await ra.text(), await rb.text()];
      const usable = await usableAdminCount(a.workspaceId);
      const successes = statuses.filter((status) => status === 204).length;
      const audit = await successAuditCount(a.workspaceId);
      observations.push(
        `iteration ${iteration}: statuses=${JSON.stringify(statuses)} usableAdmins=${usable} audit=${audit}`,
      );

      expect
        .soft(
          usable,
          `iteration ${iteration}: zero usable admins after both deactivations (statuses ${JSON.stringify(statuses)})`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          statuses.filter((status) => status >= 400).length,
          `iteration ${iteration}: both deactivations succeeded ${JSON.stringify(bodies)}`,
        )
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(
          audit,
          `iteration ${iteration}: success audit count ${audit} != successes ${successes}`,
        )
        .toBe(successes);
      expect
        .soft(
          await duplicateActiveMemberships(a.workspaceId),
          `iteration ${iteration}: duplicate active memberships`,
        )
        .toBe(0);
      await setUserActive(a.userId, true); // restore for clean teardown only
    }
    console.log(`[RC-06] ${observations.join(" | ")}`);
  });
});

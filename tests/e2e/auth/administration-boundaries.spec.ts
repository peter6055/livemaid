// Administration boundary cases AD-01 … AD-27 (private planning issue #227, section 5.B).
//
// Real HTTP against the auth-mode `next dev` server, real disposable MongoDB, real signed
// session JWTs. Every denied mutation is checked against database state and the audit log;
// every denial is paired with a permitted positive control. The expected result is always
// the secure result from the test plan, never today's behaviour.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ObjectId } from "mongodb";
import { resetRateLimitBuckets } from "./auth-helpers";
import {
  addMembership,
  addWorkspace,
  anonymousApi,
  auditRowsFor,
  auditRowsIn,
  dataDir,
  findMembership,
  findUser,
  seedCreatorlessDiagram,
  seedCreatorlessFolder,
  seedPendingInvite,
  seedWorkspace,
  setMembershipRole,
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

/** Delete only the workspaces/users this spec created. Never the whole database. */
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

/** Usable = active admin membership whose user is not globally disabled (same rule as the app). */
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

async function pendingInviteIds(workspaceId: string, email: string): Promise<string[]> {
  return withTestDb(async (db) => {
    const rows = await db
      .collection("memberships")
      .find({ workspaceId: new ObjectId(workspaceId), invitedEmail: email, status: "pending" })
      .toArray();
    return rows.map((row) => (row._id as ObjectId).toHexString());
  });
}

function memberUrl(workspaceId: string, memberId: string): string {
  return `/api/workspace/${workspaceId}/members/${memberId}`;
}

/** Stable JSON snapshot: ObjectId -> hex, Date -> ISO, so full rows compare exactly. */
function snapshot(value: unknown): string {
  return JSON.stringify(value);
}

async function userDoc(userId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("users").findOne({ _id: new ObjectId(userId) })) as Record<
        string,
        unknown
      > | null,
  );
}

async function membershipDoc(membershipId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("memberships").findOne({ _id: new ObjectId(membershipId) })) as Record<
        string,
        unknown
      > | null,
  );
}

/** The workspace row plus every membership in it, sorted for exact before/after comparison. */
async function workspaceState(workspaceId: string): Promise<unknown> {
  return withTestDb(async (db) => ({
    workspace: await db.collection("workspaces").findOne({ _id: new ObjectId(workspaceId) }),
    memberships: await db
      .collection("memberships")
      .find({ workspaceId: new ObjectId(workspaceId) })
      .sort({ _id: 1 })
      .toArray(),
  }));
}

async function seedIdentityRows(userId: string): Promise<void> {
  await withTestDb(async (db) => {
    await db.collection("accounts").insertOne({
      _id: new ObjectId(),
      userId: new ObjectId(userId),
      type: "oidc",
      provider: "e2e",
      providerAccountId: uniqueName("ad-account"),
    });
    await db
      .collection("userPreferences")
      .insertOne({ _id: userId as never, theme: "dark", updatedAt: new Date() });
  });
}

/**
 * Full before/after oracle for denial and no-op cases: identity, collateral workspace resources
 * and success-audit rows of every involved workspace.
 */
async function securityState(workspaceIds: string[], userIds: string[]): Promise<string> {
  const workspaces = [...new Set(workspaceIds)];
  const users = [...new Set(userIds)];
  return withTestDb(async (db) => {
    const ws = workspaces.map((id) => new ObjectId(id));
    const us = users.map((id) => new ObjectId(id));
    return snapshot({
      users: await db
        .collection("users")
        .find({ _id: { $in: us } })
        .sort({ _id: 1 })
        .toArray(),
      accounts: await db
        .collection("accounts")
        .find({ userId: { $in: us } })
        .sort({ _id: 1 })
        .toArray(),
      preferences: await db
        .collection("userPreferences")
        .find({ _id: { $in: users } as never })
        .sort({ _id: 1 })
        .toArray(),
      workspaces: await db
        .collection("workspaces")
        .find({ _id: { $in: ws } })
        .sort({ _id: 1 })
        .toArray(),
      memberships: await db
        .collection("memberships")
        .find({ workspaceId: { $in: ws } })
        .sort({ _id: 1 })
        .toArray(),
      audits: await db
        .collection("auditLogs")
        .find({ workspaceId: { $in: workspaces } })
        .sort({ _id: 1 })
        .toArray(),
    });
  });
}

/** Seed diagram/folder files and hash their exact bytes: membership writes must not touch them. */
function seedFixtureFiles(workspaceId: string): string[] {
  return [
    seedCreatorlessDiagram({ name: uniqueName("ad-diagram"), workspaceId }).id,
    seedCreatorlessFolder({ name: uniqueName("ad-folder"), workspaceId }).id,
  ];
}

function fixtureHash(fileIds: string[]): string {
  const digest = createHash("sha256");
  for (const id of fileIds) {
    const file = id.startsWith("legacy-folder-")
      ? path.join(dataDir(), "folders", `${id}.json`)
      : path.join(dataDir(), `${id}.json`);
    digest.update(fs.readFileSync(file));
  }
  return digest.digest("hex");
}

test.describe("administration boundaries (AD)", () => {
  let ctx: Ctx;

  test.beforeEach(() => {
    ctx = newCtx();
  });

  test.afterEach(async () => {
    await cleanup(ctx);
  });

  test("AD-01: ordinary member is denied every administration function", async ({ playwright }) => {
    const admin = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const other = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const memberApi = await signedApi(playwright, member);
    const otherMemberId = await membershipIdOf(other.userId, admin.workspaceId);
    const otherUrl = memberUrl(admin.workspaceId, otherMemberId);

    const invite = await memberApi.post(`/api/workspace/${admin.workspaceId}/members`, {
      data: { email: uniqueName("intruder") + "@example.test", role: "admin" },
    });
    const inviteBody = await invite.text();
    expect(invite.status(), `POST invite ${invite.status()} ${inviteBody}`).toBe(403);

    const promote = await memberApi.patch(otherUrl, { data: { role: "admin" } });
    const promoteBody = await promote.text();
    expect(promote.status(), `PATCH role ${promote.status()} ${promoteBody}`).toBe(403);

    const deactivate = await memberApi.patch(otherUrl, { data: { active: false } });
    const deactivateBody = await deactivate.text();
    expect(deactivate.status(), `PATCH active ${deactivate.status()} ${deactivateBody}`).toBe(403);

    const remove = await memberApi.delete(otherUrl);
    const removeBody = await remove.text();
    expect(remove.status(), `DELETE member ${remove.status()} ${removeBody}`).toBe(403);

    // Anonymous callers are rejected before the body is even considered.
    const anonymous = await anonymousApi(playwright);
    const anonymousActive = await anonymous.patch(otherUrl, { data: { active: false } });
    const anonymousBody = await anonymousActive.text();
    expect(
      anonymousActive.status(),
      `anonymous PATCH active ${anonymousActive.status()} ${anonymousBody}`,
    ).toBe(401);

    // No collateral state: roles, active flags and audit are untouched.
    const otherMembership = await findMembership(other.userId, admin.workspaceId);
    expect(otherMembership).toMatchObject({ role: "member", status: "active" });
    expect((await findUser(other.userId))?.active).not.toBe(false);
    expect(await auditRowsIn(admin.workspaceId)).toHaveLength(0);

    // An authorized admin is still denied global activation, and it is not a workspace denial.
    const adminApi = await signedApi(playwright, admin);
    const adminActivate = await adminApi.patch(otherUrl, { data: { active: false } });
    const adminActivateBody = await adminActivate.text();
    expect(
      adminActivate.status(),
      `admin PATCH active ${adminActivate.status()} ${adminActivateBody}`,
    ).toBe(403);
    expect(adminActivate.headers()["x-livemaid-workspace-denied"]).toBeUndefined();
    expect((await findUser(other.userId))?.active).not.toBe(false);
    expect(await auditRowsIn(admin.workspaceId)).toHaveLength(0);

    // Positive controls: a real role mutation and an invite still succeed and are audited.
    const roleControl = await adminApi.patch(otherUrl, { data: { role: "admin" } });
    const roleControlBody = await roleControl.text();
    expect(
      roleControl.status(),
      `admin role control ${roleControl.status()} ${roleControlBody}`,
    ).toBe(204);
    expect((await findMembership(other.userId, admin.workspaceId))?.role).toBe("admin");
    const roleAudit = (await auditRowsIn(admin.workspaceId)).filter(
      (row) => row.action === "membership.role_change",
    );
    expect(roleAudit).toHaveLength(1);
    expect(roleAudit[0]).toMatchObject({ actorId: admin.userId, targetId: otherMemberId });

    const control = await adminApi.post(`/api/workspace/${admin.workspaceId}/members`, {
      data: { email: uniqueName("invited") + "@example.test", role: "member" },
    });
    const controlBody = await control.text();
    expect(control.status(), `admin invite control ${control.status()} ${controlBody}`).toBe(201);
  });

  test("AD-02: foreign memberId in a W1 admin URL must not mutate W2 or write success audit", async ({
    playwright,
  }) => {
    const w1Admin = await seed(ctx, { role: "admin" });
    const w2Admin = await seed(ctx, { role: "admin" });
    const w1Member = await seed(ctx, { role: "member", workspaceId: w1Admin.workspaceId });
    const w1Removable = await seed(ctx, { role: "member", workspaceId: w1Admin.workspaceId });
    await seedIdentityRows(w1Admin.userId);
    await seedIdentityRows(w2Admin.userId);
    const files = seedFixtureFiles(w1Admin.workspaceId);
    const filesBefore = fixtureHash(files);
    const w1Api = await signedApi(playwright, w1Admin);
    const foreignMemberId = await membershipIdOf(w2Admin.userId, w2Admin.workspaceId);
    const w1MemberId = await membershipIdOf(w1Member.userId, w1Admin.workspaceId);
    const removableId = await membershipIdOf(w1Removable.userId, w1Admin.workspaceId);
    const absentId = new ObjectId().toHexString();
    const stateBefore = await securityState(
      [w1Admin.workspaceId, w2Admin.workspaceId],
      [w1Admin.userId, w2Admin.userId, w1Member.userId, w1Removable.userId],
    );

    const foreignPatch = await w1Api.patch(memberUrl(w1Admin.workspaceId, foreignMemberId), {
      data: { role: "member" },
    });
    const foreignPatchBody = await foreignPatch.text();
    const foreignRemove = await w1Api.delete(memberUrl(w1Admin.workspaceId, foreignMemberId));
    const foreignRemoveBody = await foreignRemove.text();
    const absentPatch = await w1Api.patch(memberUrl(w1Admin.workspaceId, absentId), {
      data: { role: "member" },
    });
    const absentPatchBody = await absentPatch.text();
    const absentRemove = await w1Api.delete(memberUrl(w1Admin.workspaceId, absentId));
    const absentRemoveBody = await absentRemove.text();

    for (const [label, response, body] of [
      ["foreign PATCH", foreignPatch, foreignPatchBody],
      ["foreign DELETE", foreignRemove, foreignRemoveBody],
      ["absent PATCH", absentPatch, absentPatchBody],
      ["absent DELETE", absentRemove, absentRemoveBody],
    ] as const) {
      expect.soft(response.status(), `${label} ${response.status()} ${body}`).toBe(404);
      expect.soft(body, `${label} body`).toBe('{"error":"Membership not found"}');
      expect
        .soft(response.headers()["x-livemaid-workspace-denied"], `${label} denial header`)
        .toBeUndefined();
    }

    // Full before/after equality: W2 collateral, identity rows, files and success audits.
    expect
      .soft(
        await securityState(
          [w1Admin.workspaceId, w2Admin.workspaceId],
          [w1Admin.userId, w2Admin.userId, w1Member.userId, w1Removable.userId],
        ),
        "denied foreign/absent requests changed collateral state or wrote a success audit",
      )
      .toBe(stateBefore);
    expect.soft(fixtureHash(files), "denied request changed fixture files").toBe(filesBefore);
    expect
      .soft(await auditRowsFor(foreignMemberId), "false success audit rows for a foreign memberId")
      .toEqual([]);
    expect
      .soft(await auditRowsFor(absentId), "false success audit rows for an absent memberId")
      .toEqual([]);

    // Positive control: the same admin promotes a real W1 member, persisted with one audit.
    const promote = await w1Api.patch(memberUrl(w1Admin.workspaceId, w1MemberId), {
      data: { role: "admin" },
    });
    expect(
      promote.status(),
      `W1 role change control ${promote.status()} ${await promote.text()}`,
    ).toBe(204);
    expect((await findMembership(w1Member.userId, w1Admin.workspaceId))?.role).toBe("admin");
    const promoteAudit = await auditRowsFor(w1MemberId);
    expect(promoteAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
    expect(promoteAudit[0]).toMatchObject({
      actorId: w1Admin.userId,
      workspaceId: w1Admin.workspaceId,
      targetId: w1MemberId,
    });

    // Positive control: the same admin removes a real W1 member, persisted with one audit.
    const remove = await w1Api.delete(memberUrl(w1Admin.workspaceId, removableId));
    expect(remove.status(), `W1 removal control ${remove.status()} ${await remove.text()}`).toBe(
      204,
    );
    expect(await findMembership(w1Removable.userId, w1Admin.workspaceId)).toBeNull();
    const removeAudit = await auditRowsFor(removableId);
    expect(removeAudit.map((row) => row.action)).toEqual(["membership.remove"]);
    expect(removeAudit[0]).toMatchObject({
      actorId: w1Admin.userId,
      workspaceId: w1Admin.workspaceId,
      targetId: removableId,
    });
  });

  test("AD-03: a W1 admin with no W2 membership is denied every W2 administration URL", async ({
    playwright,
  }) => {
    const w1Admin = await seed(ctx, { role: "admin" });
    const w2Admin = await seed(ctx, { role: "admin" });
    const w2Member = await seed(ctx, { role: "member", workspaceId: w2Admin.workspaceId });
    const api = await signedApi(playwright, w1Admin);
    const targetId = await membershipIdOf(w2Member.userId, w2Admin.workspaceId);

    const list = await api.get(`/api/workspace/${w2Admin.workspaceId}/members`);
    const listBody = await list.text();
    expect(list.status(), `GET W2 roster ${list.status()} ${listBody}`).toBe(403);

    const invite = await api.post(`/api/workspace/${w2Admin.workspaceId}/members`, {
      data: { email: uniqueName("w2") + "@example.test" },
    });
    const inviteBody = await invite.text();
    expect(invite.status(), `POST W2 invite ${invite.status()} ${inviteBody}`).toBe(403);

    const patch = await api.patch(`/api/workspace/${w2Admin.workspaceId}/members/${targetId}`, {
      data: { role: "admin" },
    });
    const patchBody = await patch.text();
    expect(patch.status(), `PATCH W2 member ${patch.status()} ${patchBody}`).toBe(403);
    expect(patch.headers()["x-livemaid-workspace-denied"], "denial header").toBe("1");

    const remove = await api.delete(`/api/workspace/${w2Admin.workspaceId}/members/${targetId}`);
    const removeBody = await remove.text();
    expect(remove.status(), `DELETE W2 member ${remove.status()} ${removeBody}`).toBe(403);

    expect(await findMembership(w2Member.userId, w2Admin.workspaceId)).toMatchObject({
      role: "member",
      status: "active",
    });
    expect(await auditRowsIn(w2Admin.workspaceId)).toHaveLength(0);
  });

  test("AD-04: a token claiming admin cannot act after the DB role is member", async ({
    playwright,
  }) => {
    const staleAdmin = await seed(ctx, { role: "admin" });
    const freshAdmin = await seed(ctx, { role: "admin", workspaceId: staleAdmin.workspaceId });
    const victim = await seed(ctx, { role: "member", workspaceId: staleAdmin.workspaceId });
    const staleMembershipId = await membershipIdOf(staleAdmin.userId, staleAdmin.workspaceId);
    const victimId = await membershipIdOf(victim.userId, staleAdmin.workspaceId);
    const staleApi = await signedApi(playwright, staleAdmin); // token.role === "admin"

    await setMembershipRole(staleMembershipId, "member");

    const promote = await staleApi.patch(
      `/api/workspace/${staleAdmin.workspaceId}/members/${victimId}`,
      { data: { role: "admin" } },
    );
    expect
      .soft(promote.status(), `stale admin PATCH ${promote.status()} ${await promote.text()}`)
      .toBe(403);

    const invite = await staleApi.post(`/api/workspace/${staleAdmin.workspaceId}/members`, {
      data: { email: uniqueName("stale") + "@example.test" },
    });
    expect
      .soft(invite.status(), `stale admin invite ${invite.status()} ${await invite.text()}`)
      .toBe(403);

    const remove = await staleApi.delete(
      `/api/workspace/${staleAdmin.workspaceId}/members/${victimId}`,
    );
    expect
      .soft(remove.status(), `stale admin DELETE ${remove.status()} ${await remove.text()}`)
      .toBe(403);

    expect
      .soft(await findMembership(victim.userId, staleAdmin.workspaceId), "victim changed")
      .toMatchObject({
        role: "member",
      });
    // The token's admin claim must not restore the DB role either.
    expect
      .soft(await findMembership(staleAdmin.userId, staleAdmin.workspaceId), "role restored")
      .toMatchObject({
        role: "member",
      });
    expect
      .soft(await auditRowsIn(staleAdmin.workspaceId), "success audit for denied ops")
      .toHaveLength(0);

    // Positive control: the current DB admin can act.
    const freshApi = await signedApi(playwright, freshAdmin);
    const control = await freshApi.patch(
      `/api/workspace/${staleAdmin.workspaceId}/members/${victimId}`,
      { data: { role: "admin" } },
    );
    expect(
      control.status(),
      `fresh admin control ${control.status()} ${await control.text()}`,
    ).toBe(204);
  });

  test("AD-05: pending and disabled admin records grant no authority and no last-admin credit", async ({
    playwright,
  }) => {
    const activeAdmin = await seed(ctx, { role: "admin" });
    const disabledAdmin = await seed(ctx, { role: "admin", workspaceId: activeAdmin.workspaceId });
    await setUserActive(disabledAdmin.userId, false);
    const pendingId = await seedPendingInvite(
      activeAdmin.workspaceId,
      uniqueName("pending-admin") + "@example.test",
      "admin",
    );

    expect
      .soft(await usableAdminCount(activeAdmin.workspaceId), "disabled/pending admins counted")
      .toBe(1);

    const activeApi = await signedApi(playwright, activeAdmin);
    const activeMembershipId = await membershipIdOf(activeAdmin.userId, activeAdmin.workspaceId);
    const demoteSelf = await activeApi.patch(
      `/api/workspace/${activeAdmin.workspaceId}/members/${activeMembershipId}`,
      { data: { role: "member" } },
    );
    expect
      .soft(
        demoteSelf.status(),
        `sole active admin self-demote ${demoteSelf.status()} ${await demoteSelf.text()}`,
      )
      .toBe(400);
    expect
      .soft(await findMembership(activeAdmin.userId, activeAdmin.workspaceId), "sole admin demoted")
      .toMatchObject({ role: "admin", status: "active" });

    // The disabled admin's token still exists but grants nothing.
    const disabledApi = await signedApi(playwright, disabledAdmin);
    const disabledInvite = await disabledApi.post(
      `/api/workspace/${activeAdmin.workspaceId}/members`,
      { data: { email: uniqueName("disabled") + "@example.test" } },
    );
    expect
      .soft(
        disabledInvite.status(),
        `disabled admin invite ${disabledInvite.status()} ${await disabledInvite.text()}`,
      )
      .toBe(401);

    expect
      .soft(await findMembership(disabledAdmin.userId, activeAdmin.workspaceId), "disabled row")
      .toMatchObject({
        role: "admin",
        status: "active",
      });
    expect
      .soft(await auditRowsIn(activeAdmin.workspaceId), "disabled admin wrote audit")
      .toHaveLength(0);
    // Pending row is still pending (no invented acceptance/authority).
    const pending = await withTestDb((db) =>
      db.collection("memberships").findOne({ _id: new ObjectId(pendingId) }),
    );
    expect.soft(pending).toMatchObject({ role: "admin", status: "pending", userId: null });
  });

  test("AD-06: the last active admin cannot be demoted, deactivated or removed", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, admin);
    const selfId = await membershipIdOf(admin.userId, admin.workspaceId);

    // Full collateral state before the denied operations.
    const membershipBefore = snapshot(await membershipDoc(selfId));
    const userBefore = snapshot(await userDoc(admin.userId));
    const workspaceBefore = snapshot(await workspaceState(admin.workspaceId));
    const auditBefore = snapshot(await auditRowsIn(admin.workspaceId));

    const demote = await api.patch(`/api/workspace/${admin.workspaceId}/members/${selfId}`, {
      data: { role: "member" },
    });
    expect(demote.status(), `demote last admin ${demote.status()} ${await demote.text()}`).toBe(
      400,
    );

    // `active` alone is unsupported global authority (403), never a workspace-permission denial.
    const deactivate = await api.patch(`/api/workspace/${admin.workspaceId}/members/${selfId}`, {
      data: { active: false },
    });
    expect(
      deactivate.status(),
      `deactivate last admin ${deactivate.status()} ${await deactivate.text()}`,
    ).toBe(403);
    expect(deactivate.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

    const remove = await api.delete(`/api/workspace/${admin.workspaceId}/members/${selfId}`);
    expect(remove.status(), `remove last admin ${remove.status()} ${await remove.text()}`).toBe(
      400,
    );

    expect
      .soft(await findMembership(admin.userId, admin.workspaceId), "last admin lost")
      .toMatchObject({
        role: "admin",
        status: "active",
      });
    expect.soft(await findUser(admin.userId), "last admin globally disabled").toMatchObject({
      active: true,
    });
    expect.soft(await usableAdminCount(admin.workspaceId), "usable admins").toBe(1);

    // No row and no success audit may change behind any of the three denials.
    expect.soft(snapshot(await membershipDoc(selfId)), "membership changed").toBe(membershipBefore);
    expect.soft(snapshot(await userDoc(admin.userId)), "user changed").toBe(userBefore);
    expect
      .soft(snapshot(await workspaceState(admin.workspaceId)), "workspace changed")
      .toBe(workspaceBefore);
    expect
      .soft(snapshot(await auditRowsIn(admin.workspaceId)), "success audit delta for denied ops")
      .toBe(auditBefore);

    // Positive control: a role-only mutation on a second member still succeeds and is audited.
    const teammate = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const teammateId = await membershipIdOf(teammate.userId, admin.workspaceId);
    const control = await api.patch(memberUrl(admin.workspaceId, teammateId), {
      data: { role: "admin" },
    });
    expect(control.status(), `role-only control ${control.status()} ${await control.text()}`).toBe(
      204,
    );
    expect((await findMembership(teammate.userId, admin.workspaceId))?.role).toBe("admin");
    const controlAudit = (await auditRowsIn(admin.workspaceId)).filter(
      (row) => row.action === "membership.role_change",
    );
    expect(controlAudit).toHaveLength(1);
    expect(controlAudit[0]).toMatchObject({ actorId: admin.userId, targetId: teammateId });
  });

  test("AD-10: a W1 admin must not be able to lock a user out of W2 (policy D2)", async ({
    playwright,
  }) => {
    const w1Admin = await seed(ctx, { role: "admin" });
    const shared = await seed(ctx, { role: "member", workspaceId: w1Admin.workspaceId });
    const w2Id = await addWorkspace(uniqueName("W2"), shared.userId);
    ctx.workspaces.push(w2Id);
    await addMembership(shared.userId, w2Id, "admin"); // shared is sole admin of W2
    const w1Api = await signedApi(playwright, w1Admin);
    const sharedW1MemberId = await membershipIdOf(shared.userId, w1Admin.workspaceId);
    const sharedApi = await signedApi(playwright, shared);

    // Full collateral state, including timestamps, before the attack.
    const w1Before = snapshot(await workspaceState(w1Admin.workspaceId));
    const w2Before = snapshot(await workspaceState(w2Id));
    const userBefore = snapshot(await userDoc(shared.userId));
    const w2RosterBefore = await sharedApi.get(`/api/workspace/${w2Id}/members`);
    expect(
      w2RosterBefore.status(),
      `W2 credential roster before ${w2RosterBefore.status()} ${await w2RosterBefore.text()}`,
    ).toBe(200);

    const deactivate = await w1Api.patch(memberUrl(w1Admin.workspaceId, sharedW1MemberId), {
      data: { active: false },
    });
    const deactivateBody = await deactivate.text();
    expect
      .soft(
        deactivate.status(),
        `W1 admin globally deactivated a W2 admin ${deactivate.status()} ${deactivateBody}`,
      )
      .toBe(403);
    expect(await deactivate.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

    const w2RosterAfter = await sharedApi.get(`/api/workspace/${w2Id}/members`);
    expect
      .soft(
        w2RosterAfter.status(),
        `W2 sole admin locked out: GET W2 ${w2RosterAfter.status()} ${await w2RosterAfter.text()}`,
      )
      .toBe(200);
    expect.soft(await usableAdminCount(w2Id), "W2 usable admins after W1 action").toBe(1);
    expect.soft(snapshot(await userDoc(shared.userId)), "global user changed").toBe(userBefore);
    expect
      .soft(snapshot(await workspaceState(w1Admin.workspaceId)), "shared W1 membership changed")
      .toBe(w1Before);
    expect
      .soft(snapshot(await workspaceState(w2Id)), "shared W2 membership changed")
      .toBe(w2Before);
    expect.soft(await auditRowsIn(w1Admin.workspaceId), "W1 success audit").toEqual([]);
    expect.soft(await auditRowsIn(w2Id), "W2 success audit").toEqual([]);

    // Positive control on a separate W1 member: role-only promotion still works and is audited.
    const teammate = await seed(ctx, { role: "member", workspaceId: w1Admin.workspaceId });
    const teammateMemberId = await membershipIdOf(teammate.userId, w1Admin.workspaceId);
    const teammateUserBefore = snapshot(await userDoc(teammate.userId));
    const control = await w1Api.patch(memberUrl(w1Admin.workspaceId, teammateMemberId), {
      data: { role: "admin" },
    });
    const controlBody = await control.text();
    expect(control.status(), `W1 role control ${control.status()} ${controlBody}`).toBe(204);
    expect((await findMembership(teammate.userId, w1Admin.workspaceId))?.role).toBe("admin");
    expect
      .soft(snapshot(await userDoc(teammate.userId)), "role change touched the user")
      .toBe(teammateUserBefore);
    const controlAudit = (await auditRowsIn(w1Admin.workspaceId)).filter(
      (row) => row.action === "membership.role_change",
    );
    expect(controlAudit).toHaveLength(1);
    expect(controlAudit[0]).toMatchObject({
      actorId: w1Admin.userId,
      workspaceId: w1Admin.workspaceId,
      targetId: teammateMemberId,
    });
  });

  test("AD-11: a workspace admin must not reactivate a globally disabled account (policy D2)", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const disabledMember = await seed(ctx, {
      role: "member",
      workspaceId: admin.workspaceId,
      active: false,
    });
    expect((await findUser(disabledMember.userId))?.active).toBe(false);
    const api = await signedApi(playwright, admin);
    const memberId = await membershipIdOf(disabledMember.userId, admin.workspaceId);
    const url = memberUrl(admin.workspaceId, memberId);
    const userBefore = snapshot(await userDoc(disabledMember.userId));
    const membershipBefore = snapshot(await membershipDoc(memberId));

    // The disabled account's real credential is rejected before any workspace authority.
    const disabledApi = await signedApi(playwright, disabledMember);
    const credential = await disabledApi.get(`/api/workspace/${admin.workspaceId}/members`);
    expect(
      credential.status(),
      `disabled credential roster ${credential.status()} ${await credential.text()}`,
    ).toBe(401);

    const reactivate = await api.patch(url, { data: { active: true } });
    const body = await reactivate.text();
    expect
      .soft(
        reactivate.status(),
        `workspace admin reactivated global account ${reactivate.status()} ${body}`,
      )
      .toBe(403);
    expect
      .soft(await findUser(disabledMember.userId), "account-wide active reversed")
      .toMatchObject({
        active: false,
      });
    expect
      .soft(snapshot(await userDoc(disabledMember.userId)), "disabled user changed")
      .toBe(userBefore);
    expect
      .soft(snapshot(await membershipDoc(memberId)), "membership changed")
      .toBe(membershipBefore);
    expect
      .soft(await auditRowsIn(admin.workspaceId), "success audit for denied reactivation")
      .toEqual([]);

    // Controls: an active account still works, and role-only promotion still succeeds.
    const activeMember = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const activeApi = await signedApi(playwright, activeMember);
    const activeRoster = await activeApi.get(`/api/workspace/${admin.workspaceId}/members`);
    expect(
      activeRoster.status(),
      `active credential roster ${activeRoster.status()} ${await activeRoster.text()}`,
    ).toBe(200);

    const activeMemberId = await membershipIdOf(activeMember.userId, admin.workspaceId);
    const roleControl = await api.patch(memberUrl(admin.workspaceId, activeMemberId), {
      data: { role: "admin" },
    });
    expect(
      roleControl.status(),
      `role-only control ${roleControl.status()} ${await roleControl.text()}`,
    ).toBe(204);
    expect((await findMembership(activeMember.userId, admin.workspaceId))?.role).toBe("admin");
    const roleAudit = (await auditRowsIn(admin.workspaceId)).filter(
      (row) => row.action === "membership.role_change",
    );
    expect(roleAudit).toHaveLength(1);
    expect(roleAudit[0]).toMatchObject({ actorId: admin.userId, targetId: activeMemberId });
  });

  test("AD-12: a rejected combined PATCH must not leave a role change or success audit", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const collateral = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    await seedIdentityRows(admin.userId);
    await seedIdentityRows(collateral.userId);
    const files = seedFixtureFiles(admin.workspaceId);
    const filesBefore = fixtureHash(files);
    const pendingEmail = uniqueName("pending") + "@example.test";
    const pendingId = await seedPendingInvite(admin.workspaceId, pendingEmail, "admin");
    const api = await signedApi(playwright, admin);
    const stateBefore = await securityState([admin.workspaceId], [admin.userId, collateral.userId]);
    const pendingBefore = snapshot(await membershipDoc(pendingId));

    const activeValues: Array<{ label: string; value: unknown }> = [
      { label: "true", value: true },
      { label: "false", value: false },
      { label: "null", value: null },
      { label: '"true"', value: "true" },
      { label: "object", value: { nested: true } },
      { label: "array", value: [true] },
    ];
    await resetRateLimitBuckets();
    for (const { label, value } of activeValues) {
      for (const body of [
        { role: "member", active: value },
        { active: value, role: "member" },
      ]) {
        const res = await api.patch(memberUrl(admin.workspaceId, pendingId), { data: body });
        const text = await res.text();
        expect
          .soft(res.status(), `combined ${label} ${JSON.stringify(body)} ${res.status()} ${text}`)
          .toBe(400);
        expect
          .soft(text, `combined ${label} body`)
          .toBe('{"error":"Compound membership changes are not supported"}');
      }
    }

    // Nothing changed, anywhere, and no success audit was invented.
    expect
      .soft(snapshot(await membershipDoc(pendingId)), "pending row changed")
      .toBe(pendingBefore);
    expect
      .soft(
        await securityState([admin.workspaceId], [admin.userId, collateral.userId]),
        "rejected combined PATCH changed collateral state or wrote a success audit",
      )
      .toBe(stateBefore);
    expect
      .soft(fixtureHash(files), "rejected combined PATCH changed fixture files")
      .toBe(filesBefore);

    // Separate permitted role-only control on the same pending invite: exact change, one audit.
    const control = await api.patch(memberUrl(admin.workspaceId, pendingId), {
      data: { role: "member" },
    });
    expect(
      control.status(),
      `pending role control ${control.status()} ${await control.text()}`,
    ).toBe(204);
    const pendingAfter = await membershipDoc(pendingId);
    expect(pendingAfter).toMatchObject({ role: "member", userId: null, status: "pending" });
    expect(pendingAfter?.invitedEmail).toBe(pendingEmail);
    const controlAudit = await auditRowsFor(pendingId);
    expect(controlAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
    expect(controlAudit[0]).toMatchObject({
      actorId: admin.userId,
      workspaceId: admin.workspaceId,
      targetId: pendingId,
    });

    // Separate permitted role-only control on an active target: exact change, one accurate audit.
    const activeMemberId = await membershipIdOf(collateral.userId, admin.workspaceId);
    const activeControl = await api.patch(memberUrl(admin.workspaceId, activeMemberId), {
      data: { role: "admin" },
    });
    expect(
      activeControl.status(),
      `active-target role control ${activeControl.status()} ${await activeControl.text()}`,
    ).toBe(204);
    expect((await findMembership(collateral.userId, admin.workspaceId))?.role).toBe("admin");
    const activeAudit = await auditRowsFor(activeMemberId);
    expect(activeAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
    expect(activeAudit[0]).toMatchObject({ actorId: admin.userId });
  });

  test("AD-13: combined role/active mutations preserve the admin invariant without partial success", async ({
    playwright,
  }) => {
    // (a) The sole active admin cannot demote+deactivate themselves in one request.
    const sole = await seed(ctx, { role: "admin" });
    const soleApi = await signedApi(playwright, sole);
    const soleId = await membershipIdOf(sole.userId, sole.workspaceId);
    const soleBefore = snapshot(await workspaceState(sole.workspaceId));
    const soleUserBefore = snapshot(await userDoc(sole.userId));
    const selfCombined = await soleApi.patch(memberUrl(sole.workspaceId, soleId), {
      data: { role: "member", active: false },
    });
    expect
      .soft(
        selfCombined.status(),
        `sole admin combined ${selfCombined.status()} ${await selfCombined.text()}`,
      )
      .toBe(400);
    expect
      .soft(snapshot(await workspaceState(sole.workspaceId)), "sole admin partially changed")
      .toBe(soleBefore);
    expect
      .soft(snapshot(await userDoc(sole.userId)), "sole admin deactivated")
      .toBe(soleUserBefore);
    expect.soft(await auditRowsIn(sole.workspaceId), "sole admin denial wrote audit").toEqual([]);

    // (b) With two admins the combined command is still rejected atomically: a global
    // activation is never a workspace-admin capability, even when the role change alone is legal.
    const w = await seed(ctx, { role: "admin" });
    const second = await seed(ctx, { role: "admin", workspaceId: w.workspaceId });
    const wApi = await signedApi(playwright, w);
    const secondId = await membershipIdOf(second.userId, w.workspaceId);
    const wBefore = snapshot(await workspaceState(w.workspaceId));
    const secondUserBefore = snapshot(await userDoc(second.userId));
    const twoAdmins = await wApi.patch(memberUrl(w.workspaceId, secondId), {
      data: { role: "member", active: false },
    });
    expect
      .soft(
        twoAdmins.status(),
        `two-admin combined ${twoAdmins.status()} ${await twoAdmins.text()}`,
      )
      .toBe(400);
    expect
      .soft(await usableAdminCount(w.workspaceId), "usable admins after rejected combined")
      .toBe(2);
    expect
      .soft(snapshot(await workspaceState(w.workspaceId)), "two-admin row changed")
      .toBe(wBefore);
    expect
      .soft(snapshot(await userDoc(second.userId)), "two-admin user changed")
      .toBe(secondUserBefore);
    expect.soft(await auditRowsIn(w.workspaceId), "combined denial wrote audit").toEqual([]);

    // (c) Role-only changes are unaffected by the ordering: promotion then demotion both succeed.
    const w3 = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: w3.workspaceId });
    const w3Api = await signedApi(playwright, w3);
    const memberId = await membershipIdOf(member.userId, w3.workspaceId);
    const promote = await w3Api.patch(memberUrl(w3.workspaceId, memberId), {
      data: { role: "admin" },
    });
    expect(promote.status(), `role-only upgrade ${promote.status()} ${await promote.text()}`).toBe(
      204,
    );
    expect
      .soft(await findMembership(member.userId, w3.workspaceId), "role-only upgrade")
      .toMatchObject({
        role: "admin",
      });

    const demote = await w3Api.patch(memberUrl(w3.workspaceId, memberId), {
      data: { role: "member" },
    });
    expect(demote.status(), `role-only demotion ${demote.status()} ${await demote.text()}`).toBe(
      204,
    );
    expect
      .soft(await findMembership(member.userId, w3.workspaceId), "role-only demotion")
      .toMatchObject({
        role: "member",
      });
    const roleAudits = await auditRowsFor(memberId);
    expect(roleAudits.map((row) => row.action)).toEqual([
      "membership.role_change",
      "membership.role_change",
    ]);
    expect(roleAudits.every((row) => row.actorId === w3.userId)).toBe(true);
  });

  test("workspace member patches reject every account-active value before changing roles", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, admin);

    // Targets that would suffer different damage from a global write: a W2 sole admin,
    // an already disabled account, and a pending invite without a user.
    const shared = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const w2Id = await addWorkspace(uniqueName("active-matrix-W2"), shared.userId);
    ctx.workspaces.push(w2Id);
    await addMembership(shared.userId, w2Id, "admin");
    const disabled = await seed(ctx, {
      role: "member",
      workspaceId: admin.workspaceId,
      active: false,
    });
    const pendingId = await seedPendingInvite(
      admin.workspaceId,
      uniqueName("active-matrix-pending") + "@example.test",
      "member",
    );

    const targets = [
      {
        name: "shared W2 admin",
        membershipId: await membershipIdOf(shared.userId, admin.workspaceId),
        userId: shared.userId,
      },
      {
        name: "globally disabled",
        membershipId: await membershipIdOf(disabled.userId, admin.workspaceId),
        userId: disabled.userId,
      },
      { name: "pending invite", membershipId: pendingId, userId: null },
    ];
    const activeValues: Array<{ label: string; value: unknown }> = [
      { label: "true", value: true },
      { label: "false", value: false },
      { label: "null", value: null },
      { label: '"true"', value: "true" },
      { label: '"false"', value: "false" },
      { label: "0", value: 0 },
      { label: "1", value: 1 },
      { label: "[]", value: [] },
      { label: "{}", value: {} },
    ];

    await resetRateLimitBuckets();
    for (const target of targets) {
      const url = memberUrl(admin.workspaceId, target.membershipId);
      const membershipBefore = snapshot(await membershipDoc(target.membershipId));
      const userBefore = target.userId ? snapshot(await userDoc(target.userId)) : null;
      const w2Before = snapshot(await workspaceState(w2Id));

      for (const { label, value } of activeValues) {
        await resetRateLimitBuckets();
        // `active` by presence alone is the unsupported global authority, never a 400 parse error.
        const alone = await api.patch(url, { data: { active: value } });
        const aloneBody = await alone.text();
        expect
          .soft(
            alone.status(),
            `${target.name} active:${label} alone ${alone.status()} ${aloneBody}`,
          )
          .toBe(403);
        expect
          .soft(aloneBody, `${target.name} active:${label} alone body`)
          .toBe(
            '{"error":"Global account changes are not permitted through workspace administration"}',
          );
        expect.soft(alone.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

        for (const combined of [
          { role: "admin", active: value },
          { active: value, role: "admin" },
        ]) {
          const res = await api.patch(url, { data: combined });
          const body = await res.text();
          expect
            .soft(
              res.status(),
              `${target.name} ${JSON.stringify(combined)} ${res.status()} ${body}`,
            )
            .toBe(400);
          expect
            .soft(body, `${target.name} combined body`)
            .toBe('{"error":"Compound membership changes are not supported"}');
        }
      }

      // A key outside role/active stays an ordinary 400 even when combined with active.
      const unknownWithActive = await api.patch(url, {
        data: { active: true, status: "active" },
      });
      const unknownBody = await unknownWithActive.text();
      expect
        .soft(unknownWithActive.status(), `${target.name} unknown+active ${unknownBody}`)
        .toBe(400);
      expect
        .soft(unknownBody, `${target.name} unknown+active body`)
        .toBe('{"error":"Only role (admin or member) is supported"}');

      // Complete no-change/no-success-audit contract for the denied calls.
      expect.soft(snapshot(await membershipDoc(target.membershipId))).toBe(membershipBefore);
      if (target.userId) {
        expect.soft(snapshot(await userDoc(target.userId))).toBe(userBefore);
      }
      expect.soft(snapshot(await workspaceState(w2Id)), "W2 state changed").toBe(w2Before);
      expect.soft((await auditRowsFor(target.membershipId)).map((row) => row.action)).toEqual([]);
      if (target.userId) {
        expect.soft((await auditRowsFor(target.userId)).map((row) => row.action)).toEqual([]);
      }

      // Separate permitted role-only control for the same target.
      const control = await api.patch(url, { data: { role: "admin" } });
      expect(
        control.status(),
        `${target.name} role-only control ${control.status()} ${await control.text()}`,
      ).toBe(204);
      expect.soft((await membershipDoc(target.membershipId))?.role).toBe("admin");
      const controlAudit = await auditRowsFor(target.membershipId);
      expect.soft(controlAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
      expect.soft(controlAudit[0]).toMatchObject({ actorId: admin.userId });
    }

    // No global activation ever changed, on any target.
    expect.soft((await userDoc(shared.userId))?.active).not.toBe(false);
    expect.soft((await userDoc(disabled.userId))?.active).toBe(false);
    expect
      .soft(
        (await auditRowsIn(admin.workspaceId)).filter((row) => row.action === "user.active_change"),
        "global activation audit written",
      )
      .toEqual([]);
  });

  test("workspace role patches accept only the complete supported object", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const target = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const collateral = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    await seedIdentityRows(admin.userId);
    await seedIdentityRows(target.userId);
    const files = seedFixtureFiles(admin.workspaceId);
    const filesBefore = fixtureHash(files);
    const api = await signedApi(playwright, admin);
    const targetId = await membershipIdOf(target.userId, admin.workspaceId);
    const url = memberUrl(admin.workspaceId, targetId);
    const membershipBefore = snapshot(await membershipDoc(targetId));
    const stateBefore = await securityState(
      [admin.workspaceId],
      [admin.userId, target.userId, collateral.userId],
    );
    const roleOnlyMessage = "Only role (admin or member) is supported";

    const invalid400: Array<{ label: string; body?: unknown; raw?: string; message: string }> = [
      { label: "empty object", body: {}, message: roleOnlyMessage },
      { label: "invalid role", body: { role: "superadmin" }, message: roleOnlyMessage },
      { label: "case-variant role", body: { role: "Admin" }, message: roleOnlyMessage },
      { label: "null role", body: { role: null }, message: roleOnlyMessage },
      {
        label: "role + workspaceId",
        body: { role: "admin", workspaceId: "x" },
        message: roleOnlyMessage,
      },
      { label: "role + userId", body: { role: "admin", userId: "x" }, message: roleOnlyMessage },
      {
        label: "role + status",
        body: { role: "admin", status: "active" },
        message: roleOnlyMessage,
      },
      {
        label: "role + invitedEmail",
        body: { role: "admin", invitedEmail: "x@example.test" },
        message: roleOnlyMessage,
      },
      {
        label: "role + arbitrary",
        body: { role: "admin", isAdmin: true },
        message: roleOnlyMessage,
      },
      { label: "null", raw: "null", message: "Invalid JSON object" },
      { label: "array", raw: "[]", message: "Invalid JSON object" },
      { label: "string primitive", raw: '"admin"', message: "Invalid JSON object" },
      { label: "number primitive", raw: "42", message: "Invalid JSON object" },
      { label: "malformed JSON", raw: '{"role":', message: "Invalid JSON object" },
      { label: "empty body", raw: "", message: "Invalid JSON object" },
    ];

    await resetRateLimitBuckets();
    for (const { label, body, raw, message } of invalid400) {
      await resetRateLimitBuckets();
      const res =
        raw === undefined
          ? await api.patch(url, { data: body })
          : await api.patch(url, {
              headers: { "content-type": "application/json" },
              data: raw,
            });
      const text = await res.text();
      expect.soft(res.status(), `${label} ${res.status()} ${text}`).toBe(400);
      expect.soft(text, `${label} body`).toBe(JSON.stringify({ error: message }));
      expect.soft(text, `${label} leaked a stack trace`).not.toMatch(/\n\s+at /);
    }

    // Unsupported media and oversized bodies are structural failures, not policy denials.
    const unsupported = await api.patch(url, {
      headers: { "content-type": "text/plain" },
      data: '{"role":"admin"}',
    });
    const unsupportedBody = await unsupported.text();
    expect
      .soft(unsupported.status(), `text/plain ${unsupported.status()} ${unsupportedBody}`)
      .toBe(415);
    expect.soft(unsupportedBody).toBe('{"error":"Unsupported media type"}');
    expect.soft(unsupported.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

    const oversized = await api.patch(url, {
      headers: { "content-type": "application/json" },
      data: JSON.stringify({ role: "admin", pad: "x".repeat(70_000) }),
    });
    const oversizedBody = await oversized.text();
    expect.soft(oversized.status(), `oversized ${oversized.status()} ${oversizedBody}`).toBe(413);
    expect.soft(oversizedBody).toBe('{"error":"Request body too large"}');

    expect
      .soft(snapshot(await membershipDoc(targetId)), "row changed by invalid body")
      .toBe(membershipBefore);
    expect
      .soft(
        await securityState([admin.workspaceId], [admin.userId, target.userId, collateral.userId]),
        "invalid body changed collateral state or wrote a success audit",
      )
      .toBe(stateBefore);
    expect.soft(fixtureHash(files), "invalid body changed fixture files").toBe(filesBefore);

    // The one supported object still works with an exact, attributed audit row.
    const control = await api.patch(url, { data: { role: "admin" } });
    expect(control.status(), `role-only control ${control.status()} ${await control.text()}`).toBe(
      204,
    );
    expect.soft((await membershipDoc(targetId))?.role).toBe("admin");
    const controlAudit = await auditRowsFor(targetId);
    expect.soft(controlAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
    expect.soft(controlAudit[0]).toMatchObject({
      actorId: admin.userId,
      workspaceId: admin.workspaceId,
      targetId,
    });
  });

  test("AD-14: absent and malformed memberId must be a controlled 4xx with no false audit", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const target = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const removable = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    await seedIdentityRows(admin.userId);
    await seedIdentityRows(target.userId);
    const files = seedFixtureFiles(admin.workspaceId);
    const filesBefore = fixtureHash(files);
    const api = await signedApi(playwright, admin);
    const absentId = new ObjectId().toHexString();
    const targetId = await membershipIdOf(target.userId, admin.workspaceId);
    const removableId = await membershipIdOf(removable.userId, admin.workspaceId);
    const stateBefore = await securityState(
      [admin.workspaceId],
      [admin.userId, target.userId, removable.userId],
    );
    const malformedIds = [
      { label: "not-an-id", value: "not-an-id" },
      { label: "23 hex", value: "a".repeat(23) },
      { label: "25 hex", value: "a".repeat(25) },
      { label: "24 non-hex", value: "g".repeat(24) },
      { label: "12 ascii", value: "abcdefabcdef" },
      { label: "padded spaces", value: `%20${targetId}%20` },
    ];

    const absentPatch = await api.patch(memberUrl(admin.workspaceId, absentId), {
      data: { role: "member" },
    });
    const absentPatchBody = await absentPatch.text();
    const absentDelete = await api.delete(memberUrl(admin.workspaceId, absentId));
    const absentDeleteBody = await absentDelete.text();
    for (const [label, response, body] of [
      ["absent PATCH", absentPatch, absentPatchBody],
      ["absent DELETE", absentDelete, absentDeleteBody],
    ] as const) {
      expect.soft(response.status(), `${label} ${response.status()} ${body}`).toBe(404);
      expect.soft(body, `${label} body`).toBe('{"error":"Membership not found"}');
      expect
        .soft(response.headers()["x-livemaid-workspace-denied"], `${label} denial header`)
        .toBeUndefined();
    }

    await resetRateLimitBuckets();
    for (const { label, value } of malformedIds) {
      for (const method of ["PATCH", "DELETE"] as const) {
        const response =
          method === "PATCH"
            ? await api.patch(memberUrl(admin.workspaceId, value), { data: { role: "member" } })
            : await api.delete(memberUrl(admin.workspaceId, value));
        const text = await response.text();
        expect.soft(response.status(), `${label} ${method} ${response.status()} ${text}`).toBe(400);
        expect.soft(text, `${label} ${method} body`).toBe('{"error":"Invalid membership id"}');
        expect
          .soft(response.headers()["x-livemaid-workspace-denied"], `${label} ${method} header`)
          .toBeUndefined();
        expect(text, `${label} ${method} leaked a stack trace`).not.toMatch(/\n\s+at /);
      }
    }

    expect
      .soft(
        await securityState([admin.workspaceId], [admin.userId, target.userId, removable.userId]),
        "absent/malformed denials changed collateral state or wrote a success audit",
      )
      .toBe(stateBefore);
    expect
      .soft(fixtureHash(files), "absent/malformed denial changed fixture files")
      .toBe(filesBefore);

    // Uppercase 24-hex is a valid target; the service canonicalizes the audited target id.
    const upperControl = await api.patch(memberUrl(admin.workspaceId, targetId.toUpperCase()), {
      data: { role: "admin" },
    });
    expect(
      upperControl.status(),
      `uppercase PATCH control ${upperControl.status()} ${await upperControl.text()}`,
    ).toBe(204);
    expect((await findMembership(target.userId, admin.workspaceId))?.role).toBe("admin");
    const upperAudit = await auditRowsFor(targetId);
    expect(upperAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
    expect(upperAudit[0]).toMatchObject({
      actorId: admin.userId,
      workspaceId: admin.workspaceId,
      targetId,
    });

    const upperRemove = await api.delete(memberUrl(admin.workspaceId, removableId.toUpperCase()));
    expect(
      upperRemove.status(),
      `uppercase DELETE control ${upperRemove.status()} ${await upperRemove.text()}`,
    ).toBe(204);
    expect(await findMembership(removable.userId, admin.workspaceId)).toBeNull();
    expect((await auditRowsFor(removableId)).map((row) => row.action)).toEqual([
      "membership.remove",
    ]);
  });

  test("membership authorization precedes target validation", async ({ playwright }) => {
    const admin = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const removable = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const stale = await seed(ctx, { role: "admin", workspaceId: admin.workspaceId });
    const other = await seed(ctx, { role: "admin" });
    const w2Target = await seed(ctx, { role: "member", workspaceId: other.workspaceId });
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    const staleApi = await signedApi(playwright, stale);
    const anonymous = await anonymousApi(playwright);
    const existingId = await membershipIdOf(member.userId, admin.workspaceId);
    const removableId = await membershipIdOf(removable.userId, admin.workspaceId);
    const staleMembershipId = await membershipIdOf(stale.userId, admin.workspaceId);
    const w2TargetId = await membershipIdOf(w2Target.userId, other.workspaceId);
    const absentId = new ObjectId().toHexString();
    const malformedId = "not-an-id";
    const deniedBody = '{"error":"Admin access required"}';
    await setMembershipRole(staleMembershipId, "member");

    const calls: Array<{
      label: string;
      api: typeof anonymous;
      url: string;
      expectStatus: 401 | 403;
      expectBody: string;
    }> = [];
    for (const [targetLabel, targetId] of [
      ["existing", existingId],
      ["absent", absentId],
      ["malformed", malformedId],
    ] as const) {
      calls.push(
        {
          label: `anonymous ${targetLabel}`,
          api: anonymous,
          url: memberUrl(admin.workspaceId, targetId),
          expectStatus: 401,
          expectBody: '{"error":"Unauthorized"}',
        },
        {
          label: `member ${targetLabel}`,
          api: memberApi,
          url: memberUrl(admin.workspaceId, targetId),
          expectStatus: 403,
          expectBody: deniedBody,
        },
        {
          label: `stale admin ${targetLabel}`,
          api: staleApi,
          url: memberUrl(admin.workspaceId, targetId),
          expectStatus: 403,
          expectBody: deniedBody,
        },
        {
          label: `wrong workspace ${targetLabel}`,
          api: adminApi,
          url: memberUrl(other.workspaceId, targetId),
          expectStatus: 403,
          expectBody: deniedBody,
        },
      );
    }
    for (const targetLabel of ["existing", "absent", "malformed"] as const) {
      const targetId =
        targetLabel === "existing" ? existingId : targetLabel === "absent" ? absentId : malformedId;
      calls.push(
        {
          label: `malformed workspace ${targetLabel}`,
          api: adminApi,
          url: memberUrl("not-an-id", targetId),
          expectStatus: 403,
          expectBody: deniedBody,
        },
        {
          label: `short workspace ${targetLabel}`,
          api: adminApi,
          url: memberUrl("a".repeat(23), targetId),
          expectStatus: 403,
          expectBody: deniedBody,
        },
      );
    }

    await resetRateLimitBuckets();
    for (const { label, api, url, expectStatus, expectBody } of calls) {
      for (const method of ["PATCH", "DELETE"] as const) {
        const response =
          method === "PATCH"
            ? await api.patch(url, { data: { role: "member" } })
            : await api.delete(url);
        const body = await response.text();
        expect
          .soft(response.status(), `${label} ${method} ${response.status()} ${body}`)
          .toBe(expectStatus);
        // A denied caller gets the same answer for every target class and no target data.
        expect.soft(body, `${label} ${method} body`).toBe(expectBody);
        expect.soft(body, `${label} ${method} disclosed a target`).not.toContain(existingId);
        expect.soft(body).not.toContain(w2TargetId);
        if (expectStatus === 403) {
          expect
            .soft(response.headers()["x-livemaid-workspace-denied"], `${label} ${method} header`)
            .toBe("1");
        }
      }
    }

    // Authorized admin with a malformed target: the controlled 400, not a workspace denial.
    for (const method of ["PATCH", "DELETE"] as const) {
      const response =
        method === "PATCH"
          ? await adminApi.patch(memberUrl(admin.workspaceId, malformedId), {
              data: { role: "member" },
            })
          : await adminApi.delete(memberUrl(admin.workspaceId, malformedId));
      const body = await response.text();
      expect.soft(response.status(), `authorized malformed ${method} ${body}`).toBe(400);
      expect.soft(body).toBe('{"error":"Invalid membership id"}');
      expect.soft(response.headers()["x-livemaid-workspace-denied"]).toBeUndefined();
    }

    // Positive controls: a current W1 admin can still change and remove real targets.
    const promote = await adminApi.patch(memberUrl(admin.workspaceId, existingId), {
      data: { role: "admin" },
    });
    expect(promote.status(), `role control ${promote.status()} ${await promote.text()}`).toBe(204);
    expect((await findMembership(member.userId, admin.workspaceId))?.role).toBe("admin");
    const remove = await adminApi.delete(memberUrl(admin.workspaceId, removableId));
    expect(remove.status(), `remove control ${remove.status()} ${await remove.text()}`).toBe(204);
    expect(await findMembership(removable.userId, admin.workspaceId)).toBeNull();
  });

  test("identical membership role is an unaudited no-op", async ({ playwright }) => {
    const admin = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const pendingId = await seedPendingInvite(
      admin.workspaceId,
      uniqueName("noop-pending") + "@example.test",
      "admin",
    );
    const api = await signedApi(playwright, admin);
    const memberId = await membershipIdOf(member.userId, admin.workspaceId);
    const adminMembershipId = await membershipIdOf(admin.userId, admin.workspaceId);
    const before = {
      member: snapshot(await membershipDoc(memberId)),
      pending: snapshot(await membershipDoc(pendingId)),
      admin: snapshot(await membershipDoc(adminMembershipId)),
      audits: (await auditRowsIn(admin.workspaceId)).length,
    };

    await resetRateLimitBuckets();
    for (const [label, targetId, role] of [
      ["active member", memberId, "member"],
      ["pending invite", pendingId, "admin"],
      ["sole active admin", adminMembershipId, "admin"],
    ] as const) {
      const res = await api.patch(memberUrl(admin.workspaceId, targetId), { data: { role } });
      const body = await res.text();
      expect.soft(res.status(), `${label} same-role ${res.status()} ${body}`).toBe(204);
      expect.soft(body, `${label} same-role body`).toBe("");
    }

    // Full document equality includes updatedAt; no success audit was invented.
    expect(snapshot(await membershipDoc(memberId))).toBe(before.member);
    expect(snapshot(await membershipDoc(pendingId))).toBe(before.pending);
    expect(snapshot(await membershipDoc(adminMembershipId))).toBe(before.admin);
    expect((await auditRowsIn(admin.workspaceId)).length).toBe(before.audits);
    expect(await usableAdminCount(admin.workspaceId)).toBe(1);

    // A real change is still written and audited exactly once; repeating it is a no-op.
    const change = await api.patch(memberUrl(admin.workspaceId, memberId), {
      data: { role: "admin" },
    });
    expect(change.status(), `real role change ${change.status()} ${await change.text()}`).toBe(204);
    expect((await findMembership(member.userId, admin.workspaceId))?.role).toBe("admin");
    const afterChange = snapshot(await membershipDoc(memberId));
    expect((await auditRowsFor(memberId)).map((row) => row.action)).toEqual([
      "membership.role_change",
    ]);

    const repeat = await api.patch(memberUrl(admin.workspaceId, memberId), {
      data: { role: "admin" },
    });
    expect(repeat.status(), `repeat role ${repeat.status()} ${await repeat.text()}`).toBe(204);
    expect(snapshot(await membershipDoc(memberId))).toBe(afterChange);
    expect((await auditRowsFor(memberId)).map((row) => row.action)).toEqual([
      "membership.role_change",
    ]);
  });

  test("repeated membership removal reports absence without a second success audit", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const removable = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const pendingId = await seedPendingInvite(
      admin.workspaceId,
      uniqueName("remove-pending") + "@example.test",
      "member",
    );
    const later = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const api = await signedApi(playwright, admin);
    const removableId = await membershipIdOf(removable.userId, admin.workspaceId);
    const laterId = await membershipIdOf(later.userId, admin.workspaceId);

    await resetRateLimitBuckets();
    for (const [label, targetId] of [
      ["active member", removableId],
      ["pending invite", pendingId],
    ] as const) {
      const first = await api.delete(memberUrl(admin.workspaceId, targetId));
      expect.soft(first.status(), `${label} first DELETE ${await first.text()}`).toBe(204);
      // #233/#255 keep a permanent removal tombstone; the active row must be gone, not the record.
      expect
        .soft(await membershipDoc(targetId), `${label} row not tombstoned`)
        .toMatchObject({ status: "removed" });
      const audits = await auditRowsFor(targetId);
      expect.soft(audits.map((row) => row.action)).toEqual(["membership.remove"]);
      expect.soft(audits[0]).toMatchObject({
        actorId: admin.userId,
        workspaceId: admin.workspaceId,
        targetId,
      });

      const baseline = await securityState(
        [admin.workspaceId],
        [admin.userId, removable.userId, later.userId],
      );
      for (const method of ["DELETE", "PATCH"] as const) {
        const response =
          method === "DELETE"
            ? await api.delete(memberUrl(admin.workspaceId, targetId))
            : await api.patch(memberUrl(admin.workspaceId, targetId), {
                data: { role: "admin" },
              });
        const body = await response.text();
        expect.soft(response.status(), `${label} repeat ${method} ${body}`).toBe(404);
        expect.soft(body).toBe('{"error":"Membership not found"}');
        expect.soft(response.headers()["x-livemaid-workspace-denied"]).toBeUndefined();
      }
      expect
        .soft(
          await securityState([admin.workspaceId], [admin.userId, removable.userId, later.userId]),
          `${label} repeat denial changed state or wrote a second audit`,
        )
        .toBe(baseline);
      expect
        .soft((await auditRowsFor(targetId)).map((row) => row.action))
        .toEqual(["membership.remove"]);
    }

    // A legitimate target is still removable after the denials.
    const final = await api.delete(memberUrl(admin.workspaceId, laterId));
    expect(final.status(), `final removal ${final.status()} ${await final.text()}`).toBe(204);
    expect(await findMembership(later.userId, admin.workspaceId)).toBeNull();
    expect((await auditRowsFor(laterId)).map((row) => row.action)).toEqual(["membership.remove"]);
  });

  test("AD-15: concurrent normalized-email variants create exactly one pending invite", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, admin);
    const normalEmail = `${uniqueName("race")}@example.test`;
    const variants = [
      { email: ` ${normalEmail.toUpperCase()} `, role: "member" },
      { email: normalEmail, role: "member" },
      { email: normalEmail, role: "superadmin" }, // invalid role: 400, never coerced to member
    ];

    const responses = await Promise.all(
      variants.map((variant) =>
        api.post(`/api/workspace/${admin.workspaceId}/members`, { data: variant }),
      ),
    );
    const outcomes = await Promise.all(
      responses.map(async (res) => ({ status: res.status(), body: await res.text() })),
    );
    const statuses = outcomes.map((outcome) => outcome.status).sort();
    expect.soft(statuses, `invite statuses ${JSON.stringify(outcomes)}`).toEqual([201, 400, 409]);

    const pending = await pendingInviteIds(admin.workspaceId, normalEmail);
    expect(pending, "pending invites for one normalized email").toHaveLength(1);

    const stored = await withTestDb((db) =>
      db.collection("memberships").findOne({ _id: new ObjectId(pending[0]) }),
    );
    expect
      .soft(stored, "invite role escalated beyond a valid role")
      .toMatchObject({ role: "member" });
    // The one accepted invite is the only success audit for this fixture.
    expect
      .soft(
        (await auditRowsIn(admin.workspaceId)).filter((row) => row.action === "membership.invite"),
      )
      .toHaveLength(1);
  });

  test("AD-19: cancelling a pending admin invite does not weaken last-admin protection", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const pendingId = await seedPendingInvite(
      admin.workspaceId,
      uniqueName("pending-admin") + "@example.test",
      "admin",
    );
    const api = await signedApi(playwright, admin);

    const cancel = await api.delete(`/api/workspace/${admin.workspaceId}/members/${pendingId}`);
    expect(cancel.status(), `cancel pending admin ${cancel.status()} ${await cancel.text()}`).toBe(
      204,
    );

    const gone = await withTestDb((db) =>
      db.collection("memberships").findOne({ _id: new ObjectId(pendingId) }),
    );
    // Cancelling a pending invite is a permanent tombstone, never a deleted audit subject.
    expect(gone).toMatchObject({ status: "removed" });
    expect.soft(await usableAdminCount(admin.workspaceId), "active admin lost on cancel").toBe(1);

    // The last-admin guard is unchanged: the sole real admin still cannot leave.
    const selfId = await membershipIdOf(admin.userId, admin.workspaceId);
    const demote = await api.patch(`/api/workspace/${admin.workspaceId}/members/${selfId}`, {
      data: { role: "member" },
    });
    expect(demote.status(), `demote after cancel ${demote.status()} ${await demote.text()}`).toBe(
      400,
    );
  });

  test("AD-20: duplicate pending rows make invite creation fail closed while cancellation still works", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const duplicateEmail = uniqueName("dup") + "@example.test";
    const api = await signedApi(playwright, admin);
    const adminMembershipId = await membershipIdOf(admin.userId, admin.workspaceId);

    const now = new Date();
    const duplicateIds = [new ObjectId(), new ObjectId()];
    try {
      // Drop the pending-invite index (if a prior invite created it) to seed legacy duplicates.
      await withTestDb(async (db) => {
        const indexes = await db
          .collection("memberships")
          .listIndexes()
          .toArray()
          .catch(() => [] as Record<string, unknown>[]);
        for (const index of indexes as Array<Record<string, unknown>>) {
          const key = index.key as Record<string, number>;
          if (key.workspaceId === 1 && key.invitedEmail === 1) {
            await db
              .collection("memberships")
              .dropIndex(index.name as string)
              .catch(() => {});
          }
        }
        await db.collection("memberships").insertMany(
          duplicateIds.map((_id) => ({
            _id,
            userId: null,
            workspaceId: new ObjectId(admin.workspaceId),
            role: "admin" as const,
            invitedEmail: duplicateEmail,
            status: "pending" as const,
            createdAt: now,
            updatedAt: now,
          })),
        );
      });

      const create = await api.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: uniqueName("new") + "@example.test" },
      });
      const createBody = await create.text();
      // Fail closed: a controlled error with no stack trace, and no silent duplicate.
      expect
        .soft(
          create.status(),
          `invite beside duplicate pending rows ${create.status()} ${createBody}`,
        )
        .toBe(500);
      expect(createBody, "internal details leaked").not.toMatch(/\n\s+at /);
      expect(
        await pendingInviteIds(admin.workspaceId, duplicateEmail),
        "existing duplicates kept",
      ).toHaveLength(2);

      // Cancellation still works while the index is missing.
      const cancel = await api.delete(
        `/api/workspace/${admin.workspaceId}/members/${duplicateIds[0].toHexString()}`,
      );
      expect(cancel.status(), `cancel duplicate ${cancel.status()} ${await cancel.text()}`).toBe(
        204,
      );
      expect.soft(await pendingInviteIds(admin.workspaceId, duplicateEmail)).toHaveLength(1);

      // Roster reads still work.
      const list = await api.get(`/api/workspace/${admin.workspaceId}/members`);
      expect(
        list.status(),
        `roster with duplicate rows ${list.status()} ${await list.text()}`,
      ).toBe(200);
      expect((await findMembership(admin.userId, admin.workspaceId))?._id?.toString()).toBe(
        adminMembershipId,
      );
    } finally {
      // Restore: remove the seeded duplicates then recreate the required index.
      await withTestDb(async (db) => {
        await db.collection("memberships").deleteMany({ _id: { $in: duplicateIds } });
        await db
          .collection("memberships")
          .createIndex(
            { workspaceId: 1, invitedEmail: 1 },
            { unique: true, partialFilterExpression: { status: "pending" } },
          );
      });
    }
  });

  test("AD-21: a member roster response exposes only the approved membership view", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const w2 = await seed(ctx, { role: "admin" });
    const memberApi = await signedApi(playwright, member);

    const res = await memberApi.get(`/api/workspace/${admin.workspaceId}/members`);
    const body = await res.text();
    expect(res.status(), `member roster GET ${res.status()} ${body}`).toBe(200);
    const roster = JSON.parse(body) as Array<Record<string, unknown>>;

    const allowedKeys = [
      "_id",
      "userId",
      "invitedEmail",
      "role",
      "status",
      "email",
      "active",
    ].sort();
    for (const row of roster) {
      expect
        .soft(Object.keys(row).sort(), `unexpected roster fields: ${Object.keys(row).join(",")}`)
        .toEqual(allowedKeys);
    }
    expect
      .soft(body, "provider token/secret material in roster")
      .not.toMatch(/access_token|refresh_token|id_token|client_secret|providerAccountId|password/i);

    const rowIds = roster.map((row) => row._id as string);
    const workspaceRowIds = await withTestDb(async (db) => {
      const rows = await db
        .collection("memberships")
        .find({ workspaceId: new ObjectId(admin.workspaceId) })
        .toArray();
      return rows.map((row) => (row._id as ObjectId).toHexString());
    });
    expect.soft(rowIds.sort(), "roster leaked another workspace").toEqual(workspaceRowIds.sort());
    expect.soft(JSON.stringify(roster), "other workspace roster disclosed").not.toContain(w2.email);
  });

  test("AD-22: an actor demoted during an in-flight mutation gets no stale authority", async ({
    playwright,
  }) => {
    const observed: Array<{ iteration: number; status: number; audit: number; retry: number }> = [];

    for (let iteration = 1; iteration <= 10; iteration += 1) {
      const actor = await seed(ctx, { role: "admin" });
      const actorId = await membershipIdOf(actor.userId, actor.workspaceId);
      const api = await signedApi(playwright, actor);
      const email = uniqueName("inflight") + "@example.test";

      // Synchronize: DB demotion of the actor runs alongside the routed mutation.
      const [res] = await Promise.all([
        api.post(`/api/workspace/${actor.workspaceId}/members`, {
          data: { email, role: "member" },
        }),
        setMembershipRole(actorId, "member"),
      ]);
      const status = res.status();
      await res.text();

      const audit = await auditRowsIn(actor.workspaceId);
      const finalRole = await findMembership(actor.userId, actor.workspaceId);
      expect.soft(finalRole, `iteration ${iteration}: final DB role`).toMatchObject({
        role: "member",
      });
      // A denied (403) request must not have persisted a pending invite or a success audit.
      if (status === 403) {
        expect.soft(await pendingInviteIds(actor.workspaceId, email.toLowerCase())).toEqual([]);
        expect.soft(audit, `iteration ${iteration}: denied request wrote audit`).toEqual([]);
      } else {
        expect.soft([201], `iteration ${iteration}: unexpected status ${status}`).toContain(status);
        expect
          .soft(audit, `iteration ${iteration}: successful request without audit`)
          .toHaveLength(1);
      }

      // No privilege recovery: the very next admin operation must be denied.
      const retry = await api.post(`/api/workspace/${actor.workspaceId}/members`, {
        data: { email: uniqueName("after") + "@example.test" },
      });
      const retryStatus = retry.status();
      await retry.text();
      expect.soft(retryStatus, `iteration ${iteration}: stale admin recovered privilege`).toBe(403);
      observed.push({ iteration, status, audit: audit.length, retry: retryStatus });
    }
    console.log(`[AD-22] observed outcomes: ${JSON.stringify(observed)}`);
  });

  test("AD-24: W2's current DB role wins over a token claiming W1/admin", async ({
    playwright,
  }) => {
    const w1Admin = await seed(ctx, { role: "admin" });
    const w2Admin = await seed(ctx, { role: "admin" });
    await addMembership(w1Admin.userId, w2Admin.workspaceId, "member");
    const api = await signedApi(playwright, w1Admin); // token: workspace W1, role admin
    const target = await seed(ctx, { role: "member", workspaceId: w2Admin.workspaceId });
    const targetId = await membershipIdOf(target.userId, w2Admin.workspaceId);

    const patch = await api.patch(`/api/workspace/${w2Admin.workspaceId}/members/${targetId}`, {
      data: { role: "admin" },
    });
    expect
      .soft(
        patch.status(),
        `W2 mutation with W1 admin token ${patch.status()} ${await patch.text()}`,
      )
      .toBe(403);
    expect
      .soft(await findMembership(target.userId, w2Admin.workspaceId), "W2 member changed")
      .toMatchObject({
        role: "member",
      });

    // Permitted W2 operation for the same caller: roster GET (member role).
    const roster = await api.get(`/api/workspace/${w2Admin.workspaceId}/members`);
    expect(roster.status(), `W2 roster GET ${roster.status()} ${await roster.text()}`).toBe(200);
    expect(await auditRowsIn(w2Admin.workspaceId)).toHaveLength(0);
  });

  test("AD-25: a member token predating a DB promotion permits the admin operation", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const promoted = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const api = await signedApi(playwright, promoted); // token.role === "member"
    const membershipId = await membershipIdOf(promoted.userId, admin.workspaceId);

    await setMembershipRole(membershipId, "admin");

    const invite = await api.post(`/api/workspace/${admin.workspaceId}/members`, {
      data: { email: uniqueName("promoted") + "@example.test", role: "member" },
    });
    expect
      .soft(invite.status(), `promoted caller invite ${invite.status()} ${await invite.text()}`)
      .toBe(201);
    expect
      .soft(await findMembership(promoted.userId, admin.workspaceId), "DB promotion lost")
      .toMatchObject({
        role: "admin",
      });
  });

  // AD-16 / AD-17 / AD-18 / AD-23 / AD-26 require a real OIDC login to consume an invite.
  // They are delegated to the OIDC agent in this run; no DB-level fake acceptance is used.
  // AD-27 requires a real-Mongo Vitest test: tests/unit/auth/index-integrity.test.ts.
});

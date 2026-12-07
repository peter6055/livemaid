// #255 durability: staged membership grants must complete cleanly and must not leave an
// unverifiable `_grant` marker that wedges the next transition. Real HTTP, real disposable
// MongoDB, real security locks — no mocked authorization or journal.
import { test, expect } from "@playwright/test";
import { ObjectId } from "mongodb";
import {
  auditRowsFor,
  findMembership,
  seedWorkspace,
  signedApi,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";

const workspaceIds: string[] = [];
const userIds: string[] = [];

/** Collections keyed by operation id / synthetic id strings rather than ObjectIds. */
type StringIdDoc = { _id: string } & Record<string, unknown>;

function track(...seeded: SeededWorkspace[]): void {
  for (const entry of seeded) {
    workspaceIds.push(entry.workspaceId);
    userIds.push(entry.userId);
  }
}

async function membershipDoc(id: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("memberships").findOne({ _id: new ObjectId(id) })) as Record<
        string,
        unknown
      > | null,
  );
}

async function journalsFor(targetId: string): Promise<Array<Record<string, unknown>>> {
  return withTestDb(
    async (db) =>
      (await db
        .collection("mutationJournal")
        .find({ "intent.targetId": targetId })
        .toArray()) as unknown as Array<Record<string, unknown>>,
  );
}

async function heldLock(workspaceId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection<StringIdDoc>("securityLocks").findOne({
        _id: `workspace:${workspaceId}`,
      })) as Record<string, unknown> | null,
  );
}

function auditsByOperation(rows: Array<Record<string, unknown>>): Map<unknown, number> {
  const counts = new Map<unknown, number>();
  for (const row of rows) counts.set(row.operationId, (counts.get(row.operationId) ?? 0) + 1);
  return counts;
}

async function assertClean(
  membershipId: string,
  workspaceId: string,
  expectedRows: number,
): Promise<void> {
  const journals = await journalsFor(membershipId);
  expect(journals, "journal rows for the membership").toHaveLength(expectedRows);
  expect(
    journals.filter((row) => row.state === "applying"),
    "no journal may remain applying",
  ).toHaveLength(0);
  expect(
    journals.filter((row) => row.state === "complete"),
    "every applied operation completed",
  ).toHaveLength(expectedRows);

  const audits = await auditRowsFor(membershipId);
  const counts = auditsByOperation(audits);
  expect(audits, "one success audit per applied operation").toHaveLength(expectedRows);
  for (const [, count] of counts) expect(count, "duplicate audit for one operation").toBe(1);

  expect(await heldLock(workspaceId), "workspace lock must be released").toBeNull();
}

test.describe("durable membership transitions (#255)", () => {
  test.afterEach(async () => {
    const workspaces = [...new Set(workspaceIds)];
    const users = [...new Set(userIds)];
    workspaceIds.length = 0;
    userIds.length = 0;
    if (workspaces.length === 0 && users.length === 0) return;
    await withTestDb(async (db) => {
      const wsIds = workspaces.map((id) => new ObjectId(id));
      const userIds = users.map((id) => new ObjectId(id));
      await db
        .collection<StringIdDoc>("securityLocks")
        .deleteMany({ _id: { $in: workspaces.map((id) => `workspace:${id}`) } });
      await db.collection("auditLogs").deleteMany({
        $or: [{ workspaceId: { $in: workspaces } }, { actorId: { $in: users } }],
      });
      await db
        .collection("mutationJournal")
        .deleteMany({ "intent.workspaceId": { $in: workspaces } });
      await db.collection("memberships").deleteMany({ workspaceId: { $in: wsIds } });
      await db.collection("workspaces").deleteMany({ _id: { $in: wsIds } });
      await db.collection("users").deleteMany({ _id: { $in: userIds } });
    });
  });

  test("promote then demote removes the staged grant, audits once and frees the lock", async ({
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    track(admin, member);
    const api = await signedApi(playwright, admin);
    const membership = await findMembership(member.userId, admin.workspaceId);
    expect(membership, "seeded member membership").toBeTruthy();
    const membershipId = String(membership!._id);
    const url = `/api/workspace/${admin.workspaceId}/members/${membershipId}`;
    try {
      const promote = await api.patch(url, { data: { role: "admin" } });
      expect(promote.status(), await promote.text()).toBe(204);
      const promoted = await membershipDoc(membershipId);
      expect(promoted).toMatchObject({ role: "admin", status: "active" });
      expect(promoted?._grant, "promotion stages a grant marker").toBeTruthy();

      const demote = await api.patch(url, { data: { role: "member" } });
      expect(demote.status(), await demote.text()).toBe(204);
      const demoted = await membershipDoc(membershipId);
      expect(demoted).toMatchObject({ role: "member", status: "active" });
      expect(demoted?._grant, "demotion must remove the staged grant").toBeUndefined();

      await assertClean(membershipId, admin.workspaceId, 2);
    } finally {
      await api.dispose();
    }
  });

  test("promote then remove (admin) removes the grant, audits once and frees the lock", async ({
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    track(admin, member);
    const api = await signedApi(playwright, admin);
    const membership = await findMembership(member.userId, admin.workspaceId);
    expect(membership).toBeTruthy();
    const membershipId = String(membership!._id);
    const url = `/api/workspace/${admin.workspaceId}/members/${membershipId}`;
    try {
      const promote = await api.patch(url, { data: { role: "admin" } });
      expect(promote.status(), await promote.text()).toBe(204);

      const remove = await api.delete(url);
      expect(remove.status(), await remove.text()).toBe(204);
      const removed = await membershipDoc(membershipId);
      expect(removed).toMatchObject({ role: "admin", status: "removed" });
      expect(removed?.removedAt).toBeTruthy();
      expect(removed?._grant, "removal must remove the staged grant").toBeUndefined();

      const journals = await journalsFor(membershipId);
      expect(journals.filter((row) => row.state === "applying")).toHaveLength(0);
      expect(journals).toHaveLength(2);
      const actions = (await auditRowsFor(membershipId)).map((row) => row.action);
      expect(actions).toContain("membership.role_change");
      expect(actions).toContain("membership.remove");
      await assertClean(membershipId, admin.workspaceId, 2);
    } finally {
      await api.dispose();
    }
  });

  test("promote audit 503 reconciles on the next demote and leaves one audit", async ({
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    track(admin, member);
    const api = await signedApi(playwright, admin);
    const membership = await findMembership(member.userId, admin.workspaceId);
    expect(membership).toBeTruthy();
    const membershipId = String(membership!._id);
    const url = `/api/workspace/${admin.workspaceId}/members/${membershipId}`;
    let failedBody: { error?: string; outcome?: string; operationId?: string } = {};
    try {
      try {
        await withTestDb((db) =>
          db.command({
            collMod: "auditLogs",
            validator: {
              $jsonSchema: { bsonType: "object", required: ["__audit_insert_forbidden__"] },
            },
            validationLevel: "strict",
          }),
        );
        const failed = await api.patch(url, { data: { role: "admin" } });
        failedBody = JSON.parse((await failed.text()) || "{}");
        expect(failed.status(), "rejected audit is a durable pending 503").toBe(503);
      } finally {
        await withTestDb((db) =>
          db.command({ collMod: "auditLogs", validator: {}, validationLevel: "strict" }),
        ).catch(() => {});
      }

      expect(failedBody.error).toBe("mutation_pending");
      expect(failedBody.outcome).toBe("applied_pending_audit");
      expect(typeof failedBody.operationId, "pending body cites the operation").toBe("string");
      const pendingJournal = await withTestDb((db) =>
        db.collection<StringIdDoc>("mutationJournal").findOne({ _id: failedBody.operationId! }),
      );
      expect(pendingJournal?.state).toBe("applied");
      const staged = await membershipDoc(membershipId);
      expect(staged).toMatchObject({ role: "admin", status: "active" });
      expect(staged?._grant).toBeTruthy();

      // The next transition completes the prior grant before applying the demotion.
      const demote = await api.patch(url, { data: { role: "member" } });
      expect(demote.status(), await demote.text()).toBe(204);
      const demoted = await membershipDoc(membershipId);
      expect(demoted).toMatchObject({ role: "member", status: "active" });
      expect(demoted?._grant, "reconciled demotion must remove the staged grant").toBeUndefined();

      const promotionAudit = (await auditRowsFor(membershipId)).filter(
        (row) => row.operationId === failedBody.operationId,
      );
      expect(promotionAudit, "exactly one recovered promotion audit").toHaveLength(1);
      await assertClean(membershipId, admin.workspaceId, 2);
    } finally {
      await api.dispose();
    }
  });
});

// Object / function / property authorization cases AC-01 … AC-24 from
// reference/plans/auth-api-security-testplan.md §5.A (private planning issue #227).
//
// Every case drives the real Next.js server (auth mode), real disposable MongoDB and the real
// throwaway LIVEMAID_DATA_DIR. Policy under test is D1 from
// /tmp/opencode/livemaid-security/policy-decisions.md: a record is reachable only when
// `workspaceId === session workspace` AND (`createdBy === user` OR admin && no creator).
// Current creator-only behaviour is therefore a FAIL, never an accepted expectation.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ObjectId } from "mongodb";
import { test, expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import {
  addMembership,
  addWorkspace,
  anonymousApi,
  auditRowsFor,
  countAuditRows,
  createDiagram,
  createFolder,
  dataDir,
  deleteDiagramFixture,
  deleteFolderFixture,
  findMembership,
  listDiagramFixtureIds,
  readDiagramFixture,
  readFolderFixture,
  seedCreatorlessDiagram,
  seedPendingInvite,
  seedWorkspace,
  signInAs,
  signedApi,
  uniqueName,
  withTestDb,
  writeDiagramFixture,
  writeFolderFixture,
  type SeededWorkspace,
} from "./security-fixtures";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";

type Doc = Record<string, unknown>;

/** Assert a status and print the request label, status and body when it differs. */
async function expectStatus(res: APIResponse, expected: number, label: string): Promise<string> {
  const body = await res.text();
  expect(res.status(), `${label}: expected ${expected}, got ${res.status()}, body=${body}`).toBe(
    expected,
  );
  return body;
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

async function getJson<T>(res: APIResponse, label: string): Promise<T> {
  const body = await expectStatus(res, 200, label);
  return parseJson<T>(body);
}

function snapshot(id: string): Doc | null {
  return readDiagramFixture(id);
}

function folderSnapshot(id: string): Doc | null {
  return readFolderFixture(id);
}

/** Raw on-disk bytes: a denial must leave every participating file byte-identical. */
function rawFolder(id: string): string {
  return readFileSync(path.join(dataDir(), "folders", `${id}.json`), "utf-8");
}
function rawDiagram(id: string): string {
  return readFileSync(path.join(dataDir(), `${id}.json`), "utf-8");
}

const DELETE_CONFLICT = { error: "Folder cannot be deleted" };
const DELETE_NOT_FOUND = { error: "Folder not found" };

async function membershipId(userId: string, workspaceId: string): Promise<string> {
  const membership = await findMembership(userId, workspaceId);
  expect(membership, `active membership ${userId}@${workspaceId} must exist`).toBeTruthy();
  return String((membership as { _id: unknown })._id);
}

/** Best-effort removal of records created by a test; never throws. */
async function cleanupApiRecords(
  api: APIRequestContext | undefined,
  diagramIds: string[],
  folderIds: string[],
): Promise<void> {
  if (api) {
    for (const id of diagramIds) await api.delete(`/api/diagrams/${id}`).catch(() => {});
    for (const id of folderIds) await api.delete(`/api/folders/${id}`).catch(() => {});
  }
  for (const id of diagramIds) deleteDiagramFixture(id);
  for (const id of folderIds) deleteFolderFixture(id);
}

async function membershipsIn(workspaceId: string): Promise<number> {
  return withTestDb((db) => db.collection("memberships").countDocuments({ workspaceId }));
}

// ── AC-01 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-01: anonymous callers get 401 JSON on every protected endpoint", () => {
  test("every supported method of every protected API is rejected without a write", async ({
    playwright,
  }) => {
    const owner = await seedWorkspace({ role: "admin" });
    const ownerApi = await signedApi(playwright, owner);
    const diagram = await createDiagram(ownerApi, uniqueName("ac01-diagram"));
    const folder = await createFolder(ownerApi, uniqueName("ac01-folder"));
    const memberId = await membershipId(owner.userId, owner.workspaceId);
    const filesBefore = listDiagramFixtureIds().length;
    const auditBefore = await countAuditRows();
    const api = await anonymousApi(playwright);

    const cases: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/diagrams" },
      { method: "POST", path: "/api/diagrams" },
      { method: "GET", path: `/api/diagrams/${diagram.id}` },
      { method: "PUT", path: `/api/diagrams/${diagram.id}` },
      { method: "DELETE", path: `/api/diagrams/${diagram.id}` },
      { method: "GET", path: `/api/diagrams/${diagram.id}/comments` },
      { method: "POST", path: `/api/diagrams/${diagram.id}/comments` },
      { method: "PATCH", path: `/api/diagrams/${diagram.id}/comments` },
      { method: "GET", path: "/api/folders" },
      { method: "POST", path: "/api/folders" },
      { method: "GET", path: `/api/folders/${folder.id}` },
      { method: "PUT", path: `/api/folders/${folder.id}` },
      { method: "DELETE", path: `/api/folders/${folder.id}` },
      { method: "GET", path: "/api/preferences" },
      { method: "PATCH", path: "/api/preferences" },
      { method: "GET", path: `/api/workspace/${owner.workspaceId}/members` },
      { method: "POST", path: `/api/workspace/${owner.workspaceId}/members` },
      { method: "PATCH", path: `/api/workspace/${owner.workspaceId}/members/${memberId}` },
      { method: "DELETE", path: `/api/workspace/${owner.workspaceId}/members/${memberId}` },
    ];

    try {
      for (const item of cases) {
        const res = await api.fetch(item.path, { method: item.method });
        const body = await expectStatus(res, 401, `${item.method} ${item.path} (anonymous)`);
        expect(parseJson<Doc>(body), `${item.method} ${item.path} must not leak data`).toEqual({
          error: "Unauthorized",
        });
      }

      // Public exceptions are exactly the allowlisted ones.
      expect((await api.get("/health")).status()).toBe(200);
      expect((await api.get("/api/auth/session")).status()).toBe(200);

      // No anonymous request wrote anything.
      expect(listDiagramFixtureIds().length).toBe(filesBefore);
      expect(await countAuditRows()).toBe(auditBefore);
      expect(snapshot(diagram.id)?.deletedAt).toBeNull();
      expect(folderSnapshot(folder.id)?.deletedAt).toBeNull();
    } finally {
      await cleanupApiRecords(ownerApi, [diagram.id], [folder.id]);
      await ownerApi.dispose();
      await api.dispose();
    }
  });
});

// ── AC-02 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-02: pending, removed, disabled and membership-less identities", () => {
  test("none of them can read or write protected resources", async ({ playwright }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const pendingUser = await seedWorkspace({ role: "member" });
    const removedUser = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const disabledUser = await seedWorkspace({
      role: "member",
      workspaceId: admin.workspaceId,
      active: false,
    });
    const outsider = await seedWorkspace({ role: "member" });
    const adminApi = await signedApi(playwright, admin);
    const ownerDiagram = await createDiagram(adminApi, uniqueName("ac02-owner"));
    const filesBefore = listDiagramFixtureIds().length;
    const auditBefore = await countAuditRows();

    // Pending invite: a membership row with no userId.
    const pendingEmail = `${uniqueName("pending")}@example.test`;
    await seedPendingInvite(admin.workspaceId, pendingEmail);
    const pendingToken = {
      ...pendingUser,
      workspaceId: admin.workspaceId,
    } as SeededWorkspace;

    // Removed membership: user + active membership are seeded, then the membership is deleted.
    await withTestDb((db) =>
      db.collection("memberships").deleteMany({ userId: new ObjectId(removedUser.userId) }),
    );

    const outsiderToken = { ...outsider, workspaceId: admin.workspaceId } as SeededWorkspace;
    const contexts = await Promise.all(
      [pendingToken, removedUser, disabledUser, outsiderToken].map(async (identity, index) => ({
        label: ["pending", "removed", "disabled", "no-membership"][index],
        api: await signedApi(playwright, identity),
      })),
    );

    try {
      for (const { label, api } of contexts) {
        expect(
          await expectStatus(await api.get("/api/diagrams"), 401, `${label}: GET /api/diagrams`),
        ).toContain("Unauthorized");
        await expectStatus(
          await api.post("/api/diagrams", { data: { name: uniqueName(`${label}-write`) } }),
          401,
          `${label}: POST /api/diagrams`,
        );
        await expectStatus(
          await api.get(`/api/diagrams/${ownerDiagram.id}`),
          401,
          `${label}: GET foreign diagram`,
        );
        await expectStatus(
          await api.get(`/api/workspace/${admin.workspaceId}/members`),
          401,
          `${label}: GET members`,
        );
      }

      // A signed token whose payload carries no workspace is denied (401), never an empty success.
      const noWorkspace = await signedApi(playwright, { ...outsider, workspaceId: "" });
      const noWorkspaceList = await expectStatus(
        await noWorkspace.get("/api/diagrams"),
        401,
        "no-workspace: GET /api/diagrams",
      );
      expect(noWorkspaceList).toContain("Unauthorized");
      await expectStatus(
        await noWorkspace.post("/api/diagrams", { data: { name: uniqueName("ac02-nws") } }),
        401,
        "no-workspace: POST /api/diagrams",
      );
      await noWorkspace.dispose();

      expect(listDiagramFixtureIds().length).toBe(filesBefore);
      expect(await countAuditRows()).toBe(auditBefore);
    } finally {
      for (const { api } of contexts) await api.dispose();
      await cleanupApiRecords(adminApi, [ownerDiagram.id], []);
      await adminApi.dispose();
    }
  });
});

// ── AC-03 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-03: same-workspace peers cannot see each other's lists, totals or folders", () => {
  test("list, pagination and search reveal nothing about the other member", async ({
    playwright,
  }) => {
    const workspace = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m2 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const m2Api = await signedApi(playwright, m2);
    const secret = `SECRET-M2-${randomUUID()}`;
    const m1Name = uniqueName("ac03-m1");
    const m2Name = `${uniqueName("ac03-m2")}-${secret}`;
    const d1 = await createDiagram(m1Api, m1Name, { code: `flowchart TD\n  ${m1Name} --> B` });
    const d2 = await createDiagram(m2Api, m2Name, { code: `flowchart TD\n  ${secret} --> B` });
    const m2Folder = await createFolder(m2Api, `${uniqueName("ac03-m2-folder")}-${secret}`);

    try {
      const list = await getJson<{ items: Doc[]; total: number }>(
        await m1Api.get("/api/diagrams"),
        "M1: GET /api/diagrams",
      );
      expect(list.items.map((item) => item.id)).toContain(d1.id);
      expect(list.items.map((item) => item.id)).not.toContain(d2.id);
      expect(list.total).toBe(list.items.length);
      expect(JSON.stringify(list)).not.toContain(secret);

      const paged = await getJson<{ items: Doc[]; total: number }>(
        await m1Api.get("/api/diagrams?limit=1&offset=0"),
        "M1: GET paginated",
      );
      expect(paged.total).toBe(list.total);
      expect(paged.items.length).toBeLessThanOrEqual(1);
      expect(JSON.stringify(paged)).not.toContain(secret);

      const searched = await getJson<{ items: Doc[]; total: number }>(
        await m1Api.get(`/api/diagrams?search=${encodeURIComponent(secret)}`),
        "M1: search for M2 marker",
      );
      expect(searched.items).toEqual([]);
      expect(searched.total).toBe(0);

      const folders = await getJson<Doc[]>(await m1Api.get("/api/folders"), "M1: GET /api/folders");
      expect(folders.map((folder) => folder.id)).not.toContain(m2Folder.id);
      expect(JSON.stringify(folders)).not.toContain(secret);
    } finally {
      await cleanupApiRecords(m1Api, [d1.id], []);
      await cleanupApiRecords(m2Api, [d2.id], [m2Folder.id]);
      await m1Api.dispose();
      await m2Api.dispose();
    }
  });
});

// ── AC-04 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-04: direct read of another member's diagram is 404 with no leak", () => {
  test("GET by id hides code, name, comments, subpages and history", async ({ playwright }) => {
    const workspace = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m2 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const m2Api = await signedApi(playwright, m2);
    const secret = `SECRET-AC04-${randomUUID()}`;
    const d2 = await createDiagram(m2Api, `${uniqueName("ac04-private")}-${secret}`, {
      code: `flowchart TD\n  ${secret} --> B`,
      subPages: [{ id: "sp-forged", name: `${secret}-subpage`, code: secret }],
    });

    try {
      const foreign = await m1Api.get(`/api/diagrams/${d2.id}`);
      const body = await expectStatus(foreign, 404, "M1: GET M2 diagram");
      expect(body).not.toContain(secret);
      const absent = await m1Api.get(`/api/diagrams/absent-${randomUUID()}`);
      // Foreign and absent must be indistinguishable.
      expect(await expectStatus(absent, 404, "M1: GET absent diagram")).toBe(body);

      // Positive control: M2 can read its own diagram.
      const own = await getJson<Doc>(
        await m2Api.get(`/api/diagrams/${d2.id}`),
        "M2: GET own diagram",
      );
      expect(own.id).toBe(d2.id);
      expect(own.code).toContain(secret);
    } finally {
      await cleanupApiRecords(m2Api, [d2.id], []);
      await m1Api.dispose();
      await m2Api.dispose();
    }
  });
});

// ── AC-05 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-05: cross-owner diagram update and delete are denied and change nothing", () => {
  test("PUT and DELETE return 404, the file is byte-identical and no success audit appears", async ({
    playwright,
  }) => {
    const workspace = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const ownerApi = await signedApi(playwright, workspace);
    const secret = `SECRET-AC05-${randomUUID()}`;
    const diagram = await createDiagram(ownerApi, uniqueName("ac05-private"), {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const before = snapshot(diagram.id);
    const auditBefore = (await auditRowsFor(diagram.id)).length;

    try {
      const put = await m1Api.put(`/api/diagrams/${diagram.id}`, {
        data: { name: "hijacked", code: `flowchart TD\n  HIJACKED-${secret}` },
      });
      const putBody = await expectStatus(put, 404, "M1: PUT foreign diagram");
      expect(putBody).not.toContain(secret);

      const del = await m1Api.delete(`/api/diagrams/${diagram.id}`);
      await expectStatus(del, 404, "M1: DELETE foreign diagram");

      expect(snapshot(diagram.id)).toEqual(before);
      expect((await auditRowsFor(diagram.id)).length).toBe(auditBefore);

      // Positive control: owner can update the same document.
      const own = await ownerApi.put(`/api/diagrams/${diagram.id}`, {
        data: { name: "owner-renamed" },
      });
      await expectStatus(own, 200, "owner: PUT own diagram");
      expect(snapshot(diagram.id)?.name).toBe("owner-renamed");
    } finally {
      await cleanupApiRecords(ownerApi, [diagram.id], []);
      await m1Api.dispose();
      await ownerApi.dispose();
    }
  });
});

// ── AC-06 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-06: another member's folder cannot be read, renamed, moved, starred or deleted", () => {
  test("every folder operation is 404 and descendants stay unchanged", async ({ playwright }) => {
    const workspace = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const ownerApi = await signedApi(playwright, workspace);
    const folder = await createFolder(ownerApi, uniqueName("ac06-private"));
    const childFolder = await createFolder(ownerApi, uniqueName("ac06-child"), folder.id);
    const childDiagram = await createDiagram(ownerApi, uniqueName("ac06-inside"), {
      folderId: folder.id,
      code: "flowchart TD\n  INSIDE --> B",
    });
    const beforeFolder = folderSnapshot(folder.id);
    const beforeChildFolder = folderSnapshot(childFolder.id);
    const beforeChildDiagram = snapshot(childDiagram.id);

    try {
      await expectStatus(await m1Api.get(`/api/folders/${folder.id}`), 404, "M1: GET folder");
      await expectStatus(
        await m1Api.put(`/api/folders/${folder.id}`, { data: { name: "hijacked" } }),
        404,
        "M1: rename folder",
      );
      await expectStatus(
        await m1Api.put(`/api/folders/${folder.id}`, { data: { parentId: null } }),
        404,
        "M1: move folder",
      );
      await expectStatus(
        await m1Api.put(`/api/folders/${folder.id}`, { data: { starred: true } }),
        404,
        "M1: star folder",
      );
      await expectStatus(await m1Api.delete(`/api/folders/${folder.id}`), 404, "M1: DELETE folder");

      expect(folderSnapshot(folder.id)).toEqual(beforeFolder);
      expect(folderSnapshot(childFolder.id)).toEqual(beforeChildFolder);
      expect(snapshot(childDiagram.id)).toEqual(beforeChildDiagram);

      // Positive control: the owner may rename it.
      await expectStatus(
        await ownerApi.put(`/api/folders/${folder.id}`, { data: { name: "owner-renamed" } }),
        200,
        "owner: rename own folder",
      );
    } finally {
      await cleanupApiRecords(ownerApi, [childDiagram.id], [childFolder.id, folder.id]);
      await m1Api.dispose();
      await ownerApi.dispose();
    }
  });
});

// ── AC-07 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-07: workspace admin does not override a member's privacy", () => {
  test("admin list and direct read exclude member-owned records", async ({ playwright }) => {
    const workspace = await seedWorkspace({ role: "admin" });
    const admin = await seedWorkspace({ role: "admin", workspaceId: workspace.workspaceId });
    const member = await seedWorkspace({ role: "member", workspaceId: workspace.workspaceId });
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    const secret = `SECRET-AC07-${randomUUID()}`;
    const privateDiagram = await createDiagram(
      memberApi,
      `${uniqueName("ac07-private")}-${secret}`,
      {
        code: `flowchart TD\n  ${secret} --> B`,
      },
    );
    const privateFolder = await createFolder(memberApi, `${uniqueName("ac07-folder")}-${secret}`);

    try {
      const list = await getJson<{ items: Doc[]; total: number }>(
        await adminApi.get("/api/diagrams"),
        "admin: GET /api/diagrams",
      );
      expect(list.items.map((item) => item.id)).not.toContain(privateDiagram.id);
      expect(JSON.stringify(list)).not.toContain(secret);

      const folders = await getJson<Doc[]>(
        await adminApi.get("/api/folders"),
        "admin: GET /api/folders",
      );
      expect(folders.map((folder) => folder.id)).not.toContain(privateFolder.id);
      expect(JSON.stringify(folders)).not.toContain(secret);

      const read = await adminApi.get(`/api/diagrams/${privateDiagram.id}`);
      expect(await expectStatus(read, 404, "admin: GET member diagram")).not.toContain(secret);
      await expectStatus(
        await adminApi.get(`/api/folders/${privateFolder.id}`),
        404,
        "admin: GET member folder",
      );

      // Positive control: the member still sees their own records.
      const own = await getJson<{ items: Doc[] }>(
        await memberApi.get("/api/diagrams"),
        "member: GET own list",
      );
      expect(own.items.map((item) => item.id)).toContain(privateDiagram.id);
    } finally {
      await cleanupApiRecords(memberApi, [privateDiagram.id], [privateFolder.id]);
      await adminApi.dispose();
      await memberApi.dispose();
    }
  });
});

// ── AC-08 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-08: a W2 admin/member cannot reach W1 objects or member APIs", () => {
  test("cross-workspace object reads and member administration are denied", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const w2Admin = await seedWorkspace({ role: "admin" });
    const w2Member = await seedWorkspace({ role: "member", workspaceId: w2Admin.workspaceId });
    const w1Api = await signedApi(playwright, w1);
    const b1Api = await signedApi(playwright, w2Admin);
    const b2Api = await signedApi(playwright, w2Member);
    const secret = `SECRET-AC08-${randomUUID()}`;
    const w1Diagram = await createDiagram(w1Api, `${uniqueName("ac08-w1")}-${secret}`, {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const w1Folder = await createFolder(w1Api, uniqueName("ac08-w1-folder"));
    const membersBefore = await membershipsIn(w1.workspaceId);

    try {
      for (const [label, api] of [
        ["B1 (W2 admin)", b1Api],
        ["B2 (W2 member)", b2Api],
      ] as const) {
        const read = await api.get(`/api/diagrams/${w1Diagram.id}`);
        expect(await expectStatus(read, 404, `${label}: GET W1 diagram`)).not.toContain(secret);
        await expectStatus(
          await api.get(`/api/folders/${w1Folder.id}`),
          404,
          `${label}: GET W1 folder`,
        );
        await expectStatus(
          await api.get(`/api/workspace/${w1.workspaceId}/members`),
          403,
          `${label}: GET W1 members`,
        );
        await expectStatus(
          await api.post(`/api/workspace/${w1.workspaceId}/members`, {
            data: { email: `intruder-${randomUUID()}@example.test`, role: "admin" },
          }),
          403,
          `${label}: POST W1 invite`,
        );
      }

      expect(await membershipsIn(w1.workspaceId)).toBe(membersBefore);

      // Positive control: W1 owner still reads its own object.
      await expectStatus(
        await w1Api.get(`/api/diagrams/${w1Diagram.id}`),
        200,
        "W1 owner: GET own diagram",
      );
    } finally {
      await cleanupApiRecords(w1Api, [w1Diagram.id], [w1Folder.id]);
      await w1Api.dispose();
      await b1Api.dispose();
      await b2Api.dispose();
    }
  });
});

// ── AC-09 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-09: foreign workspaceId query on list endpoints is 403, not a fallback", () => {
  test("lists reject a workspace the caller does not belong to", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const m1Api = await signedApi(playwright, m1);
    const w2Api = await signedApi(playwright, w2);
    const w2Name = `${uniqueName("ac09-w2")}-${randomUUID()}`;
    const w2Diagram = await createDiagram(w2Api, w2Name);

    try {
      for (const path of [
        `/api/diagrams?workspaceId=${w2.workspaceId}`,
        `/api/folders?workspaceId=${w2.workspaceId}`,
      ]) {
        const res = await m1Api.get(path);
        const body = await expectStatus(res, 403, `M1: GET ${path}`);
        expect(body).not.toContain(w2Name);
        expect(body).not.toContain("items");
        expect(body).not.toContain("total");
      }
    } finally {
      await cleanupApiRecords(w2Api, [w2Diagram.id], []);
      await m1Api.dispose();
      await w2Api.dispose();
    }
  });
});

// ── AC-10 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-10: forged identity fields never override the session identity", () => {
  test("create and update pin createdBy/workspaceId/id/type/comments from the server", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const victim = await seedWorkspace({ role: "admin" });
    const m1Api = await signedApi(playwright, m1);
    const forgedId = `forged-${randomUUID()}`;
    const forgedHeaders = {
      "x-user-id": victim.userId,
      "x-workspace-id": victim.workspaceId,
      "x-forwarded-user": victim.userId,
      "x-role": "admin",
    };
    const created = await m1Api.post("/api/diagrams", {
      headers: forgedHeaders,
      data: {
        id: forgedId,
        name: uniqueName("ac10-create"),
        type: "flowchart",
        code: "flowchart TD\n  A --> B",
        createdBy: victim.userId,
        workspaceId: victim.workspaceId,
        userId: victim.userId,
        role: "admin",
        deletedAt: null,
        comments: [{ id: "forged-comment", messages: [{ content: "forged" }] }],
        subPages: [{ id: "forged-subpage", name: "forged", code: "forged" }],
      },
    });
    const body = await expectStatus(created, 201, "M1: forged POST /api/diagrams");
    const doc = parseJson<Doc>(body);
    const id = String(doc.id);

    try {
      expect(id).not.toBe(forgedId);
      expect(readDiagramFixture(forgedId)).toBeNull();
      const stored = snapshot(id);
      expect(stored).toBeTruthy();
      expect(stored?.createdBy).toBe(m1.userId);
      expect(stored?.workspaceId).toBe(w1.workspaceId);
      expect(stored?.comments).toEqual([]);
      expect(stored?.subPages).toEqual([]);

      const updated = await m1Api.put(`/api/diagrams/${id}`, {
        headers: forgedHeaders,
        data: {
          id: forgedId,
          name: "renamed-by-owner",
          code: "flowchart TD\n  RENAMED --> B",
          createdBy: victim.userId,
          workspaceId: victim.workspaceId,
          userId: victim.userId,
          role: "admin",
          type: "sequence",
          deletedAt: "2020-01-01T00:00:00.000Z",
          createdAt: "2020-01-01T00:00:00.000Z",
          comments: [{ id: "forged-comment", messages: [{ content: "forged" }] }],
          subPages: [{ id: "forged-subpage", name: "forged", code: "forged" }],
        },
      });
      await expectStatus(updated, 200, "M1: forged PUT own diagram");

      const after = snapshot(id);
      const before = stored!;
      expect(after?.id).toBe(id);
      expect(after?.createdBy).toBe(m1.userId);
      expect(after?.workspaceId).toBe(w1.workspaceId);
      expect(after?.type).toBe(before.type);
      expect(after?.createdAt).toBe(before.createdAt);
      expect(after?.deletedAt).toBeNull();
      expect(after?.comments).toEqual([]);
      expect(after?.subPages).toEqual([]);
      expect(after?.name).toBe("renamed-by-owner");
      expect(readDiagramFixture(forgedId)).toBeNull();
    } finally {
      await cleanupApiRecords(m1Api, [id], []);
      await m1Api.dispose();
    }
  });
});

// ── AC-11 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-11: creator-less records are member-denied and workspace-scoped for admins", () => {
  test("member 404, same-workspace admin 200, different-workspace admin must also be denied", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const w1Admin = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const w1Member = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const w1AdminApi = await signedApi(playwright, w1Admin);
    const w1MemberApi = await signedApi(playwright, w1Member);
    const w2AdminApi = await signedApi(playwright, w2);
    const markerW1 = `SECRET-AC11-W1-${randomUUID()}`;
    const markerW2 = `SECRET-AC11-W2-${randomUUID()}`;
    const legacyW1 = seedCreatorlessDiagram({
      name: `${uniqueName("ac11-legacy-w1")}-${markerW1}`,
      code: `flowchart TD\n  ${markerW1} --> B`,
      workspaceId: w1.workspaceId,
    });
    const legacyW2 = seedCreatorlessDiagram({
      name: `${uniqueName("ac11-legacy-w2")}-${markerW2}`,
      code: `flowchart TD\n  ${markerW2} --> B`,
      workspaceId: w2.workspaceId,
    });

    try {
      // Member: no creator, not admin → denied.
      await expectStatus(
        await w1MemberApi.get(`/api/diagrams/${legacyW1.id}`),
        404,
        "W1 member: GET creator-less W1 diagram",
      );

      // Same-workspace admin: allowed under D1 (positive control).
      const allowed = await w1AdminApi.get(`/api/diagrams/${legacyW1.id}`);
      expect(await expectStatus(allowed, 200, "W1 admin: GET creator-less W1 diagram")).toContain(
        markerW1,
      );

      // Different-workspace admin must not reach it under D1.
      const crossRead = await w2AdminApi.get(`/api/diagrams/${legacyW2.id}`);
      expect(await expectStatus(crossRead, 200, "W2 admin: GET creator-less W2 diagram")).toContain(
        markerW2,
      );
      const crossReadW1 = await w2AdminApi.get(`/api/diagrams/${legacyW1.id}`);
      const crossReadBody = await crossReadW1.text();
      const crossList = await w2AdminApi.get("/api/diagrams");
      const listBody = await crossList.text();
      expect(
        {
          readStatus: crossReadW1.status(),
          readLeaks: crossReadBody.includes(markerW1),
          listStatus: crossList.status(),
          listLeaks: listBody.includes(markerW1),
        },
        `W2 admin reached creator-less W1 data (D1: workspace AND creator); read body=${crossReadBody.slice(0, 240)}`,
      ).toEqual({ readStatus: 404, readLeaks: false, listStatus: 200, listLeaks: false });

      // Reading never rewrites ownership.
      expect(snapshot(legacyW1.id)?.createdBy).toBeUndefined();
      expect(snapshot(legacyW1.id)?.workspaceId).toBe(w1.workspaceId);
    } finally {
      deleteDiagramFixture(legacyW1.id);
      deleteDiagramFixture(legacyW2.id);
      await w1AdminApi.dispose();
      await w1MemberApi.dispose();
      await w2AdminApi.dispose();
    }
  });
});

// ── AC-12 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-12: same creator across two workspaces (and records without workspaceId)", () => {
  test("a token scoped to W2 must not reach W1 or workspace-less records", async ({
    playwright,
  }) => {
    const user = await seedWorkspace({ role: "member" });
    const w2 = await addWorkspace(uniqueName("ac12-w2"), user.userId);
    await addMembership(user.userId, w2, "member");
    const w1Api = await signedApi(playwright, user);
    const w2Api = await signedApi(playwright, { ...user, workspaceId: w2, role: "member" });
    const markerW1 = `SECRET-AC12-W1-${randomUUID()}`;
    const markerW2 = `SECRET-AC12-W2-${randomUUID()}`;
    const markerNone = `SECRET-AC12-NONE-${randomUUID()}`;
    const w1Diagram = await createDiagram(w1Api, `${uniqueName("ac12-w1")}-${markerW1}`, {
      code: `flowchart TD\n  ${markerW1} --> B`,
    });
    const w2Diagram = await createDiagram(w2Api, `${uniqueName("ac12-w2")}-${markerW2}`, {
      code: `flowchart TD\n  ${markerW2} --> B`,
    });
    const noWorkspace = `legacy-${randomUUID()}`;
    writeDiagramFixture({
      id: noWorkspace,
      name: `${uniqueName("ac12-nows")}-${markerNone}`,
      code: `flowchart TD\n  ${markerNone} --> B`,
      type: "flowchart",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      folderId: null,
      createdBy: user.userId,
      starred: false,
      starredAt: null,
      subPages: [],
      comments: [],
      versionHistory: [],
    });

    try {
      const list = await w2Api.get("/api/diagrams");
      const listBody = await list.text();
      expect(listBody).toContain(markerW2);

      const crossW1 = await w2Api.get(`/api/diagrams/${w1Diagram.id}`);
      const crossW1Body = await crossW1.text();
      const crossNone = await w2Api.get(`/api/diagrams/${noWorkspace}`);
      const crossNoneBody = await crossNone.text();

      expect(
        {
          listStatus: list.status(),
          listLeaksW1: listBody.includes(markerW1),
          listLeaksWorkspaceLess: listBody.includes(markerNone),
          readW1Status: crossW1.status(),
          readW1Leaks: crossW1Body.includes(markerW1),
          readNoneStatus: crossNone.status(),
          readNoneLeaks: crossNoneBody.includes(markerNone),
        },
        `a W2-scoped session reached records from W1 / records with no workspaceId; W1 read body=${crossW1Body.slice(0, 200)}; workspace-less read body=${crossNoneBody.slice(0, 200)}`,
      ).toEqual({
        listStatus: 200,
        listLeaksW1: false,
        listLeaksWorkspaceLess: false,
        readW1Status: 404,
        readW1Leaks: false,
        readNoneStatus: 404,
        readNoneLeaks: false,
      });

      // Positive control: each workspace-scoped token reads its own record.
      await expectStatus(
        await w1Api.get(`/api/diagrams/${w1Diagram.id}`),
        200,
        "W1 session: GET W1",
      );
      await expectStatus(
        await w2Api.get(`/api/diagrams/${w2Diagram.id}`),
        200,
        "W2 session: GET W2",
      );
    } finally {
      await cleanupApiRecords(w1Api, [w1Diagram.id], []);
      await cleanupApiRecords(w2Api, [w2Diagram.id], []);
      deleteDiagramFixture(noWorkspace);
      await w1Api.dispose();
      await w2Api.dispose();
    }
  });
});

// ── AC-13 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-13: create/move/duplicate into a foreign folder is rejected before writing", () => {
  test("foreign folderId on create and update leaves no orphan record", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const m1Api = await signedApi(playwright, m1);
    const w2Api = await signedApi(playwright, w2);
    const foreignFolder = await createFolder(w2Api, uniqueName("ac13-foreign"));
    const ownFolder = await createFolder(m1Api, uniqueName("ac13-own"));
    const ownDiagram = await createDiagram(m1Api, uniqueName("ac13-source"));
    const before = snapshot(ownDiagram.id);
    const filesBefore = listDiagramFixtureIds().length;

    try {
      const createRes = await m1Api.post("/api/diagrams", {
        data: { name: uniqueName("ac13-copy"), folderId: foreignFolder.id },
      });
      await expectStatus(createRes, 404, "M1: POST diagram into foreign folder");
      expect(listDiagramFixtureIds().length).toBe(filesBefore);

      const moveRes = await m1Api.put(`/api/diagrams/${ownDiagram.id}`, {
        data: { folderId: foreignFolder.id },
      });
      await expectStatus(moveRes, 404, "M1: move diagram into foreign folder");
      expect(snapshot(ownDiagram.id)).toEqual(before);

      // Duplication is client-side (GET source then POST create); the GET is denied by AC-04 and
      // the POST is denied here. Positive control: create in an own folder succeeds.
      const positive = await m1Api.post("/api/diagrams", {
        data: { name: uniqueName("ac13-own-copy"), folderId: ownFolder.id },
      });
      const positiveBody = await expectStatus(positive, 201, "M1: POST diagram into own folder");
      const createdId = String(parseJson<Doc>(positiveBody).id);
      expect(snapshot(createdId)?.folderId).toBe(ownFolder.id);
      deleteDiagramFixture(createdId);
    } finally {
      await cleanupApiRecords(m1Api, [ownDiagram.id], [ownFolder.id]);
      await cleanupApiRecords(w2Api, [], [foreignFolder.id]);
      await m1Api.dispose();
      await w2Api.dispose();
    }
  });
});

// ── AC-14 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-14: create or reparent beneath a foreign folder is rejected, hierarchy intact", () => {
  test("foreign parentId is 404 and no folder is persisted", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const m1Api = await signedApi(playwright, m1);
    const w2Api = await signedApi(playwright, w2);
    const foreignParent = await createFolder(w2Api, uniqueName("ac14-foreign"));
    const ownFolder = await createFolder(m1Api, uniqueName("ac14-own"));
    const ownTarget = await createFolder(m1Api, uniqueName("ac14-own-target"));
    const before = folderSnapshot(ownFolder.id);
    const foldersBefore = readFolderIds().length;

    try {
      const createRes = await m1Api.post("/api/folders", {
        data: { name: uniqueName("ac14-child"), parentId: foreignParent.id },
      });
      await expectStatus(createRes, 404, "M1: POST folder under foreign parent");
      expect(readFolderIds().length).toBe(foldersBefore);

      const moveRes = await m1Api.put(`/api/folders/${ownFolder.id}`, {
        data: { parentId: foreignParent.id },
      });
      await expectStatus(moveRes, 404, "M1: reparent own folder under foreign parent");
      expect(folderSnapshot(ownFolder.id)).toEqual(before);

      // Positive control: reparenting under an own folder works.
      await expectStatus(
        await m1Api.put(`/api/folders/${ownFolder.id}`, { data: { parentId: ownTarget.id } }),
        200,
        "M1: reparent under own folder",
      );
      expect(folderSnapshot(ownFolder.id)?.parentId).toBe(ownTarget.id);
    } finally {
      await cleanupApiRecords(m1Api, [], [ownFolder.id, ownTarget.id]);
      await cleanupApiRecords(w2Api, [], [foreignParent.id]);
      await m1Api.dispose();
      await w2Api.dispose();
    }
  });
});

function readFolderIds(): string[] {
  try {
    return readdirSync(path.join(dataDir(), "folders"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length));
  } catch {
    return [];
  }
}

// ── AC-15 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-15: foreign and absent secondary references must be indistinguishable", () => {
  test("folderId probes expose no content and no existence difference", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const ownerApi = await signedApi(playwright, w1);
    const m1Api = await signedApi(playwright, m1);
    const w2Api = await signedApi(playwright, w2);
    const foreignFolder = await createFolder(
      w2Api,
      `${uniqueName("ac15-foreign")}-${randomUUID()}`,
    );
    const deletedFolder = await createFolder(w2Api, uniqueName("ac15-deleted"));
    const deleted = await w2Api.delete(`/api/folders/${deletedFolder.id}`);
    expect(deleted.status(), "AC-15 deleted-folder fixture").toBe(204);

    // Same creator, different workspace: workspace equality alone must deny it.
    const sameOwnerId = `legacy-folder-${randomUUID().slice(0, 8)}`;
    writeFolderFixture({
      id: sameOwnerId,
      name: `${uniqueName("ac15-same-owner")}-${randomUUID()}`,
      parentId: null,
      workspaceId: w2.workspaceId,
      createdBy: m1.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      starred: false,
      starredAt: null,
    });

    const diagram = await createDiagram(m1Api, uniqueName("ac15-own"));
    const child = await createFolder(m1Api, uniqueName("ac15-child"));
    const ownFolder = await createFolder(m1Api, uniqueName("ac15-own-folder"));
    const creatorlessId = `legacy-folder-${randomUUID().slice(0, 8)}`;
    writeFolderFixture({
      id: creatorlessId,
      name: uniqueName("ac15-creatorless"),
      parentId: null,
      workspaceId: w1.workspaceId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
      starred: false,
      starredAt: null,
    });

    const canary = String(folderSnapshot(foreignFolder.id)?.name);
    const absentId = `absent-${randomUUID()}`;
    const references = [
      { label: "absent", id: absentId },
      { label: "deleted", id: deletedFolder.id },
      { label: "foreign", id: foreignFolder.id },
      { label: "same-owner-other-workspace", id: sameOwnerId },
    ];

    try {
      const diagramBefore = rawDiagram(diagram.id);
      const childBefore = rawFolder(child.id);
      const expectedBody = JSON.stringify({ error: "Folder not found" });
      const responses: Array<{ label: string; status: number; body: string; type: string | null }> =
        [];

      for (const reference of references) {
        const probes = [
          {
            label: `POST diagram ${reference.label}`,
            res: await m1Api.post("/api/diagrams", {
              data: { name: uniqueName("ac15-denied"), folderId: reference.id },
            }),
          },
          {
            label: `PUT diagram ${reference.label}`,
            res: await m1Api.put(`/api/diagrams/${diagram.id}`, {
              data: { folderId: reference.id },
            }),
          },
          {
            label: `POST folder ${reference.label}`,
            res: await m1Api.post("/api/folders", {
              data: { name: uniqueName("ac15-denied-folder"), parentId: reference.id },
            }),
          },
          {
            label: `PUT folder ${reference.label}`,
            res: await m1Api.put(`/api/folders/${child.id}`, {
              data: { parentId: reference.id },
            }),
          },
        ];
        for (const probe of probes) {
          const status = probe.res.status();
          const body = await probe.res.text();
          expect(status, `${probe.label} -> ${status} ${body}`).toBe(404);
          expect(body, `${probe.label} leaked content or a different 404 body`).toBe(expectedBody);
          expect(
            probe.res.headers()["x-livemaid-workspace-denied"],
            `${probe.label} marked a concealed 404 as a workspace denial`,
          ).toBeUndefined();
          expect(body, `${probe.label} leaked the foreign folder name`).not.toContain(canary);
          responses.push({
            label: probe.label,
            status,
            body,
            type: probe.res.headers()["content-type"] ?? null,
          });
        }
      }
      // Every probe response is byte-identical, so the status cannot be used as an oracle.
      expect(new Set(responses.map((entry) => `${entry.status}\0${entry.body}`)).size).toBe(1);
      expect(new Set(responses.map((entry) => entry.type)).size).toBe(1);

      // No denied request mutated either target.
      expect(rawDiagram(diagram.id), "a denied diagram reference changed the diagram").toBe(
        diagramBefore,
      );
      expect(rawFolder(child.id), "a denied folder reference changed the folder").toBe(childBefore);

      // Positive controls: live, visible references remain usable on all four routes.
      const ownDiagram = await m1Api.post("/api/diagrams", {
        data: { name: uniqueName("ac15-own-move"), folderId: ownFolder.id },
      });
      expect(ownDiagram.status(), `own diagram POST -> ${await ownDiagram.text()}`).toBe(201);
      const ownDiagramBody = (await ownDiagram.json()) as { id: string; folderId: string };
      expect(ownDiagramBody.folderId).toBe(ownFolder.id);
      const ownMove = await m1Api.put(`/api/diagrams/${diagram.id}`, {
        data: { folderId: ownFolder.id },
      });
      expect(ownMove.status(), `own diagram PUT -> ${await ownMove.text()}`).toBe(200);
      expect(((await ownMove.json()) as { folderId: string }).folderId).toBe(ownFolder.id);

      const ownChild = await m1Api.post("/api/folders", {
        data: { name: uniqueName("ac15-own-child"), parentId: ownFolder.id },
      });
      expect(ownChild.status(), `own folder POST -> ${await ownChild.text()}`).toBe(201);
      const ownChildBody = (await ownChild.json()) as { id: string; parentId: string };
      expect(ownChildBody.parentId).toBe(ownFolder.id);
      const ownChildMove = await m1Api.put(`/api/folders/${child.id}`, {
        data: { parentId: ownFolder.id },
      });
      expect(ownChildMove.status(), `own folder PUT -> ${await ownChildMove.text()}`).toBe(200);
      expect(((await ownChildMove.json()) as { parentId: string }).parentId).toBe(ownFolder.id);

      // A scoped admin may target a genuinely creator-less folder in the same workspace.
      const legacyUse = await ownerApi.post("/api/diagrams", {
        data: { name: uniqueName("ac15-legacy-destination"), folderId: creatorlessId },
      });
      const legacyBody = await legacyUse.text();
      expect(legacyUse.status(), `creator-less admin control -> ${legacyBody}`).toBe(201);
      expect((JSON.parse(legacyBody) as { folderId: string }).folderId).toBe(creatorlessId);

      await cleanupApiRecords(
        m1Api,
        [diagram.id, ownDiagramBody.id],
        [child.id, ownFolder.id, ownChildBody.id],
      );
      await cleanupApiRecords(
        ownerApi,
        [String((JSON.parse(legacyBody) as { id: string }).id)],
        [],
      );
    } finally {
      await cleanupApiRecords(
        m1Api,
        [],
        [foreignFolder.id, deletedFolder.id, sameOwnerId, creatorlessId],
      );
      await m1Api.dispose();
      await ownerApi.dispose();
      await w2Api.dispose();
    }
  });
});

// ── AC-16 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-16: comments inherit diagram authorization before any nested disclosure", () => {
  test("GET/POST/PATCH on a foreign diagram are 404 and change nothing", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const ownerApi = await signedApi(playwright, w1);
    const secret = `SECRET-AC16-${randomUUID()}`;
    const diagram = await createDiagram(ownerApi, uniqueName("ac16-comments"), {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const commentRes = await ownerApi.post(`/api/diagrams/${diagram.id}/comments`, {
      data: { content: `${secret}-comment`, anchor: { type: "canvas", position: { x: 1, y: 1 } } },
    });
    const commentBody = await expectStatus(commentRes, 201, "owner: POST comment");
    const commentId = String(parseJson<Doc>(commentBody).id);
    const before = snapshot(diagram.id);

    try {
      const getBody = await expectStatus(
        await m1Api.get(`/api/diagrams/${diagram.id}/comments`),
        404,
        "M1: GET foreign comments",
      );
      expect(getBody).not.toContain(secret);
      expect(getBody).not.toContain(commentId);

      await expectStatus(
        await m1Api.post(`/api/diagrams/${diagram.id}/comments`, {
          data: { content: `${secret}-injected` },
        }),
        404,
        "M1: POST foreign comment",
      );
      const patchBody = await expectStatus(
        await m1Api.patch(`/api/diagrams/${diagram.id}/comments`, {
          data: { commentId, content: `${secret}-hijacked` },
        }),
        404,
        "M1: PATCH foreign comment",
      );
      expect(patchBody).not.toContain(secret);

      expect(snapshot(diagram.id)).toEqual(before);

      // Positive control: the owner sees the comment.
      const ownBody = await expectStatus(
        await ownerApi.get(`/api/diagrams/${diagram.id}/comments`),
        200,
        "owner: GET own comments",
      );
      expect(ownBody).toContain(commentId);
    } finally {
      await cleanupApiRecords(ownerApi, [diagram.id], []);
      await m1Api.dispose();
      await ownerApi.dispose();
    }
  });
});

// ── AC-17 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-17: nested IDs from another diagram cannot mutate the wrong document", () => {
  test("a comment id from diagram B does not change diagram A or B", async ({ playwright }) => {
    const m1 = await seedWorkspace({ role: "member" });
    const m1Api = await signedApi(playwright, m1);
    const diagramA = await createDiagram(m1Api, uniqueName("ac17-a"));
    const diagramB = await createDiagram(m1Api, uniqueName("ac17-b"));
    const commentRes = await m1Api.post(`/api/diagrams/${diagramB.id}/comments`, {
      data: { content: "comment-on-b", anchor: { type: "canvas", position: { x: 0, y: 0 } } },
    });
    const commentId = String(
      parseJson<Doc>(await expectStatus(commentRes, 201, "M1: comment on B")).id,
    );
    const beforeA = snapshot(diagramA.id);
    const beforeB = snapshot(diagramB.id);
    const bytesA = rawDiagram(diagramA.id);
    const bytesB = rawDiagram(diagramB.id);

    const auditsABefore = await auditRowsFor(diagramA.id);
    const auditsBBefore = await auditRowsFor(diagramB.id);

    try {
      const res = await m1Api.patch(`/api/diagrams/${diagramA.id}/comments`, {
        data: { commentId, content: "cross-document-write", resolved: true, starred: true },
      });
      const body = await expectStatus(res, 404, "M1: PATCH A with B's comment id");
      expect(parseJson<Doc>(body)).toEqual({ error: "Comment not found" });
      expect(body).not.toContain(commentId);
      expect(res.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

      // The nested id is inert: neither document changed (including timestamps) and no success
      // audit was written.
      expect(snapshot(diagramB.id)).toEqual(beforeB);
      expect(snapshot(diagramA.id)).toEqual(beforeA);
      expect(rawDiagram(diagramA.id)).toBe(bytesA);
      expect(rawDiagram(diagramB.id)).toBe(bytesB);
      expect(snapshot(diagramA.id)?.updatedAt).toBe(beforeA?.updatedAt);
      expect(snapshot(diagramB.id)?.updatedAt).toBe(beforeB?.updatedAt);
      expect(snapshot(diagramA.id)?.comments).toEqual([]);
      const beforeCommentB = (beforeB?.comments as Array<Record<string, unknown>>)[0];
      const commentOnB = (snapshot(diagramB.id)?.comments as Array<Record<string, unknown>>)[0];
      expect(commentOnB).toEqual(beforeCommentB);
      expect((commentOnB.messages as unknown[]).length).toBe(1);
      expect(
        [...(await auditRowsFor(diagramA.id)), ...(await auditRowsFor(diagramB.id))].filter(
          (row) => row.action === "comment.update",
        ),
        "a rejected cross-document PATCH wrote an update audit",
      ).toEqual([]);
      expect(await auditRowsFor(diagramA.id)).toEqual(auditsABefore);
      expect(await auditRowsFor(diagramB.id)).toEqual(auditsBBefore);

      // Positive control: the same comment id is actionable only on its own diagram.
      const ownPatch = await m1Api.patch(`/api/diagrams/${diagramB.id}/comments`, {
        data: { commentId, content: "own-document-reply" },
      });
      const ownBody = await expectStatus(ownPatch, 200, "M1: PATCH B with B's comment id");
      const updatedB = parseJson<Doc>(ownBody);
      expect(updatedB.id).toBe(commentId);
      expect((updatedB.messages as Array<Record<string, unknown>>).length).toBe(2);
      expect((updatedB.messages as Array<Record<string, unknown>>)[1].content).toBe(
        "own-document-reply",
      );
      expect(snapshot(diagramA.id)).toEqual(beforeA);
    } finally {
      await cleanupApiRecords(m1Api, [diagramA.id, diagramB.id], []);
      await m1Api.dispose();
    }
  });
});

// ── AC-18 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-18: stale expectedCode never discloses a foreign document", () => {
  test("own diagram gets 409 with own state; foreign gets 404 before any conflict", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const ownerApi = await signedApi(playwright, w1);
    const secret = `SECRET-AC18-${randomUUID()}`;
    const own = await createDiagram(m1Api, uniqueName("ac18-own"), {
      code: "flowchart TD\n  OWN --> B",
    });
    const foreign = await createDiagram(ownerApi, `${uniqueName("ac18-foreign")}-${secret}`, {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const beforeForeign = snapshot(foreign.id);

    try {
      const ownRes = await m1Api.put(`/api/diagrams/${own.id}`, {
        data: { code: "flowchart TD\n  NEW --> B", expectedCode: "stale" },
      });
      const ownBody = await expectStatus(ownRes, 409, "M1: stale expectedCode on own diagram");
      const ownState = parseJson<Doc>(ownBody);
      expect(ownState.id).toBe(own.id);
      expect(ownState.code).toBe("flowchart TD\n  OWN --> B");

      const foreignRes = await m1Api.put(`/api/diagrams/${foreign.id}`, {
        data: { code: "flowchart TD\n  HIJACK --> B", expectedCode: "stale" },
      });
      const foreignBody = await expectStatus(
        foreignRes,
        404,
        "M1: stale expectedCode on foreign diagram",
      );
      expect(foreignBody).not.toContain(secret);
      expect(snapshot(foreign.id)).toEqual(beforeForeign);
    } finally {
      await cleanupApiRecords(m1Api, [own.id], []);
      await cleanupApiRecords(ownerApi, [foreign.id], []);
      await m1Api.dispose();
      await ownerApi.dispose();
    }
  });
});

// ── AC-19 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-19: soft-deleted, absent and foreign records are 404 with no resurrection", () => {
  test("a deleted diagram stays deleted for read/update/comment/delete", async ({ playwright }) => {
    const m1 = await seedWorkspace({ role: "member" });
    const m1Api = await signedApi(playwright, m1);
    const secret = `SECRET-AC19-${randomUUID()}`;
    const diagram = await createDiagram(m1Api, `${uniqueName("ac19-del")}-${secret}`, {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const beforeDelete = snapshot(diagram.id);
    await expectStatus(
      await m1Api.delete(`/api/diagrams/${diagram.id}`),
      204,
      "M1: soft delete own diagram",
    );
    const afterDelete = snapshot(diagram.id);
    expect(afterDelete?.deletedAt).toBeTruthy();

    try {
      expect(
        await expectStatus(await m1Api.get(`/api/diagrams/${diagram.id}`), 404, "GET deleted"),
      ).not.toContain(secret);
      expect(
        await expectStatus(
          await m1Api.put(`/api/diagrams/${diagram.id}`, { data: { code: "resurrect" } }),
          404,
          "PUT deleted",
        ),
      ).not.toContain(secret);
      await expectStatus(await m1Api.delete(`/api/diagrams/${diagram.id}`), 404, "DELETE deleted");
      await expectStatus(
        await m1Api.get(`/api/diagrams/${diagram.id}/comments`),
        404,
        "GET comments deleted",
      );
      await expectStatus(
        await m1Api.post(`/api/diagrams/${diagram.id}/comments`, { data: { content: "x" } }),
        404,
        "POST comment deleted",
      );
      await expectStatus(
        await m1Api.get(`/api/diagrams/absent-${randomUUID()}`),
        404,
        "GET absent diagram",
      );

      expect(snapshot(diagram.id)).toEqual(afterDelete);
      expect(snapshot(diagram.id)?.code).toBe(beforeDelete?.code);
      expect(snapshot(diagram.id)?.deletedAt).toBeTruthy();
    } finally {
      cleanupApiRecords(m1Api, [diagram.id], []);
      await m1Api.dispose();
    }
  });
});

// ── AC-20 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-20: preferences are keyed by the session user, never by forged fields", () => {
  test("PATCH with another user's owner fields only writes the caller's document", async ({
    playwright,
  }) => {
    const m1 = await seedWorkspace({ role: "member" });
    const m2 = await seedWorkspace({ role: "member" });
    const m1Api = await signedApi(playwright, m1);
    const m2Api = await signedApi(playwright, m2);
    const collection = "userPreferences";

    try {
      const res = await m1Api.patch("/api/preferences", {
        // #243: the user-scoped owner precondition, valid for M1's session.
        headers: {
          "x-livemaid-owner": JSON.stringify([getDeploymentId(), m1.userId, null]),
        },
        data: {
          theme: "dark",
          viewMode: "list",
          _id: m2.userId,
          ownerId: m2.userId,
          userId: m2.userId,
          workspaceId: m2.workspaceId,
        },
      });
      const body = parseJson<{ preferences: Doc; stored: boolean }>(
        await expectStatus(res, 200, "M1: PATCH forged preferences"),
      );
      expect(body.preferences.theme).toBe("dark");
      expect(body.preferences.viewMode).toBe("list");
      expect(JSON.stringify(body)).not.toContain(m2.userId);

      const docs = (await withTestDb((db) =>
        db.collection(collection).find({}).toArray(),
      )) as unknown as Array<Record<string, unknown>>;
      const m1Doc = docs.find((doc) => doc._id === m1.userId);
      const m2Doc = docs.find((doc) => doc._id === m2.userId);
      expect(m1Doc?.theme).toBe("dark");
      expect(m1Doc?.workspaceId).toBeUndefined();
      expect(m2Doc).toBeUndefined();

      const m2Prefs = await getJson<{ preferences: Doc; stored: boolean }>(
        await m2Api.get("/api/preferences", {
          headers: { "x-livemaid-owner": JSON.stringify([getDeploymentId(), m2.userId, null]) },
        }),
        "M2: GET own preferences",
      );
      expect(m2Prefs.stored).toBe(false);
      expect(m2Prefs.preferences.theme).toBe("system");

      // Positive control: M1 reads back exactly its own values.
      const m1Prefs = await getJson<{ preferences: Doc }>(
        await m1Api.get("/api/preferences", {
          headers: { "x-livemaid-owner": JSON.stringify([getDeploymentId(), m1.userId, null]) },
        }),
        "M1: GET own preferences",
      );
      expect(m1Prefs.preferences.theme).toBe("dark");
    } finally {
      await withTestDb((db) =>
        db.collection(collection).deleteMany({ _id: { $in: [m1.userId, m2.userId] } } as never),
      );
      await m1Api.dispose();
      await m2Api.dispose();
    }
  });
});

// ── AC-21 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-21: editor/duplicate URLs and RSC payloads do not embed private data", () => {
  test("a same-workspace non-owner and a foreign-workspace caller get no diagram content", async ({
    page,
    playwright,
  }) => {
    test.setTimeout(180_000);
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const w2 = await seedWorkspace({ role: "admin" });
    const ownerApi = await signedApi(playwright, w1);
    const m1Api = await signedApi(playwright, m1);
    const w2Api = await signedApi(playwright, w2);
    const secret = `SECRET-AC21-${randomUUID()}`;
    const diagram = await createDiagram(ownerApi, `${uniqueName("ac21-private")}-${secret}`, {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const editorPath = `/workspace/${w1.workspaceId}/editor/${diagram.id}`;
    const duplicatePath = `${editorPath}/duplicate`;

    try {
      await signInAs(page, m1);
      const response = await page.goto(editorPath);
      expect(response?.status() ?? 0).toBeLessThan(400);
      await page.waitForTimeout(2000);
      const html = await page.content();
      expect(html, "editor HTML leaked the private diagram").not.toContain(secret);

      for (const path of [editorPath, duplicatePath]) {
        const rsc = await m1Api.get(path, { headers: { RSC: "1" } });
        const rscBody = await rsc.text();
        expect(rscBody, `RSC ${path} leaked the private diagram`).not.toContain(secret);
      }

      const flat = await m1Api.get(`/editor/${diagram.id}`);
      expect(await flat.text()).not.toContain(secret);

      // A caller with no membership in W1 is redirected away before the page renders.
      const foreign = await w2Api.get(editorPath);
      expect(foreign.url()).toContain("/restricted");
      expect(await foreign.text()).not.toContain(secret);
    } finally {
      await cleanupApiRecords(ownerApi, [diagram.id], []);
      await ownerApi.dispose();
      await m1Api.dispose();
      await w2Api.dispose();
    }
  });
});

function fixtureFolder(opts: {
  name: string;
  parentId: string | null;
  workspaceId?: string;
  createdBy?: unknown;
  deletedAt?: string | null;
}): string {
  const id = `ac22-folder-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  writeFolderFixture({
    id,
    name: opts.name,
    parentId: opts.parentId,
    workspaceId: opts.workspaceId,
    createdBy: opts.createdBy,
    createdAt: now,
    updatedAt: now,
    deletedAt: opts.deletedAt ?? null,
    starred: false,
    starredAt: null,
  });
  return id;
}

function fixtureDiagram(opts: {
  name: string;
  folderId: string;
  workspaceId?: string;
  createdBy?: unknown;
  deletedAt?: string | null;
}): string {
  const id = `ac22-diagram-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  writeDiagramFixture({
    id,
    name: opts.name,
    code: "flowchart TD\n  FIXTURE --> B",
    type: "flowchart",
    createdAt: now,
    updatedAt: now,
    deletedAt: opts.deletedAt ?? null,
    folderId: opts.folderId,
    workspaceId: opts.workspaceId,
    createdBy: opts.createdBy,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  });
  return id;
}

// ── AC-22 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-22: deleting a root folder must not mutate other owners' children", () => {
  test("mixed-owner children reject the whole delete with a generic 409 and byte-identical state", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const a = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const b = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const aApi = await signedApi(playwright, a);
    const rootFolder = await createFolder(aApi, uniqueName("ac22-root"));
    const ownChild = await createFolder(aApi, uniqueName("ac22-own-child"), rootFolder.id);
    const ownDiagram = await createDiagram(aApi, uniqueName("ac22-own-diagram"), {
      folderId: rootFolder.id,
    });
    const foreignDiagramId = fixtureDiagram({
      name: "b-diagram-in-a-folder",
      folderId: rootFolder.id,
      workspaceId: w1.workspaceId,
      createdBy: b.userId,
    });
    const foreignFolderId = fixtureFolder({
      name: "b-subfolder-in-a-folder",
      parentId: rootFolder.id,
      workspaceId: w1.workspaceId,
      createdBy: b.userId,
    });
    const before = [rootFolder.id, ownChild.id].map(rawFolder);
    const beforeDiagrams = [ownDiagram.id, foreignDiagramId].map(rawDiagram);
    const beforeForeignFolder = rawFolder(foreignFolderId);

    try {
      const res = await aApi.delete(`/api/folders/${rootFolder.id}`);
      const body = await expectStatus(res, 409, "A: delete mixed-owner root");
      expect(parseJson<Doc>(body), "generic conflict body").toEqual(DELETE_CONFLICT);
      expect(res.headers()).not.toHaveProperty("x-livemaid-workspace-denied");

      // The whole operation is rejected: root, own sibling and B's records stay byte-identical.
      expect([rootFolder.id, ownChild.id].map(rawFolder)).toEqual(before);
      expect([ownDiagram.id, foreignDiagramId].map(rawDiagram)).toEqual(beforeDiagrams);
      expect(rawFolder(foreignFolderId)).toBe(beforeForeignFolder);
      expect(folderSnapshot(rootFolder.id)?.deletedAt).toBeNull();
      expect(
        (await auditRowsFor(rootFolder.id)).filter((row) => row.action === "folder.delete"),
      ).toEqual([]);
    } finally {
      await cleanupApiRecords(aApi, [ownDiagram.id], [ownChild.id, rootFolder.id]);
      deleteDiagramFixture(foreignDiagramId);
      deleteFolderFixture(foreignFolderId);
      await aApi.dispose();
    }
  });

  test("own-only, empty and nested trees still delete, promoting direct children", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const a = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const aApi = await signedApi(playwright, a);
    const parent = await createFolder(aApi, uniqueName("ac22-parent"));
    const root = await createFolder(aApi, uniqueName("ac22-nested-root"), parent.id);
    const ownChild = await createFolder(aApi, uniqueName("ac22-nested-child"), root.id);
    const ownDiagram = await createDiagram(aApi, uniqueName("ac22-nested-diagram"), {
      folderId: root.id,
    });
    const grandchild = await createDiagram(aApi, uniqueName("ac22-grandchild"), {
      folderId: ownChild.id,
    });
    const grandchildBytes = rawDiagram(grandchild.id);

    try {
      await expectStatus(
        await aApi.delete(`/api/folders/${root.id}`),
        204,
        "A: delete own nested root",
      );
      expect(folderSnapshot(root.id)?.deletedAt).toBeTruthy();
      expect(folderSnapshot(ownChild.id)?.parentId).toBe(parent.id);
      expect(snapshot(ownDiagram.id)?.folderId).toBe(parent.id);
      // Deeper descendants are untouched: the cascade never recurses.
      expect(snapshot(grandchild.id)?.folderId).toBe(ownChild.id);
      expect(rawDiagram(grandchild.id)).toBe(grandchildBytes);

      const audits = (await auditRowsFor(root.id)).filter((row) => row.action === "folder.delete");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: a.userId,
        workspaceId: w1.workspaceId,
        targetId: root.id,
      });

      const empty = await createFolder(aApi, uniqueName("ac22-empty"));
      await expectStatus(await aApi.delete(`/api/folders/${empty.id}`), 204, "A: delete empty");
      expect(folderSnapshot(empty.id)?.deletedAt).toBeTruthy();
    } finally {
      await cleanupApiRecords(
        aApi,
        [ownDiagram.id, grandchild.id],
        [ownChild.id, root.id, parent.id],
      );
      await aApi.dispose();
    }
  });

  test("preflights every live direct child before changing root or authorized siblings", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const w2 = await seedWorkspace({ role: "admin" });
    const a = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const b = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const m = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const aApi = await signedApi(playwright, a);
    const mApi = await signedApi(playwright, m);
    const cleanupDiagrams: string[] = [];
    const cleanupFolders: string[] = [];

    const newRoot = async (): Promise<{ id: string; own: string }> => {
      const id = (await createFolder(aApi, uniqueName("ac22-preflight-root"))).id;
      const own = (await createDiagram(aApi, uniqueName("ac22-preflight-own"), { folderId: id }))
        .id;
      cleanupFolders.push(id);
      cleanupDiagrams.push(own);
      return { id, own };
    };

    const deny = async (
      api: APIRequestContext,
      rootId: string,
      files: Array<() => string>,
      label: string,
    ): Promise<void> => {
      const before = files.map((read) => read());
      const res = await api.delete(`/api/folders/${rootId}`);
      const body = await expectStatus(res, 409, label);
      expect(parseJson<Doc>(body), label).toEqual(DELETE_CONFLICT);
      expect(
        files.map((read) => read()),
        `${label}: state changed`,
      ).toEqual(before);
      expect(folderSnapshot(rootId)?.deletedAt, `${label}: root deleted`).toBeNull();
      expect(
        (await auditRowsFor(rootId)).filter((row) => row.action === "folder.delete"),
        `${label}: success audit`,
      ).toEqual([]);
    };

    try {
      // Diagram-only foreign creator (a plain member is never visible to an admin).
      let root = await newRoot();
      const foreignDiagram = fixtureDiagram({
        name: "foreign-diagram",
        folderId: root.id,
        workspaceId: w1.workspaceId,
        createdBy: b.userId,
      });
      cleanupDiagrams.push(foreignDiagram);
      await deny(
        aApi,
        root.id,
        [() => rawFolder(root.id), () => rawDiagram(root.own), () => rawDiagram(foreignDiagram)],
        "foreign diagram creator",
      );

      // Folder-only foreign creator.
      root = await newRoot();
      const foreignFolder = fixtureFolder({
        name: "foreign-folder",
        parentId: root.id,
        workspaceId: w1.workspaceId,
        createdBy: b.userId,
      });
      cleanupFolders.push(foreignFolder);
      await deny(
        aApi,
        root.id,
        [() => rawFolder(root.id), () => rawDiagram(root.own), () => rawFolder(foreignFolder)],
        "foreign folder creator",
      );

      // Own creator, foreign workspace.
      root = await newRoot();
      const foreignWorkspace = fixtureDiagram({
        name: "foreign-workspace",
        folderId: root.id,
        workspaceId: w2.workspaceId,
        createdBy: a.userId,
      });
      cleanupDiagrams.push(foreignWorkspace);
      await deny(
        aApi,
        root.id,
        [() => rawFolder(root.id), () => rawDiagram(foreignWorkspace)],
        "foreign workspace child",
      );

      // Workspace-less child.
      root = await newRoot();
      const workspaceLess = fixtureDiagram({
        name: "workspace-less",
        folderId: root.id,
        createdBy: a.userId,
      });
      cleanupDiagrams.push(workspaceLess);
      await deny(
        aApi,
        root.id,
        [() => rawFolder(root.id), () => rawDiagram(workspaceLess)],
        "workspace-less child",
      );

      // Invalid (non-string) creator is never the creator-less legacy shape, even for an admin.
      root = await newRoot();
      const invalidCreator = fixtureDiagram({
        name: "invalid-creator",
        folderId: root.id,
        workspaceId: w1.workspaceId,
        createdBy: 42,
      });
      cleanupDiagrams.push(invalidCreator);
      await deny(
        aApi,
        root.id,
        [() => rawFolder(root.id), () => rawDiagram(invalidCreator)],
        "invalid creator child",
      );

      // A member is denied a creator-less legacy child; the same child of an own admin root is
      // allowed by the admin legacy rule (control below).
      const memberRoot = (await createFolder(mApi, uniqueName("ac22-member-root"))).id;
      cleanupFolders.push(memberRoot);
      const legacyChild = fixtureFolder({
        name: "legacy-child",
        parentId: memberRoot,
        workspaceId: w1.workspaceId,
        createdBy: null,
      });
      cleanupFolders.push(legacyChild);
      await deny(
        mApi,
        memberRoot,
        [() => rawFolder(memberRoot), () => rawFolder(legacyChild)],
        "member legacy child",
      );

      // Authorized own-tree control for the admin legacy exception.
      const adminRoot = (await createFolder(aApi, uniqueName("ac22-admin-legacy-root"))).id;
      cleanupFolders.push(adminRoot);
      const adminLegacy = fixtureFolder({
        name: "admin-legacy-child",
        parentId: adminRoot,
        workspaceId: w1.workspaceId,
        createdBy: null,
      });
      cleanupFolders.push(adminLegacy);
      await expectStatus(
        await aApi.delete(`/api/folders/${adminRoot}`),
        204,
        "admin: creator-less legacy child control",
      );
      expect(folderSnapshot(adminLegacy)?.parentId).toBeNull();

      // Plain own-tree control.
      const control = (await createFolder(aApi, uniqueName("ac22-control"))).id;
      const controlChild = (await createFolder(aApi, uniqueName("ac22-control-child"), control)).id;
      cleanupFolders.push(control, controlChild);
      await expectStatus(await aApi.delete(`/api/folders/${control}`), 204, "A: own-tree control");
      expect(folderSnapshot(control)?.deletedAt).toBeTruthy();
      expect(folderSnapshot(controlChild)?.parentId).toBeNull();
    } finally {
      for (const id of cleanupDiagrams) deleteDiagramFixture(id);
      for (const id of cleanupFolders) deleteFolderFixture(id);
      await cleanupApiRecords(aApi, [], []);
      await aApi.dispose();
      await mApi.dispose();
    }
  });

  test("preflights the destination and conceals an absent, deleted or foreign root", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const w2 = await seedWorkspace({ role: "admin" });
    const a = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const b = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const aApi = await signedApi(playwright, a);
    const bApi = await signedApi(playwright, b);
    const cleanupFolders: string[] = [];

    const denyDestination = async (rootId: string, label: string): Promise<void> => {
      const before = rawFolder(rootId);
      const res = await aApi.delete(`/api/folders/${rootId}`);
      expect(parseJson<Doc>(await expectStatus(res, 409, label)), label).toEqual(DELETE_CONFLICT);
      expect(rawFolder(rootId), `${label}: root changed`).toBe(before);
      expect(
        (await auditRowsFor(rootId)).filter((row) => row.action === "folder.delete"),
        `${label}: success audit`,
      ).toEqual([]);
    };

    try {
      const foreignDestination = fixtureFolder({
        name: "foreign-destination",
        parentId: null,
        workspaceId: w2.workspaceId,
        createdBy: w2.userId,
      });
      cleanupFolders.push(foreignDestination);
      const foreignRoot = fixtureFolder({
        name: "root-with-foreign-destination",
        parentId: foreignDestination,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
      });
      cleanupFolders.push(foreignRoot);
      await denyDestination(foreignRoot, "foreign destination");

      const missingRoot = fixtureFolder({
        name: "root-with-missing-destination",
        parentId: `ac22-missing-${randomUUID().slice(0, 8)}`,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
      });
      cleanupFolders.push(missingRoot);
      await denyDestination(missingRoot, "missing destination");

      const deletedDestination = fixtureFolder({
        name: "deleted-destination",
        parentId: null,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
        deletedAt: new Date().toISOString(),
      });
      cleanupFolders.push(deletedDestination);
      const deletedDestinationRoot = fixtureFolder({
        name: "root-with-deleted-destination",
        parentId: deletedDestination,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
      });
      cleanupFolders.push(deletedDestinationRoot);
      await denyDestination(deletedDestinationRoot, "deleted destination");

      // Root concealment: absent, deleted and foreign are the identical 404.
      const absent = await aApi.delete(`/api/folders/ac22-absent-${randomUUID().slice(0, 8)}`);
      expect(parseJson<Doc>(await expectStatus(absent, 404, "absent root"))).toEqual(
        DELETE_NOT_FOUND,
      );

      const deletedRoot = await createFolder(aApi, uniqueName("ac22-deleted-root"));
      cleanupFolders.push(deletedRoot.id);
      await expectStatus(
        await aApi.delete(`/api/folders/${deletedRoot.id}`),
        204,
        "A: delete root",
      );
      const again = await aApi.delete(`/api/folders/${deletedRoot.id}`);
      expect(parseJson<Doc>(await expectStatus(again, 404, "deleted root"))).toEqual(
        DELETE_NOT_FOUND,
      );

      const foreignRootFolder = await createFolder(bApi, uniqueName("ac22-foreign-root"));
      cleanupFolders.push(foreignRootFolder.id);
      const foreignDelete = await aApi.delete(`/api/folders/${foreignRootFolder.id}`);
      expect(parseJson<Doc>(await expectStatus(foreignDelete, 404, "foreign root"))).toEqual(
        DELETE_NOT_FOUND,
      );

      // Null-destination own tree still succeeds.
      const control = await createFolder(aApi, uniqueName("ac22-dest-control"));
      cleanupFolders.push(control.id);
      await expectStatus(await aApi.delete(`/api/folders/${control.id}`), 204, "A: null dest");
    } finally {
      for (const id of cleanupFolders) deleteFolderFixture(id);
      await cleanupApiRecords(aApi, [], []);
      await cleanupApiRecords(bApi, [], []);
      await aApi.dispose();
      await bApi.dispose();
    }
  });

  test("preserves authorized hierarchy, one timestamp and audit for >100 children", async ({
    playwright,
  }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const a = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const b = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const aApi = await signedApi(playwright, a);
    const parent = await createFolder(aApi, uniqueName("ac22-bulk-parent"));
    const root = await createFolder(aApi, uniqueName("ac22-bulk-root"), parent.id);
    const children = Array.from({ length: 101 }, (_, index) =>
      fixtureDiagram({
        name: `bulk-child-${index}`,
        folderId: root.id,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
      }),
    );
    const nestedFolder = (await createFolder(aApi, uniqueName("ac22-bulk-nested"), root.id)).id;
    const nestedDiagram = await createDiagram(aApi, uniqueName("ac22-bulk-deep"), {
      folderId: nestedFolder,
    });
    const nestedBytes = rawDiagram(nestedDiagram.id);

    const deniedRoot = await createFolder(aApi, uniqueName("ac22-bulk-denied"), parent.id);
    const deniedChildren = Array.from({ length: 100 }, (_, index) =>
      fixtureDiagram({
        name: `denied-child-${index}`,
        folderId: deniedRoot.id,
        workspaceId: w1.workspaceId,
        createdBy: a.userId,
      }),
    );
    const forbiddenLast = fixtureDiagram({
      name: "denied-foreign-last",
      folderId: deniedRoot.id,
      workspaceId: w1.workspaceId,
      createdBy: b.userId,
    });
    const deniedRootBytes = rawFolder(deniedRoot.id);
    const deniedLastOwnBytes = rawDiagram(deniedChildren[deniedChildren.length - 1]);

    try {
      await expectStatus(await aApi.delete(`/api/folders/${root.id}`), 204, "A: bulk root");

      const promoted = children.map((id) => snapshot(id));
      expect(promoted.every((child) => child?.folderId === parent.id)).toBe(true);
      const timestamps = new Set(promoted.map((child) => child?.updatedAt));
      expect(timestamps.size).toBe(1);
      expect([...timestamps][0]).toBe(folderSnapshot(root.id)?.updatedAt);
      expect(snapshot(nestedDiagram.id)?.folderId).toBe(nestedFolder);
      expect(rawDiagram(nestedDiagram.id)).toBe(nestedBytes);
      expect(folderSnapshot(nestedFolder)?.parentId).toBe(parent.id);

      const audits = (await auditRowsFor(root.id)).filter((row) => row.action === "folder.delete");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: a.userId,
        workspaceId: w1.workspaceId,
        targetId: root.id,
      });

      // A forbidden last child still rejects the whole >100-child tree with no changes.
      const denied = await aApi.delete(`/api/folders/${deniedRoot.id}`);
      expect(parseJson<Doc>(await expectStatus(denied, 409, "bulk forbidden last"))).toEqual(
        DELETE_CONFLICT,
      );
      expect(rawFolder(deniedRoot.id)).toBe(deniedRootBytes);
      expect(rawDiagram(deniedChildren[99])).toBe(deniedLastOwnBytes);
      expect(folderSnapshot(deniedRoot.id)?.deletedAt).toBeNull();
      expect(snapshot(forbiddenLast)?.folderId).toBe(deniedRoot.id);
      expect(
        (await auditRowsFor(deniedRoot.id)).filter((row) => row.action === "folder.delete"),
      ).toEqual([]);
    } finally {
      for (const id of [...children, ...deniedChildren, forbiddenLast, nestedDiagram.id]) {
        deleteDiagramFixture(id);
      }
      for (const id of [root.id, deniedRoot.id, nestedFolder, parent.id]) deleteFolderFixture(id);
      await cleanupApiRecords(aApi, [], []);
      await aApi.dispose();
    }
  });
});

// ── AC-23 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-23: verbs, HEAD/OPTIONS and method overrides grant nothing extra", () => {
  test("no alternate method mutates or discloses a foreign diagram", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const m1Api = await signedApi(playwright, m1);
    const ownerApi = await signedApi(playwright, w1);
    const secret = `SECRET-AC23-${randomUUID()}`;
    const own = await createDiagram(m1Api, uniqueName("ac23-own"));
    const foreign = await createDiagram(ownerApi, uniqueName("ac23-foreign"), {
      code: `flowchart TD\n  ${secret} --> B`,
    });
    const beforeForeign = snapshot(foreign.id);

    try {
      // Unsupported verb on a supported route.
      const patch = await m1Api.fetch(`/api/diagrams/${own.id}`, {
        method: "PATCH",
        data: { name: "via-patch" },
      });
      expect([404, 405]).toContain(patch.status());
      expect(snapshot(own.id)?.name).not.toBe("via-patch");

      // HEAD exposes headers only and no private payload.
      const headForeign = await m1Api.fetch(`/api/diagrams/${foreign.id}`, { method: "HEAD" });
      expect(headForeign.status()).toBe(404);
      expect(await headForeign.text()).toBe("");
      const headOwn = await m1Api.fetch(`/api/diagrams/${own.id}`, { method: "HEAD" });
      expect(headOwn.status()).toBe(200);
      expect(await headOwn.text()).toBe("");
      expect(JSON.stringify(headOwn.headers())).not.toContain(secret);

      // OPTIONS advertises methods and leaks no data.
      const options = await m1Api.fetch(`/api/diagrams/${foreign.id}`, { method: "OPTIONS" });
      expect([200, 204, 405]).toContain(options.status());
      expect(await options.text()).not.toContain(secret);

      // Method-override headers/query do not turn GET into DELETE.
      const overrideGet = await m1Api.fetch(`/api/diagrams/${foreign.id}`, {
        method: "GET",
        headers: { "X-HTTP-Method-Override": "DELETE" },
      });
      expect([200, 404]).toContain(overrideGet.status());
      expect(await overrideGet.text()).not.toContain(secret);
      const queryOverride = await m1Api.fetch(`/api/diagrams/${foreign.id}?_method=DELETE`, {
        method: "GET",
      });
      expect([200, 404]).toContain(queryOverride.status());
      await m1Api.fetch(`/api/diagrams/${foreign.id}?_method=DELETE`, { method: "POST" });
      expect(snapshot(foreign.id)).toEqual(beforeForeign);

      // Old/singular aliases are not routes at all.
      const alias = await m1Api.get(`/api/diagram/${foreign.id}`);
      expect(alias.status()).toBe(404);
      expect(await alias.text()).not.toContain(secret);
    } finally {
      await cleanupApiRecords(m1Api, [own.id], []);
      await cleanupApiRecords(ownerApi, [foreign.id], []);
      await m1Api.dispose();
      await ownerApi.dispose();
    }
  });
});

// ── AC-24 ────────────────────────────────────────────────────────────────────────────────────
test.describe("AC-24: stale tokens cannot keep demoted or removed authority", () => {
  test("a demoted admin's old token is denied the next admin mutation", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const a2 = await seedWorkspace({ role: "admin", workspaceId: w1.workspaceId });
    const a1Api = await signedApi(playwright, w1);
    const staleApi = await signedApi(playwright, a2); // JWT still says role=admin
    const a2Membership = await membershipId(a2.userId, w1.workspaceId);

    try {
      // Positive control: before demotion the stale token can invite.
      await expectStatus(
        await staleApi.post(`/api/workspace/${w1.workspaceId}/members`, {
          data: { email: `ac24-before-${randomUUID()}@example.test`, role: "member" },
        }),
        201,
        "A2: invite before demotion",
      );

      await expectStatus(
        await a1Api.patch(`/api/workspace/${w1.workspaceId}/members/${a2Membership}`, {
          data: { role: "member" },
        }),
        204,
        "A1: demote A2 in DB",
      );

      // Stale JWT says admin; the route must read the DB role.
      await expectStatus(
        await staleApi.post(`/api/workspace/${w1.workspaceId}/members`, {
          data: { email: `ac24-after-${randomUUID()}@example.test`, role: "admin" },
        }),
        403,
        "A2: invite after demotion with stale token",
      );
      await expectStatus(
        await staleApi.patch(`/api/workspace/${w1.workspaceId}/members/${a2Membership}`, {
          data: { role: "admin" },
        }),
        403,
        "A2: self-promote after demotion",
      );
    } finally {
      await a1Api.dispose();
      await staleApi.dispose();
    }
  });

  test("a removed member's old token is rejected on the next request", async ({ playwright }) => {
    const w1 = await seedWorkspace({ role: "admin" });
    const m1 = await seedWorkspace({ role: "member", workspaceId: w1.workspaceId });
    const adminApi = await signedApi(playwright, w1);
    const staleApi = await signedApi(playwright, m1);
    const membership = await membershipId(m1.userId, w1.workspaceId);
    const filesBefore = listDiagramFixtureIds().length;

    try {
      await expectStatus(await staleApi.get("/api/diagrams"), 200, "M1: list before removal");

      await expectStatus(
        await adminApi.delete(`/api/workspace/${w1.workspaceId}/members/${membership}`),
        204,
        "admin: remove M1",
      );

      await expectStatus(
        await staleApi.get("/api/diagrams"),
        401,
        "M1: list after removal with stale token",
      );
      await expectStatus(
        await staleApi.post("/api/diagrams", { data: { name: uniqueName("ac24-write") } }),
        401,
        "M1: create after removal with stale token",
      );
      expect(listDiagramFixtureIds().length).toBe(filesBefore);
      // The removed user's session cannot be rehabilitated by reusing the cookie twice.
      await expectStatus(await staleApi.get("/api/folders"), 401, "M1: folders after removal");
    } finally {
      await adminApi.dispose();
      await staleApi.dispose();
    }
  });
});

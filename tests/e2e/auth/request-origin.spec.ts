// #242 — every custom mutation must carry the exact canonical BASE_URL Origin before any
// body parsing, authorization side effect, lock, business write or success audit.
//
// Real auth server + real disposable Mongo (`*_e2e_auth`) + real filesystem data root.
// APIRequestContext does not synthesize an Origin, so the raw contexts below stay origin-free
// unless a case explicitly supplies one; `signedApi` carries the legitimate Origin.
import { test, expect, type APIRequestContext } from "@playwright/test";
import { ObjectId } from "mongodb";
import {
  anonymousApi,
  apiWithCookies,
  auditRowsFor,
  authBaseUrl,
  countAuditRows,
  createDiagram,
  createFolder,
  findMembership,
  listDiagramFixtureIds,
  readDiagramFixture,
  readFolderFixture,
  SESSION_COOKIE,
  seedWorkspace,
  signSessionToken,
  signedApi,
  uniqueName,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { clientOwnerFor, ownerHeader, workspaceOwnerHeader } from "../../setup/owner-request";

type Playwright = typeof import("playwright-core");

const W = { denied: "x-livemaid-workspace-denied" };

function appOrigin(): string {
  return new URL(authBaseUrl()).origin;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

async function rawSession(playwright: Playwright, seeded: SeededWorkspace) {
  return apiWithCookies(
    playwright,
    [{ name: SESSION_COOKIE, value: await signSessionToken(seeded) }],
    workspaceOwnerHeader(seeded.userId, seeded.workspaceId, getDeploymentId(authBaseUrl())),
  );
}

async function send(
  api: APIRequestContext,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<import("@playwright/test").APIResponse> {
  return api.fetch(path, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    data: options.body === undefined ? undefined : jsonBody(options.body),
  });
}

async function prefsDoc(userId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("userPreferences").findOne({ _id: userId } as never)) as Record<
        string,
        unknown
      > | null,
  );
}

async function membershipRows(workspaceId: string): Promise<unknown[]> {
  return withTestDb((db) =>
    db
      .collection("memberships")
      .find({ workspaceId: new ObjectId(workspaceId) })
      .sort({ _id: 1 })
      .toArray(),
  );
}

interface Fixtures {
  admin: SeededWorkspace;
  member: SeededWorkspace;
  removable: SeededWorkspace;
  diagramId: string;
  trashId: string;
  folderId: string;
  folderTrashId: string;
  commentId: string;
  memberMembershipId: string;
  removableMembershipId: string;
}

async function seedFixtures(api: APIRequestContext, admin: SeededWorkspace): Promise<Fixtures> {
  const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
  const removable = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });

  const diagram = await createDiagram(api, uniqueName("origin-victim"));
  const trash = await createDiagram(api, uniqueName("origin-trash"));
  const folder = await createFolder(api, uniqueName("origin-folder"));
  const folderTrash = await createFolder(api, uniqueName("origin-folder-trash"));

  const commentRes = await api.post(`/api/diagrams/${diagram.id}/comments`, {
    data: { content: "origin fixture comment" },
  });
  expect(commentRes.status(), await commentRes.text()).toBe(201);
  const comment = (await commentRes.json()) as { id: string };

  const memberMembership = await findMembership(member.userId, admin.workspaceId);
  const removableMembership = await findMembership(removable.userId, admin.workspaceId);
  expect(memberMembership?._id).toBeTruthy();
  expect(removableMembership?._id).toBeTruthy();

  return {
    admin,
    member,
    removable,
    diagramId: diagram.id,
    trashId: trash.id,
    folderId: folder.id,
    folderTrashId: folderTrash.id,
    commentId: comment.id,
    memberMembershipId: String(memberMembership!._id),
    removableMembershipId: String(removableMembership!._id),
  };
}

interface MutationCase {
  label: string;
  method: string;
  path: (f: Fixtures) => string;
  body?: (f: Fixtures) => unknown;
}

const MUTATIONS: MutationCase[] = [
  {
    label: "POST /api/diagrams",
    method: "POST",
    path: () => "/api/diagrams",
    body: () => ({ name: uniqueName("origin-csrf"), type: "flowchart" }),
  },
  {
    label: "PUT /api/diagrams/:id",
    method: "PUT",
    path: (f) => `/api/diagrams/${f.diagramId}`,
    body: () => ({ name: "origin-csrf-renamed" }),
  },
  {
    label: "DELETE /api/diagrams/:id",
    method: "DELETE",
    path: (f) => `/api/diagrams/${f.trashId}`,
  },
  {
    label: "POST /api/diagrams/:id/comments",
    method: "POST",
    path: (f) => `/api/diagrams/${f.diagramId}/comments`,
    body: () => ({ content: "origin-csrf-comment" }),
  },
  {
    label: "PATCH /api/diagrams/:id/comments",
    method: "PATCH",
    path: (f) => `/api/diagrams/${f.diagramId}/comments`,
    body: (f) => ({ commentId: f.commentId, content: "origin-csrf-edited" }),
  },
  {
    label: "POST /api/folders",
    method: "POST",
    path: () => "/api/folders",
    body: () => ({ name: uniqueName("origin-csrf-folder") }),
  },
  {
    label: "PUT /api/folders/:id",
    method: "PUT",
    path: (f) => `/api/folders/${f.folderId}`,
    body: () => ({ name: "origin-csrf-folder-renamed" }),
  },
  {
    label: "DELETE /api/folders/:id",
    method: "DELETE",
    path: (f) => `/api/folders/${f.folderTrashId}`,
  },
  {
    label: "PATCH /api/preferences",
    method: "PATCH",
    path: () => "/api/preferences",
    body: () => ({ theme: "dark", usageAnalytics: true }),
  },
  {
    label: "POST /api/workspace/:id/members",
    method: "POST",
    path: (f) => `/api/workspace/${f.admin.workspaceId}/members`,
    body: () => ({ email: `origin-csrf-${Date.now()}@example.test`, role: "admin" }),
  },
  {
    label: "PATCH /api/workspace/:id/members/:memberId",
    method: "PATCH",
    path: (f) => `/api/workspace/${f.admin.workspaceId}/members/${f.memberMembershipId}`,
    body: () => ({ role: "admin" }),
  },
  {
    label: "DELETE /api/workspace/:id/members/:memberId",
    method: "DELETE",
    path: (f) => `/api/workspace/${f.admin.workspaceId}/members/${f.removableMembershipId}`,
  },
  {
    label: "POST /api/diagrams/:id/duplicate",
    method: "POST",
    path: (f) => `/api/diagrams/${f.diagramId}/duplicate`,
    body: () => ({}),
  },
];

function originVariants(): Array<[string, string | null]> {
  const app = new URL(appOrigin());
  const wrongPort = new URL(app);
  wrongPort.port = String(Number(app.port || (app.protocol === "https:" ? 443 : 80)) + 1);
  const sibling = new URL(app);
  sibling.hostname = app.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1";
  return [
    ["missing", null],
    ["null", "null"],
    ["foreign", "https://evil.example"],
    ["wrong-port", wrongPort.origin],
    ["wrong-scheme", `${app.protocol === "https:" ? "http" : "https"}://${app.host}`],
    ["sibling", sibling.origin],
    ["trailing-slash", `${app.origin}/`],
    ["path", `${app.origin}/livemaid`],
    ["list", `${app.origin}, https://evil.example`],
  ];
}

async function durableSnapshot(f: Fixtures): Promise<string> {
  return JSON.stringify({
    fileIds: listDiagramFixtureIds().sort(),
    diagrams: [f.diagramId, f.trashId].map((id) => readDiagramFixture(id)),
    folders: [f.folderId, f.folderTrashId].map((id) => readFolderFixture(id)),
    prefs: await prefsDoc(f.admin.userId),
    memberships: await membershipRows(f.admin.workspaceId),
    audits: await countAuditRows(),
  });
}

test.describe("custom mutations require canonical Origin before effects", () => {
  test("a denial class leaves every target, collateral record and audit untouched", async ({
    playwright,
  }) => {
    test.setTimeout(240_000);
    const admin = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, admin);
    try {
      const fixtures = await seedFixtures(api, admin);
      const before = await durableSnapshot(fixtures);
      const raw = await rawSession(playwright, fixtures.admin);
      try {
        for (const [label, origin] of originVariants()) {
          for (const mutation of MUTATIONS) {
            const headers: Record<string, string> = {};
            if (origin !== null) headers.origin = origin;
            if (label === "missing" && mutation.label.includes("PATCH /api/preferences")) {
              headers["sec-fetch-site"] = "same-origin";
            }
            const res = await send(raw, mutation.method, mutation.path(fixtures), {
              headers,
              body: mutation.body?.(fixtures),
            });
            const body = await res.text();
            expect(
              res.status(),
              `${label} ${mutation.label} must be denied: ${res.status()} ${body}`,
            ).toBe(403);
            expect(res.headers()[W.denied], `${label} ${mutation.label}`).toBeUndefined();
            expect(JSON.parse(body)).toEqual({ error: "Untrusted mutation origin" });
          }
        }
      } finally {
        await raw.dispose();
      }
      expect(
        await durableSnapshot(fixtures),
        "a denied mutation changed durable state or audit",
      ).toBe(before);
    } finally {
      await api.dispose();
    }
  });

  test("a valid canonical Origin reaches every mutation with durable effect and truthful audit", async ({
    playwright,
  }) => {
    test.setTimeout(240_000);
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const removable = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const api = await signedApi(playwright, admin);
    try {
      // create
      const created = await createDiagram(api, uniqueName("origin-positive"));
      expect(readDiagramFixture(created.id)).toBeTruthy();
      expect((await auditRowsFor(created.id))[0]?.action).toBe("diagram.create");

      // update
      const renamed = uniqueName("origin-positive-renamed");
      const update = await api.put(`/api/diagrams/${created.id}`, { data: { name: renamed } });
      expect(update.status(), await update.text()).toBe(200);
      expect(readDiagramFixture<{ name: string }>(created.id)?.name).toBe(renamed);
      expect((await auditRowsFor(created.id))[0]?.action).toBe("diagram.update");

      // comment create + edit
      const comment = await api.post(`/api/diagrams/${created.id}/comments`, {
        data: { content: "origin positive comment" },
      });
      expect(comment.status(), await comment.text()).toBe(201);
      const commentId = ((await comment.json()) as { id: string }).id;
      const edit = await api.patch(`/api/diagrams/${created.id}/comments`, {
        data: { commentId, content: "origin positive edited" },
      });
      expect(edit.status(), await edit.text()).toBe(200);
      expect((await auditRowsFor(commentId))[0]?.action).toBe("comment.update");

      // duplicate
      const duplicate = await api.post(`/api/diagrams/${created.id}/duplicate`, { data: {} });
      expect(duplicate.status(), await duplicate.text()).toBe(201);
      const copy = (await duplicate.json()) as { id: string };
      expect(readDiagramFixture(copy.id)).toBeTruthy();
      expect((await auditRowsFor(copy.id))[0]?.action).toBe("diagram.create");

      // folder create/update/delete
      const folder = await createFolder(api, uniqueName("origin-positive-folder"));
      expect(readFolderFixture(folder.id)).toBeTruthy();
      const folderRename = await api.put(`/api/folders/${folder.id}`, {
        data: { name: uniqueName("origin-positive-folder-renamed") },
      });
      expect(folderRename.status(), await folderRename.text()).toBe(200);
      const folderDelete = await createFolder(api, uniqueName("origin-positive-folder-del"));
      const folderDeleteRes = await api.delete(`/api/folders/${folderDelete.id}`);
      expect(folderDeleteRes.status(), await folderDeleteRes.text()).toBe(204);
      expect(
        readFolderFixture<{ deletedAt: string | null }>(folderDelete.id)?.deletedAt,
        "folder delete must persist a soft-delete marker",
      ).toBeTruthy();

      // preferences: the real provider sends the user projection (no workspace), which is the
      // route's equality precondition — the generic workspace owner would be a 409 owner_changed.
      const prefs = await api.patch("/api/preferences", {
        headers: ownerHeader(
          clientOwnerFor({
            userId: admin.userId,
            workspaceId: null,
            deploymentId: getDeploymentId(authBaseUrl()),
          }),
        ),
        data: { theme: "dark" },
      });
      expect(prefs.status(), await prefs.text()).toBe(200);
      expect((await prefsDoc(admin.userId))?.theme).toBe("dark");

      // invite / role change / removal
      const invite = await api.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: `origin-positive-${Date.now()}@example.test`, role: "member" },
      });
      expect(invite.status(), await invite.text()).toBe(201);
      const invited = (await invite.json()) as { _id: string };
      expect((await auditRowsFor(invited._id))[0]?.action).toBe("membership.invite");

      const memberMembership = await findMembership(member.userId, admin.workspaceId);
      const roleChange = await api.patch(
        `/api/workspace/${admin.workspaceId}/members/${String(memberMembership!._id)}`,
        { data: { role: "admin" } },
      );
      expect(roleChange.status(), await roleChange.text()).toBe(204);
      expect((await findMembership(member.userId, admin.workspaceId))?.role).toBe("admin");

      const removableMembership = await findMembership(removable.userId, admin.workspaceId);
      const remove = await api.delete(
        `/api/workspace/${admin.workspaceId}/members/${String(removableMembership!._id)}`,
      );
      expect(remove.status(), await remove.text()).toBe(204);
      expect(await findMembership(removable.userId, admin.workspaceId)).toBeNull();

      // delete diagram last
      const del = await api.delete(`/api/diagrams/${created.id}`);
      expect(del.status(), await del.text()).toBe(204);
      expect(
        readDiagramFixture<{ deletedAt: string | null }>(created.id)?.deletedAt,
        "delete must persist a soft-delete marker",
      ).toBeTruthy();
      expect((await auditRowsFor(created.id))[0]?.action).toBe("diagram.delete");
    } finally {
      await api.dispose();
    }
  });

  test("header/status matrix: canonical origin plus absent-or-same-origin metadata, before media checks", async ({
    playwright,
  }) => {
    test.setTimeout(180_000);
    const admin = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, admin);
    const raw = await rawSession(playwright, admin);
    try {
      const app = appOrigin();
      const target = await createDiagram(api, uniqueName("origin-matrix"));

      const denied: Array<[string, Record<string, string>]> = [
        ["missing JSON", { "content-type": "application/json" }],
        ["missing text/plain", { "content-type": "text/plain" }],
        ["null text/plain", { origin: "null", "content-type": "text/plain" }],
        ["foreign JSON", { origin: "https://evil.example", "content-type": "application/json" }],
        [
          "forwarded/host spoof",
          {
            host: "evil.example",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
            "content-type": "application/json",
          },
        ],
      ];
      for (const [label, headers] of denied) {
        const res = await raw.fetch("/api/diagrams", {
          method: "POST",
          headers,
          data: jsonBody({ name: `origin-matrix-${label}`, type: "flowchart" }),
        });
        expect(res.status(), `${label}: ${await res.text()}`).toBe(403);
        expect(res.headers()[W.denied], label).toBeUndefined();
      }

      // Duplicate Origin fields are rejected instead of being combined into one accepted value.
      // (Raw Headers are covered in the unit suite; this runtime collapses duplicate fields
      // before the application can see them, so ingress must reject them there.)

      // Canonical Origin permits absent metadata...
      const allowed = await raw.post("/api/diagrams", {
        headers: { origin: app, "content-type": "application/json" },
        data: jsonBody({ name: uniqueName("origin-matrix-ok"), type: "flowchart" }),
      });
      expect(allowed.status(), await allowed.text()).toBe(201);
      const allowedId = ((await allowed.json()) as { id: string }).id;

      // ...and exactly same-origin metadata.
      const sameOrigin = await raw.put(`/api/diagrams/${allowedId}`, {
        headers: {
          origin: app,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        data: jsonBody({ name: "origin-matrix-ok-renamed" }),
      });
      expect(sameOrigin.status(), await sameOrigin.text()).toBe(200);

      // Wrong metadata is rejected even with the right Origin.
      for (const site of ["same-site", "cross-site", "none", ""]) {
        const res = await raw.put(`/api/diagrams/${allowedId}`, {
          headers: { origin: app, "sec-fetch-site": site, "content-type": "application/json" },
          data: jsonBody({ name: "origin-matrix-must-not-write" }),
        });
        expect(res.status(), `sec-fetch-site=${site}: ${await res.text()}`).toBe(403);
      }

      // Safe methods bypass the guard (no Origin configured or sent).
      const list = await raw.get("/api/diagrams");
      expect(list.status()).toBe(200);
      const head = await raw.fetch("/api/diagrams", { method: "HEAD" });
      expect(head.status()).toBeLessThan(400);
      const options = await raw.fetch("/api/diagrams", { method: "OPTIONS" });
      expect(options.status()).toBeLessThan(400);

      expect(readDiagramFixture<{ name: string }>(allowedId)?.name).toBe(
        "origin-matrix-ok-renamed",
      );
      expect(readDiagramFixture(target.id)).toBeTruthy();
    } finally {
      await raw.dispose();
      await api.dispose();
    }
  });

  test("valid Origin still enforces authentication, role and ownership", async ({ playwright }) => {
    test.setTimeout(120_000);
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const foreign = await seedWorkspace({ role: "admin" });
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    const anonymous = await anonymousApi(playwright);
    try {
      const foreignDiagram = await createDiagram(adminApi, uniqueName("origin-foreign"));

      expect((await anonymous.get("/api/diagrams")).status()).toBe(401);

      const deniedInvite = await memberApi.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: `origin-role-${Date.now()}@example.test`, role: "member" },
      });
      expect(deniedInvite.status(), await deniedInvite.text()).toBe(403);
      expect(deniedInvite.headers()[W.denied]).toBe("1");

      // A foreign diagram id is a concealed 404 even with a canonical Origin.
      const foreignApi = await signedApi(playwright, foreign);
      try {
        expect((await foreignApi.get(`/api/diagrams/${foreignDiagram.id}`)).status()).toBe(404);
        const put = await foreignApi.put(`/api/diagrams/${foreignDiagram.id}`, {
          data: { name: "origin-foreign-mutated" },
        });
        expect(put.status(), await put.text()).toBe(404);
      } finally {
        await foreignApi.dispose();
      }
      expect(readDiagramFixture<{ name: string }>(foreignDiagram.id)?.name).toContain(
        "origin-foreign",
      );
    } finally {
      await anonymous.dispose();
      await memberApi.dispose();
      await adminApi.dispose();
    }
  });
});

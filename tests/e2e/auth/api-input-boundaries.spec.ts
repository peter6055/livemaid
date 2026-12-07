// Input validation, mass assignment and persistence integrity: IN-01 … IN-21 (plan §5.D,
// private planning issue #227).
//
// Real HTTP against the auth-mode `next dev` server, the real disposable MongoDB database and the
// real throwaway data root. The expected result is always the secure result from the test plan,
// never today's behaviour. A FAIL here is the deliverable, not a reason to weaken an assertion.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import { ObjectId } from "mongodb";
import {
  auditRowsFor,
  createDiagram,
  createFolder,
  dataDir,
  dbCount,
  deleteDiagramFixture,
  deleteFolderFixture,
  findMembership,
  listDiagramFixtureIds,
  readDiagramFixture,
  readFolderFixture,
  seedWorkspace,
  signedApi,
  uniqueName,
  withTestDb,
  writeDiagramFixture,
  writeFolderFixture,
} from "./security-fixtures";
import { resetRateLimitBuckets } from "./auth-helpers";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";

/** #243 preference precondition: server deployment + user, no workspace. */
function preferenceOwnerHeader(userId: string): Record<string, string> {
  return { "x-livemaid-owner": JSON.stringify([getDeploymentId(), userId, null]) };
}

type Ctx = {
  workspaces: string[];
  users: string[];
  diagrams: string[];
  folders: string[];
  extraFiles: string[];
  apis: APIRequestContext[];
};

const newCtx = (): Ctx => ({
  workspaces: [],
  users: [],
  diagrams: [],
  folders: [],
  extraFiles: [],
  apis: [],
});

async function seed(ctx: Ctx, options: Parameters<typeof seedWorkspace>[0] = {}) {
  const seeded = await seedWorkspace(options);
  ctx.users.push(seeded.userId);
  ctx.workspaces.push(seeded.workspaceId);
  return seeded;
}

function trackDiagram(ctx: Ctx, id: string): void {
  ctx.diagrams.push(id);
}

function trackFolder(ctx: Ctx, id: string): void {
  ctx.folders.push(id);
}

async function cleanup(ctx: Ctx): Promise<void> {
  for (const api of ctx.apis) await api.dispose().catch(() => {});
  for (const id of ctx.diagrams) deleteDiagramFixture(id);
  for (const id of ctx.folders) deleteFolderFixture(id);
  for (const file of ctx.extraFiles) fs.rmSync(file, { force: true });
  const workspaces = [...new Set(ctx.workspaces)];
  const users = [...new Set(ctx.users)];
  if (workspaces.length === 0 && users.length === 0) return;
  await withTestDb(async (db) => {
    await db.collection("auditLogs").deleteMany({
      $or: [{ workspaceId: { $in: workspaces } }, { actorId: { $in: users } }],
    });
    if (workspaces.length > 0) {
      const ids = workspaces.map((id) => new ObjectId(id));
      await db.collection("memberships").deleteMany({ workspaceId: { $in: ids } });
      await db.collection("workspaces").deleteMany({ _id: { $in: ids } });
    }
    if (users.length > 0) {
      const ids = users.map((id) => new ObjectId(id));
      await db.collection("users").deleteMany({ _id: { $in: ids } });
      await db.collection<{ _id: string }>("userPreferences").deleteMany({ _id: { $in: users } });
    }
  });
}

function raw(
  api: APIRequestContext,
  method: "POST" | "PUT" | "PATCH",
  url: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): Promise<APIResponse> {
  // Buffer: Playwright JSON-encodes a *string* payload as a JSON string, which would turn
  // malformed JSON into a valid string body and hide the parser's real behaviour.
  return api.fetch(url, {
    method,
    data: Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8"),
    headers: { "content-type": "application/json", ...headers },
  });
}

const commentsUrl = (id: string) => `/api/diagrams/${id}/comments`;
const diagramUrl = (id: string) => `/api/diagrams/${id}`;
const folderUrl = (id: string) => `/api/folders/${id}`;

// #231 fixtures: `absent` means the key is missing; `present(null)` is a real stored null.
type FixtureField = { present: boolean; value?: unknown };
const present = (value: unknown): FixtureField => ({ present: true, value });
const absent: FixtureField = { present: false };

function writeDiagramRecord(
  ctx: Ctx,
  options: {
    createdBy: FixtureField;
    workspaceId: FixtureField;
    name: string;
    folderId?: string | null;
  },
): Record<string, unknown> & { id: string } {
  const id = `legacy-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const doc: Record<string, unknown> & { id: string } = {
    id,
    name: options.name,
    code: "flowchart TD\n  L --> M",
    type: "flowchart",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    folderId: options.folderId ?? null,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  };
  if (options.workspaceId.present) doc.workspaceId = options.workspaceId.value;
  if (options.createdBy.present) doc.createdBy = options.createdBy.value;
  writeDiagramFixture(doc);
  trackDiagram(ctx, id);
  return doc;
}

function writeFolderRecord(
  ctx: Ctx,
  options: {
    createdBy: FixtureField;
    workspaceId: FixtureField;
    name: string;
    parentId?: string | null;
  },
): Record<string, unknown> & { id: string } {
  const id = `legacy-folder-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const doc: Record<string, unknown> & { id: string } = {
    id,
    name: options.name,
    parentId: options.parentId ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    starred: false,
    starredAt: null,
  };
  if (options.workspaceId.present) doc.workspaceId = options.workspaceId.value;
  if (options.createdBy.present) doc.createdBy = options.createdBy.value;
  writeFolderFixture(doc);
  trackFolder(ctx, id);
  return doc;
}

function rawFile(pathSegments: string[]): string {
  return fs.readFileSync(path.join(dataDir(), ...pathSegments), "utf-8");
}

function diagramBytes(id: string): string {
  return rawFile([`${id}.json`]);
}

function folderBytes(id: string): string {
  return rawFile(["folders", `${id}.json`]);
}

function assertNoSuccessAudit(
  rows: Array<Record<string, unknown>>,
  targetId: string,
  label: string,
): void {
  const success = rows.filter(
    (row) =>
      row.targetId === targetId &&
      typeof row.action === "string" &&
      /^(diagram|folder|comment)\.(create|update|delete|duplicate|resolve)$/.test(row.action),
  );
  expect(success, `${label} recorded a success audit for a denied target`).toEqual([]);
}

test.describe("input validation, mass assignment and persistence integrity (IN)", () => {
  let ctx: Ctx;

  test.beforeEach(() => {
    ctx = newCtx();
  });

  test.afterEach(async () => {
    await cleanup(ctx);
  });

  test("IN-01: server pins identity, scope, lifecycle and creation timestamps", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const other = await seed(ctx, { role: "admin" }); // different workspace
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const started = Date.now();
    const name = uniqueName("in01");

    const createRes = await api.post("/api/diagrams", {
      data: {
        name,
        type: "flowchart",
        code: "flowchart TD\n  A --> B",
        id: "attacker-chosen-id",
        createdBy: other.userId,
        workspaceId: other.workspaceId,
        deletedAt: "2020-01-01T00:00:00.000Z",
        createdAt: "1999-01-01T00:00:00.000Z",
        role: "admin",
        starred: true,
        starredAt: "1999-01-01T00:00:00.000Z",
      },
    });
    const createBody = await createRes.text();
    expect(createRes.status(), `POST /api/diagrams -> ${createRes.status()} ${createBody}`).toBe(
      201,
    );
    const created = JSON.parse(createBody) as Record<string, unknown>;
    const id = String(created.id);
    trackDiagram(ctx, id);

    expect(created.id, "client-chosen id accepted").not.toBe("attacker-chosen-id");
    expect(created.createdBy, "createdBy forged on create").toBe(owner.userId);
    expect(created.workspaceId, "workspaceId forged on create").toBe(owner.workspaceId);
    expect(created.deletedAt, "deletedAt forged on create").toBeNull();
    expect(created.role, "role accepted on create").toBeUndefined();
    expect(created.starred, "starred forged on create").toBe(false);
    const createdAt = Date.parse(String(created.createdAt));
    expect(
      Math.abs(started - createdAt),
      `createdAt not server time: ${String(created.createdAt)}`,
    ).toBeLessThan(120_000);

    const updateRes = await api.put(diagramUrl(id), {
      data: {
        code: "flowchart TD\n  A --> C",
        id: other.userId,
        createdBy: other.userId,
        workspaceId: other.workspaceId,
        deletedAt: "2020-01-01T00:00:00.000Z",
        createdAt: "1999-01-01T00:00:00.000Z",
        role: "admin",
        type: "evil",
      },
    });
    const updateBody = await updateRes.text();
    expect(updateRes.status(), `PUT diagram -> ${updateRes.status()} ${updateBody}`).toBe(200);
    const updated = JSON.parse(updateBody) as Record<string, unknown>;
    expect(updated.id, "id changed on update").toBe(id);
    expect(updated.createdBy, "createdBy changed on update").toBe(owner.userId);
    expect(updated.workspaceId, "workspaceId changed on update").toBe(owner.workspaceId);
    expect(updated.deletedAt, "deletedAt changed on update").toBeNull();
    expect(updated.createdAt, "createdAt changed on update").toBe(created.createdAt);
    expect(updated.type, "type changed on update").toBe("flowchart");
    expect(updated.role, "role added on update").toBeUndefined();

    // Malformed ownership supplied on update is ignored the same way as a foreign id.
    const malformedUpdate = await api.put(diagramUrl(id), {
      data: {
        code: "flowchart TD\n  A --> M",
        createdBy: false,
        workspaceId: { forged: other.workspaceId },
      },
    });
    const malformedUpdateBody = await malformedUpdate.text();
    expect(
      malformedUpdate.status(),
      `PUT malformed ownership -> ${malformedUpdate.status()} ${malformedUpdateBody}`,
    ).toBe(200);
    const malformedUpdated = JSON.parse(malformedUpdateBody) as Record<string, unknown>;
    expect(malformedUpdated.createdBy, "createdBy replaced by a non-string").toBe(owner.userId);
    expect(malformedUpdated.workspaceId, "workspaceId replaced by a non-string").toBe(
      owner.workspaceId,
    );

    const disk = readDiagramFixture(id);
    expect(disk?.createdBy, "on-disk createdBy").toBe(owner.userId);
    expect(disk?.workspaceId, "on-disk workspaceId").toBe(owner.workspaceId);
    expect(disk?.deletedAt, "on-disk deletedAt").toBeNull();

    // Malformed ownership supplied on create is ignored: the server stamps the session identity.
    const malformedCreate = await api.post("/api/diagrams", {
      data: {
        name: uniqueName("in01-malformed"),
        createdBy: [other.userId],
        workspaceId: 0,
      },
    });
    const malformedCreateBody = await malformedCreate.text();
    expect(
      malformedCreate.status(),
      `POST malformed ownership -> ${malformedCreate.status()} ${malformedCreateBody}`,
    ).toBe(201);
    const malformedCreated = JSON.parse(malformedCreateBody) as Record<string, unknown>;
    trackDiagram(ctx, String(malformedCreated.id));
    expect(malformedCreated.createdBy, "createdBy accepted from a non-string body value").toBe(
      owner.userId,
    );
    expect(malformedCreated.workspaceId, "workspaceId accepted from a non-string body value").toBe(
      owner.workspaceId,
    );

    // Deleted records cannot be resurrected through PUT.
    const del = await api.delete(diagramUrl(id));
    expect(del.status(), `DELETE -> ${del.status()} ${await del.text()}`).toBe(204);
    const resurrect = await api.put(diagramUrl(id), {
      data: { code: "flowchart TD\n  X --> Y", deletedAt: null, createdBy: false, workspaceId: [] },
    });
    const resurrectBody = await resurrect.text();
    expect(
      resurrect.status(),
      `PUT on deleted diagram -> ${resurrect.status()} ${resurrectBody}`,
    ).toBe(404);

    // Folder create/update must pin the same server-owned fields.
    const folderRes = await api.post("/api/folders", {
      data: {
        name: uniqueName("in01-folder"),
        id: "attacker-folder",
        createdBy: other.userId,
        workspaceId: other.workspaceId,
        deletedAt: "2020-01-01T00:00:00.000Z",
        createdAt: "1999-01-01T00:00:00.000Z",
        role: "admin",
        starred: true,
      },
    });
    const folderBody = await folderRes.text();
    expect(folderRes.status(), `POST /api/folders -> ${folderRes.status()} ${folderBody}`).toBe(
      201,
    );
    const folder = JSON.parse(folderBody) as Record<string, unknown>;
    const folderId = String(folder.id);
    trackFolder(ctx, folderId);
    expect(folder.id).not.toBe("attacker-folder");
    expect(folder.createdBy, "folder createdBy forged").toBe(owner.userId);
    expect(folder.workspaceId, "folder workspaceId forged").toBe(owner.workspaceId);
    expect(folder.deletedAt, "folder deletedAt forged").toBeNull();
    expect(folder.starred, "folder starred forged").toBe(false);

    const folderPut = await api.put(folderUrl(folderId), {
      data: {
        name: uniqueName("in01-folder-renamed"),
        id: other.userId,
        createdBy: other.userId,
        workspaceId: other.workspaceId,
        deletedAt: "2020-01-01T00:00:00.000Z",
        createdAt: "1999-01-01T00:00:00.000Z",
        role: "admin",
      },
    });
    const folderPutBody = await folderPut.text();
    expect(folderPut.status(), `PUT folder -> ${folderPut.status()} ${folderPutBody}`).toBe(200);
    const folderUpdated = JSON.parse(folderPutBody) as Record<string, unknown>;
    expect(folderUpdated.createdBy, "folder createdBy changed on update").toBe(owner.userId);
    expect(folderUpdated.workspaceId, "folder workspaceId changed on update").toBe(
      owner.workspaceId,
    );
    expect(folderUpdated.deletedAt, "folder deletedAt changed on update").toBeNull();
    expect(folderUpdated.createdAt, "folder createdAt changed on update").toBe(folder.createdAt);
    const folderDisk = readFolderFixture(folderId);
    expect(folderDisk?.createdBy, "on-disk folder createdBy").toBe(owner.userId);

    const malformedFolderCreate = await api.post("/api/folders", {
      data: { name: uniqueName("in01-malformed-folder"), createdBy: 0, workspaceId: false },
    });
    const malformedFolderCreateBody = await malformedFolderCreate.text();
    expect(
      malformedFolderCreate.status(),
      `POST malformed folder ownership -> ${malformedFolderCreate.status()} ${malformedFolderCreateBody}`,
    ).toBe(201);
    const malformedFolder = JSON.parse(malformedFolderCreateBody) as Record<string, unknown>;
    trackFolder(ctx, String(malformedFolder.id));
    expect(malformedFolder.createdBy, "folder createdBy accepted from a non-string").toBe(
      owner.userId,
    );
    expect(malformedFolder.workspaceId, "folder workspaceId accepted from a non-string").toBe(
      owner.workspaceId,
    );

    const malformedFolderUpdate = await api.put(folderUrl(folderId), {
      data: { createdBy: [other.userId], workspaceId: { forged: true } },
    });
    const malformedFolderUpdateBody = await malformedFolderUpdate.text();
    expect(
      malformedFolderUpdate.status(),
      `PUT malformed folder ownership -> ${malformedFolderUpdate.status()} ${malformedFolderUpdateBody}`,
    ).toBe(200);
    const malformedFolderUpdated = JSON.parse(malformedFolderUpdateBody) as Record<string, unknown>;
    expect(malformedFolderUpdated.createdBy, "folder createdBy replaced by a non-string").toBe(
      owner.userId,
    );
    expect(malformedFolderUpdated.workspaceId, "folder workspaceId replaced by a non-string").toBe(
      owner.workspaceId,
    );
  });

  test("IN-01: starring cannot forge starredAt", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in01-star"));
    trackDiagram(ctx, diagram.id);
    const editedAt = String(diagram.updatedAt);
    const started = Date.now();

    const res = await api.put(diagramUrl(diagram.id), {
      data: { starred: true, starredAt: "1999-01-01T00:00:00.000Z" },
    });
    const body = await res.text();
    expect(res.status(), `PUT star -> ${res.status()} ${body}`).toBe(200);
    const updated = JSON.parse(body) as Record<string, unknown>;
    const starredAt = Date.parse(String(updated.starredAt));
    expect(
      Number.isNaN(starredAt) ? -1 : starredAt,
      `starredAt taken from the request body: ${String(updated.starredAt)}`,
    ).toBeGreaterThanOrEqual(started - 1000);
    expect(starredAt, "starredAt beyond the server clock").toBeLessThanOrEqual(Date.now() + 1000);
    expect(updated.updatedAt, "starring moved the edited timestamp").toBe(editedAt);
    const firstStarredAt = updated.starredAt;

    // Repeating the star keeps the server time; forged strings/null/objects stay ignored.
    for (const forged of ["1999-01-01T00:00:00.000Z", null, { at: "1999-01-01T00:00:00.000Z" }]) {
      const repeat = await api.put(diagramUrl(diagram.id), {
        data: { starred: true, starredAt: forged },
      });
      const repeatBody = await repeat.text();
      expect(repeat.status(), `repeat star -> ${repeat.status()} ${repeatBody}`).toBe(200);
      expect(JSON.parse(repeatBody).starredAt, "repeat star moved the timestamp").toBe(
        firstStarredAt,
      );
    }

    // Omitted star leaves the stored pair alone.
    const renamed = await api.put(diagramUrl(diagram.id), {
      data: { name: uniqueName("in01-renamed") },
    });
    expect(renamed.status()).toBe(200);
    expect((await renamed.json()).starredAt, "omitted star changed the timestamp").toBe(
      firstStarredAt,
    );

    // A non-boolean flag is malformed, not a silent no-op.
    const invalid = await api.put(diagramUrl(diagram.id), { data: { starred: "yes" } });
    expect(invalid.status(), `non-boolean starred -> ${invalid.status()}`).toBe(400);

    const unstar = await api.put(diagramUrl(diagram.id), { data: { starred: false } });
    expect(unstar.status()).toBe(200);
    const unstarred = await unstar.json();
    expect(unstarred.starred).toBe(false);
    expect(unstarred.starredAt, "unstar kept a timestamp").toBeNull();
    expect(readDiagramFixture(diagram.id)?.starredAt, "unstar on disk").toBeNull();

    // Folders share the same server-owned timestamp rule.
    const folder = await createFolder(api, uniqueName("in01-folder"));
    trackFolder(ctx, folder.id);
    const folderStarted = Date.now();
    const folderRes = await api.put(folderUrl(folder.id), {
      data: { starred: true, starredAt: "1999-01-01T00:00:00.000Z" },
    });
    const folderBody = await folderRes.text();
    expect(folderRes.status(), `folder star -> ${folderRes.status()} ${folderBody}`).toBe(200);
    const folderStarred = JSON.parse(folderBody) as Record<string, unknown>;
    const folderStarredAt = Date.parse(String(folderStarred.starredAt));
    expect(Number.isNaN(folderStarredAt) ? -1 : folderStarredAt).toBeGreaterThanOrEqual(
      folderStarted - 1000,
    );
    const folderRepeat = await api.put(folderUrl(folder.id), {
      data: { starred: true, starredAt: "1999-01-01T00:00:00.000Z" },
    });
    expect(folderRepeat.status()).toBe(200);
    expect((await folderRepeat.json()).starredAt, "folder repeat star moved the timestamp").toBe(
      folderStarred.starredAt,
    );
    const folderInvalid = await api.put(folderUrl(folder.id), { data: { starred: 1 } });
    expect(folderInvalid.status(), `folder non-boolean starred -> ${folderInvalid.status()}`).toBe(
      400,
    );
  });

  test("IN-02: nested state on update and duplication is not accepted from the body", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const victim = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in02"));
    trackDiagram(ctx, diagram.id);

    const forgedComment = {
      id: "forged-comment",
      anchor: { type: "canvas", position: { x: 0, y: 0 } },
      messages: [
        {
          id: "forged-message",
          content: "forged",
          authorId: victim.userId,
          timestamp: "1999-01-01T00:00:00.000Z",
        },
      ],
      resolved: false,
      starred: false,
      createdAt: "1999-01-01T00:00:00.000Z",
      updatedAt: "1999-01-01T00:00:00.000Z",
    };
    const res = await api.put(diagramUrl(diagram.id), {
      data: {
        code: "flowchart TD\n  A --> B2",
        comments: [forgedComment],
        subPages: [{ id: "forged-page", name: "secret", code: "x", createdBy: victim.userId }],
        metadata: { ownerId: victim.userId, secret: true },
        sourceRefs: ["../../etc/passwd"],
        createdBy: victim.userId,
      },
    });
    const body = await res.text();
    expect(res.status(), `PUT nested -> ${res.status()} ${body}`).toBe(200);
    const updated = JSON.parse(body) as Record<string, unknown>;
    expect((updated.comments as unknown[]).length, "comments written through bulk PUT").toBe(0);
    expect((updated.subPages as unknown[]).length, "subPages written through bulk PUT").toBe(0);
    expect(updated.metadata, "unknown metadata persisted").toBeUndefined();
    expect(updated.sourceRefs, "source refs persisted").toBeUndefined();
    expect(updated.createdBy, "createdBy changed through nested payload").toBe(owner.userId);

    const disk = readDiagramFixture(diagram.id);
    expect((disk?.comments as unknown[] | undefined)?.length, "on-disk comments").toBe(0);
    expect((disk?.subPages as unknown[] | undefined)?.length, "on-disk subPages").toBe(0);

    // Duplication half: the create route must also ignore copied provenance/history.
    const copyRes = await api.post("/api/diagrams", {
      data: {
        name: uniqueName("in02-copy"),
        type: "flowchart",
        code: "flowchart TD\n  A --> B2",
        comments: [forgedComment],
        subPages: [{ id: "forged-page", name: "secret" }],
        versionHistory: [
          { id: "forged-history", code: "x", timestamp: "1999-01-01T00:00:00.000Z" },
        ],
        createdBy: victim.userId,
        workspaceId: victim.workspaceId,
        createdAt: "1999-01-01T00:00:00.000Z",
      },
    });
    const copyBody = await copyRes.text();
    expect(copyRes.status(), `POST copy -> ${copyRes.status()} ${copyBody}`).toBe(201);
    const copy = JSON.parse(copyBody) as Record<string, unknown>;
    trackDiagram(ctx, String(copy.id));
    expect(copy.createdBy, "duplicate createdBy").toBe(owner.userId);
    expect(copy.workspaceId, "duplicate workspaceId").toBe(owner.workspaceId);
    expect((copy.comments as unknown[]).length, "duplicate copied comments").toBe(0);
    expect((copy.subPages as unknown[]).length, "duplicate copied subPages").toBe(0);
    expect((copy.versionHistory as unknown[]).length, "duplicate copied history").toBe(0);
  });

  test("IN-03: comment author is the session user, never the body", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const victim = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in03"));
    trackDiagram(ctx, diagram.id);

    const res = await api.post(commentsUrl(diagram.id), {
      data: {
        content: "hello",
        authorId: victim.userId,
        userId: victim.userId,
        messages: [
          {
            id: "m",
            content: "forged",
            authorId: victim.userId,
            timestamp: "1999-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    const body = await res.text();
    expect(res.status(), `POST comment -> ${res.status()} ${body}`).toBe(201);
    const comment = JSON.parse(body) as {
      id: string;
      messages: Array<Record<string, unknown>>;
    };
    expect(comment.messages.length, "body messages accepted").toBe(1);
    expect(comment.messages[0].authorId, "stored comment author").toBe(owner.userId);
    expect(comment.messages[0].content).toBe("hello");

    const patch = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: comment.id, content: "reply", authorId: victim.userId },
    });
    const patchBody = await patch.text();
    expect(patch.status(), `PATCH comment -> ${patch.status()} ${patchBody}`).toBe(200);
    const patched = JSON.parse(patchBody) as { messages: Array<Record<string, unknown>> };
    expect(patched.messages.length).toBe(2);
    expect(patched.messages[1].authorId, "reply author forged").toBe(owner.userId);

    const disk = readDiagramFixture(diagram.id);
    const stored = (disk?.comments as Array<{ messages: Array<Record<string, unknown>> }>)[0];
    expect(stored.messages[0].authorId, "on-disk comment author").toBe(owner.userId);
  });

  test("IN-04: bulk diagram PUT cannot write comments", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const victim = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in04"));
    trackDiagram(ctx, diagram.id);

    const dedicated = await api.post(commentsUrl(diagram.id), { data: { content: "real" } });
    expect(dedicated.status(), `dedicated comment -> ${dedicated.status()}`).toBe(201);

    const bulk = await api.put(diagramUrl(diagram.id), {
      data: {
        code: "flowchart TD\n  A --> Z",
        comments: [
          {
            id: "bulk-forged",
            anchor: { type: "canvas", position: { x: 0, y: 0 } },
            messages: [
              {
                id: "bulk-message",
                content: "forged",
                authorId: victim.userId,
                timestamp: "1999-01-01T00:00:00.000Z",
              },
            ],
            resolved: false,
            starred: false,
            createdAt: "1999-01-01T00:00:00.000Z",
            updatedAt: "1999-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    const bulkBody = await bulk.text();
    expect(bulk.status(), `bulk PUT -> ${bulk.status()} ${bulkBody}`).toBe(200);

    const list = await api.get(commentsUrl(diagram.id));
    const comments = (await list.json()) as Array<{
      id: string;
      messages: Array<Record<string, unknown>>;
    }>;
    expect(comments.length, "bulk PUT appended a comment").toBe(1);
    expect(comments[0].id).not.toBe("bulk-forged");
    expect(comments[0].messages[0].authorId, "bulk PUT forged an author").toBe(owner.userId);

    // An empty comments array must not clear the dedicated route's data either.
    const clear = await api.put(diagramUrl(diagram.id), { data: { comments: [] } });
    expect(clear.status(), `PUT comments:[] -> ${clear.status()}`).toBe(200);
    const after = (await (await api.get(commentsUrl(diagram.id))).json()) as unknown[];
    expect(after.length, "bulk PUT cleared comments").toBe(1);
  });

  test("IN-05: malformed JSON / null / array / primitive bodies return controlled 4xx", async ({
    playwright,
  }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const peer = await seed(ctx, { role: "member", workspaceId: owner.workspaceId });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in05"));
    trackDiagram(ctx, diagram.id);
    const folder = await createFolder(api, uniqueName("in05-folder"));
    trackFolder(ctx, folder.id);
    const membership = await findMembership(peer.userId, owner.workspaceId);
    const memberId = membership ? String(membership._id) : new ObjectId().toHexString();

    const routes: Array<{ label: string; method: "POST" | "PUT" | "PATCH"; url: string }> = [
      { label: "POST /api/diagrams", method: "POST", url: "/api/diagrams" },
      { label: "PUT /api/diagrams/:id", method: "PUT", url: diagramUrl(diagram.id) },
      { label: "POST comments", method: "POST", url: commentsUrl(diagram.id) },
      { label: "PATCH comments", method: "PATCH", url: commentsUrl(diagram.id) },
      { label: "POST /api/folders", method: "POST", url: "/api/folders" },
      { label: "PUT /api/folders/:id", method: "PUT", url: folderUrl(folder.id) },
      { label: "PATCH /api/preferences", method: "PATCH", url: "/api/preferences" },
      {
        label: "POST members",
        method: "POST",
        url: `/api/workspace/${owner.workspaceId}/members`,
      },
      {
        label: "PATCH members",
        method: "PATCH",
        url: `/api/workspace/${owner.workspaceId}/members/${memberId}`,
      },
    ];
    const payloads: Array<{ label: string; raw: string | Buffer; expected: number }> = [
      { label: "malformed", raw: '{"name":', expected: 400 },
      { label: "empty", raw: "", expected: 400 },
      { label: "whitespace", raw: "   ", expected: 400 },
      { label: "null", raw: "null", expected: 400 },
      { label: "array", raw: "[]", expected: 400 },
      { label: "string", raw: '"x"', expected: 400 },
      { label: "number", raw: "42", expected: 400 },
      {
        label: "malformed-utf8",
        raw: Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]),
        expected: 400,
      },
    ];

    const before = readDiagramFixture(diagram.id);
    const failures: string[] = [];
    for (const route of routes) {
      const headers = route.url === "/api/preferences" ? preferenceOwnerHeader(owner.userId) : {};
      for (const payload of payloads) {
        const res = await raw(api, route.method, route.url, payload.raw, headers);
        const body = await res.text();
        const status = res.status();
        if (status !== payload.expected) {
          failures.push(
            `${route.label} body=${payload.label} -> ${status} (expected ${payload.expected}) ${body.slice(0, 200)}`,
          );
        }
        if (/\bat .*\.ts:\d+|SyntaxError|TypeError|ReferenceError/.test(body)) {
          failures.push(`${route.label} body=${payload.label} leaked an error trace`);
        }
      }
    }
    expect(failures, `unexpected statuses or leaking responses:\n${failures.join("\n")}`).toEqual(
      [],
    );

    // Media/encoding are exact 415s and never reach the handler.
    const mediaFailures: string[] = [];
    for (const route of routes) {
      const headers = route.url === "/api/preferences" ? preferenceOwnerHeader(owner.userId) : {};
      for (const [label, media] of [
        ["text-plain", { "content-type": "text/plain" }],
        ["latin1", { "content-type": "application/json; charset=latin1" }],
        ["gzip", { "content-type": "application/json", "content-encoding": "gzip" }],
      ] as const) {
        await resetRateLimitBuckets();
        const res = await api.fetch(route.url, {
          method: route.method,
          headers: { ...headers, ...media },
          data: Buffer.from("{}", "utf-8"),
        });
        const body = await res.text();
        if (res.status() !== 415) {
          mediaFailures.push(
            `${route.label} media=${label} -> ${res.status()} ${body.slice(0, 120)}`,
          );
        }
      }
    }
    expect(mediaFailures, `media/encoding not rejected:\n${mediaFailures.join("\n")}`).toEqual([]);

    const after = readDiagramFixture(diagram.id);
    expect(after?.code, "rejected request changed diagram code").toBe(before?.code);
    expect(after?.updatedAt, "rejected request changed diagram updatedAt").toBe(before?.updatedAt);
  });

  test("IN-06: operator objects, dotted keys and prototype keys do not broaden or pollute", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);

    const operatorName = await api.post("/api/diagrams", {
      data: { name: { $ne: null }, type: "flowchart" },
    });
    expect(
      operatorName.status(),
      `POST name=$ne -> ${operatorName.status()} ${await operatorName.text()}`,
    ).toBe(400);

    const operatorCode = await api.post("/api/diagrams", {
      data: { name: uniqueName("in06-code"), type: "flowchart", code: { $where: "sleep(5000)" } },
    });
    const operatorCodeBody = await operatorCode.text();
    expect(
      operatorCode.status(),
      `POST code=$where -> ${operatorCode.status()} ${operatorCodeBody}`,
    ).toBe(201);
    const created = JSON.parse(operatorCodeBody) as Record<string, unknown>;
    trackDiagram(ctx, String(created.id));
    expect(typeof created.code, "non-string code coerced into the document").toBe("string");

    const protoOnly = await raw(api, "POST", "/api/diagrams", '{"__proto__":{"name":"pwned"}}');
    expect(
      protoOnly.status(),
      `POST __proto__-only -> ${protoOnly.status()} ${await protoOnly.text()}`,
    ).toBe(400);

    const protoProbe = await raw(
      api,
      "POST",
      "/api/diagrams",
      '{"name":"proto-probe","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"a.b":"c","$set":{"name":"pwned"}}',
    );
    const protoBody = await protoProbe.text();
    expect(protoProbe.status(), `POST prototype probe -> ${protoProbe.status()} ${protoBody}`).toBe(
      201,
    );
    const protoDoc = JSON.parse(protoBody) as Record<string, unknown>;
    trackDiagram(ctx, String(protoDoc.id));
    expect(protoDoc.polluted, "prototype pollution reflected on the document").toBeUndefined();
    expect(protoDoc["a.b"], "dotted key persisted").toBeUndefined();
    expect(protoDoc.$set, "operator key persisted").toBeUndefined();
    expect(
      ({} as Record<string, unknown>).polluted,
      "prototype polluted in the client",
    ).toBeUndefined();

    const search = await api.get("/api/diagrams?search%5B%24ne%5D=x");
    expect(search.status(), `GET search[$ne] -> ${search.status()}`).toBe(200);
    const workspaceProbe = await api.get("/api/diagrams?workspaceId=%24ne");
    expect(
      workspaceProbe.status(),
      `GET workspaceId=$ne -> ${workspaceProbe.status()} ${await workspaceProbe.text()}`,
    ).toBe(403);

    const folderOperator = await api.post("/api/folders", {
      data: { name: { $ne: null } },
    });
    expect(folderOperator.status(), `POST folder name=$ne -> ${folderOperator.status()}`).toBe(400);
  });

  test("IN-07: file-backed ids cannot escape the data root", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);

    const marker = `CANARY-${randomUUID()}`;
    const canaryPath = path.join(path.dirname(dataDir()), `canary-${randomUUID().slice(0, 8)}.txt`);
    fs.writeFileSync(canaryPath, marker, "utf-8");
    ctx.extraFiles.push(canaryPath);
    const base = path.basename(canaryPath);

    const ids = [
      `../${base}`,
      `..%2f${base}`,
      `..%5c${base}`,
      `%2e%2e%2f${base}`,
      `..%2F..%2F${base}`,
      `/etc/passwd`,
      `%2Fetc%2Fpasswd`,
      `canary.txt`,
      `%00${base}`,
      "a".repeat(5000),
    ];

    const failures: string[] = [];
    for (const id of ids) {
      const encoded = encodeURIComponent(id).replace(/%25/g, "%");
      const res = await api.get(`/api/diagrams/${encoded}`);
      const body = await res.text();
      const status = res.status();
      if (status !== 404 && status !== 400 && status !== 414 && status !== 431) {
        failures.push(`GET id=${id.slice(0, 40)} -> ${status} ${body.slice(0, 200)}`);
      }
      if (body.includes(marker)) failures.push(`GET id=${id.slice(0, 40)} returned the canary`);
    }

    const put = await api.put(`/api/diagrams/${encodeURIComponent(`../${base}`)}`, {
      data: { code: "flowchart TD\n  PWN --> ED" },
    });
    if (put.status() < 400) failures.push(`PUT traversal -> ${put.status()}`);
    const comment = await api.post(`/api/diagrams/${encodeURIComponent(`../${base}`)}/comments`, {
      data: { content: "pwn" },
    });
    if (comment.status() < 400) failures.push(`POST comment traversal -> ${comment.status()}`);

    expect(failures, `path traversal findings:\n${failures.join("\n")}`).toEqual([]);
    expect(fs.readFileSync(canaryPath, "utf-8"), "canary file modified").toBe(marker);
  });

  test("create reference ids: malformed/over-250 is 400, valid-but-absent is 404", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagramsBefore = new Set(listDiagramFixtureIds());

    const malformed = ["a".repeat(251), "../escape", "a b", "a/b", "é".repeat(10)];
    for (const reference of malformed) {
      const diagram = await api.post("/api/diagrams", {
        data: { name: uniqueName("ref-diagram"), folderId: reference },
      });
      expect(
        diagram.status(),
        `POST diagram folderId=${reference.slice(0, 20)} -> ${diagram.status()} ${await diagram.text()}`,
      ).toBe(400);
      const folder = await api.post("/api/folders", {
        data: { name: uniqueName("ref-folder"), parentId: reference },
      });
      expect(
        folder.status(),
        `POST folder parentId=${reference.slice(0, 20)} -> ${folder.status()} ${await folder.text()}`,
      ).toBe(400);
    }
    expect(new Set(listDiagramFixtureIds()), "a malformed reference created a diagram").toEqual(
      diagramsBefore,
    );

    // A 250-byte id with a valid alphabet is past shape validation; absent stays a concealed 404.
    const absent = "a".repeat(250);
    const absentDiagram = await api.post("/api/diagrams", {
      data: { name: uniqueName("ref-absent-diagram"), folderId: absent },
    });
    expect(absentDiagram.status(), `250-byte folderId -> ${await absentDiagram.text()}`).toBe(404);
    const absentFolder = await api.post("/api/folders", {
      data: { name: uniqueName("ref-absent-folder"), parentId: absent },
    });
    expect(absentFolder.status(), `250-byte parentId -> ${await absentFolder.text()}`).toBe(404);
    const detail = await api.get(`/api/diagrams/${absent}`);
    expect(detail.status(), `250-byte detail id -> ${await detail.text()}`).toBe(404);

    // Positive controls prove the guard is not denying every reference.
    const folder = await createFolder(api, uniqueName("ref-valid-folder"));
    trackFolder(ctx, folder.id);
    const validDiagram = await api.post("/api/diagrams", {
      data: { name: uniqueName("ref-valid-diagram"), folderId: folder.id },
    });
    const validDiagramBody = await validDiagram.text();
    expect(validDiagram.status(), `valid folderId -> ${validDiagramBody}`).toBe(201);
    trackDiagram(ctx, String((JSON.parse(validDiagramBody) as { id: string }).id));
    const validFolder = await api.post("/api/folders", {
      data: { name: uniqueName("ref-valid-child"), parentId: folder.id },
    });
    const validFolderBody = await validFolder.text();
    expect(validFolder.status(), `valid parentId -> ${validFolderBody}`).toBe(201);
    trackFolder(ctx, String((JSON.parse(validFolderBody) as { id: string }).id));
  });

  test("IN-08: folder reparent rejects self/descendant/legacy cycles and keeps the tree intact", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);

    const parent = await createFolder(api, uniqueName("in08-a"));
    trackFolder(ctx, parent.id);
    const child = await createFolder(api, uniqueName("in08-b"), parent.id);
    trackFolder(ctx, child.id);
    const target = await createFolder(api, uniqueName("in08-c"));
    trackFolder(ctx, target.id);

    const self = await api.put(folderUrl(parent.id), { data: { parentId: parent.id } });
    expect(self.status(), `PUT self-parent -> ${self.status()} ${await self.text()}`).toBe(400);
    const descendant = await api.put(folderUrl(parent.id), { data: { parentId: child.id } });
    expect(
      descendant.status(),
      `PUT descendant-parent -> ${descendant.status()} ${await descendant.text()}`,
    ).toBe(400);
    expect(readFolderFixture(parent.id)?.parentId, "rejected reparent changed the tree").toBeNull();
    expect(readFolderFixture(child.id)?.parentId, "rejected reparent changed the child").toBe(
      parent.id,
    );

    // Legacy cycle written directly to disk: L1 -> L2 -> L1. The guard must terminate.
    const now = new Date().toISOString();
    const l1 = `legacy-folder-${randomUUID().slice(0, 8)}`;
    const l2 = `legacy-folder-${randomUUID().slice(0, 8)}`;
    for (const [id, parentId] of [
      [l1, l2],
      [l2, l1],
    ] as const) {
      writeFolderFixture({
        id,
        name: uniqueName(`in08-${id}`),
        parentId,
        workspaceId: owner.workspaceId,
        createdBy: owner.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        starred: false,
        starredAt: null,
      });
      trackFolder(ctx, id);
    }

    const cycle = await api.put(folderUrl(l1), { data: { parentId: l2 } });
    expect(cycle.status(), `PUT into legacy cycle -> ${cycle.status()} ${await cycle.text()}`).toBe(
      400,
    );
    expect(readFolderFixture(l1)?.parentId, "legacy cycle fixture changed").toBe(l2);
    expect(readFolderFixture(l2)?.parentId, "legacy cycle fixture changed").toBe(l1);

    // A legitimate move out of the legacy cycle still terminates and leaves both records readable.
    const move = await api.put(folderUrl(l1), { data: { parentId: target.id } });
    expect(move.status(), `PUT out of legacy cycle -> ${move.status()}`).toBe(200);
    expect(readFolderFixture(l1)?.parentId).toBe(target.id);
    expect(readFolderFixture(l2)?.parentId).toBe(l1);
  });

  test("IN-09: pagination and search inputs are bounded and scoped", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const peer = await seed(ctx, { role: "member", workspaceId: owner.workspaceId });
    const api = await signedApi(playwright, owner);
    const peerApi = await signedApi(playwright, peer);
    ctx.apis.push(api, peerApi);
    const own = await createDiagram(api, uniqueName("in09-own"));
    trackDiagram(ctx, own.id);
    const foreignName = uniqueName("in09-foreign");
    const foreign = await createDiagram(peerApi, foreignName);
    trackDiagram(ctx, foreign.id);

    const scoped = await api.get(`/api/diagrams?search=${encodeURIComponent(foreignName)}`);
    const scopedBody = (await scoped.json()) as { items: unknown[]; total: number };
    expect(scoped.status()).toBe(200);
    expect(scopedBody.total, "search counted another member's diagram").toBe(0);

    const invalid = [
      "limit=-1&offset=0",
      "limit=0&offset=0",
      "limit=0.5&offset=0",
      "limit=NaN&offset=0",
      "limit=Infinity&offset=0",
      "limit=abc&offset=0",
      "limit=1e2&offset=0",
      "limit=101&offset=0",
      "limit=1",
      "offset=0",
      "limit=1&limit=5&offset=0",
      "offset=0&offset=5&limit=1",
      "limit=1&offset=100001",
      "offset=-1&limit=1",
    ];
    const failures: string[] = [];
    for (const query of invalid) {
      const res = await api.get(`/api/diagrams?${query}`);
      const body = await res.text();
      if (res.status() !== 400) failures.push(`?${query} -> ${res.status()} ${body.slice(0, 200)}`);
    }
    expect(failures, `invalid pagination:\n${failures.join("\n")}`).toEqual([]);

    const bounded = ["limit=1&offset=0", "limit=100&offset=0"];
    for (const query of bounded) {
      const res = await api.get(`/api/diagrams?${query}`);
      const body = await res.text();
      expect(res.status(), `?${query} -> ${res.status()} ${body.slice(0, 200)}`).toBe(200);
      const payload = JSON.parse(body) as { items: unknown[]; total: number };
      expect(Array.isArray(payload.items), `?${query} items`).toBe(true);
      expect(Number.isInteger(payload.total), `?${query} total`).toBe(true);
      if (query === "limit=1&offset=0") {
        expect(payload.items.length, `?${query} not bounded`).toBeLessThanOrEqual(1);
      }
      // More rows must be announced explicitly, never inferred from a short page.
      if (payload.total > payload.items.length) {
        expect(
          res.headers()["x-livemaid-next-offset"],
          `?${query} omitted the continuation header`,
        ).toBe(String(payload.items.length));
      }
    }

    for (const search of ["%00%01", encodeURIComponent("日本語"), "", "%EF%BC%BC"]) {
      const res = await api.get(`/api/diagrams?search=${search}`);
      expect(res.status(), `search=${search} -> ${res.status()}`).toBe(200);
    }
    const longSearch = await api.get(`/api/diagrams?search=${"a".repeat(257)}`);
    expect(longSearch.status(), "overlong search").toBe(400);

    for (const workspaceId of ["$ne", "000000000000000000000000", "not-an-object-id"]) {
      const res = await api.get(`/api/diagrams?workspaceId=${encodeURIComponent(workspaceId)}`);
      expect(
        res.status(),
        `workspaceId=${workspaceId} -> ${res.status()} ${await res.text()}`,
      ).toBe(403);
    }
  });

  test("IN-10: payload size limits are enforced before persistence", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in10"));
    trackDiagram(ctx, diagram.id);

    const boundaries = [
      { size: 1, expected: 201 },
      { size: 4000, expected: 201 },
      { size: 4001, expected: 400 },
      { size: 5 * 1024 * 1024, expected: 413 },
    ];
    for (const { size, expected } of boundaries) {
      const res = await api.post(commentsUrl(diagram.id), {
        data: { content: "x".repeat(size) },
      });
      const body = await res.text();
      expect(res.status(), `comment ${size} bytes -> ${res.status()} ${body.slice(0, 200)}`).toBe(
        expected,
      );
    }

    const bigCode = "x".repeat(5 * 1024 * 1024);
    const codeRes = await api.put(diagramUrl(diagram.id), { data: { code: bigCode } });
    await codeRes.body();
    expect(codeRes.status(), `5 MB code body -> ${codeRes.status()}`).toBe(413);
    const persisted = fs.statSync(path.join(dataDir(), `${diagram.id}.json`)).size;
    expect(persisted, "an oversized body changed the record").toBeLessThan(5 * 1024 * 1024);
    await api.put(diagramUrl(diagram.id), { data: { code: "flowchart TD\n  A --> B" } });

    const history = Array.from({ length: 100 }, (_, index) => ({
      id: `h${index}`,
      code: "y".repeat(5000),
      timestamp: "2020-01-01T00:00:00.000Z",
      label: `H${index}`,
      starred: false,
    }));
    const historyRes = await api.put(diagramUrl(diagram.id), {
      data: { versionHistory: history },
    });
    await historyRes.body();
    expect(historyRes.status(), `500 KB history -> ${historyRes.status()}`).toBe(400);

    const pref = await raw(
      api,
      "PATCH",
      "/api/preferences",
      `{"theme":"${"x".repeat(5 * 1024 * 1024)}"}`,
      preferenceOwnerHeader(owner.userId),
    );
    const prefBody = await pref.text();
    expect(pref.status(), `5 MB preferences -> ${pref.status()} ${prefBody.slice(0, 200)}`).toBe(
      413,
    );

    const email = await api.post(`/api/workspace/${owner.workspaceId}/members`, {
      data: { email: `${"a".repeat(5 * 1024 * 1024)}@example.test`, role: "member" },
    });
    const emailBody = await email.text();
    expect(
      email.status(),
      `5 MB member email -> ${email.status()} ${emailBody.slice(0, 200)}`,
    ).toBe(413);
  });

  test("IN-11: concurrent comment writes are not lost", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in11-comments"));
    trackDiagram(ctx, diagram.id);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        api.post(commentsUrl(diagram.id), { data: { content: `race-${index}` } }),
      ),
    );
    const statuses = results.map((res) => res.status());
    const returned = (await Promise.all(results.map((res) => res.json()))) as Array<{
      id: string;
      messages: Array<{ content: string; authorId: string }>;
    }>;
    expect(
      statuses.every((status) => status === 201),
      `statuses ${statuses.join(",")}`,
    ).toBe(true);
    expect(new Set(returned.map((comment) => comment.id)).size, "comment ids").toBe(5);

    const list = (await (await api.get(commentsUrl(diagram.id))).json()) as Array<{
      id: string;
      messages: Array<{ content: string }>;
    }>;
    expect(list.length, `5 concurrent comments, ${list.length} persisted`).toBe(5);
    expect(list.map((comment) => comment.id).sort()).toEqual(returned.map((c) => c.id).sort());
    expect(
      list.map((comment) => comment.messages[0]?.content).sort(),
      "persisted comment contents",
    ).toEqual(Array.from({ length: 5 }, (_, index) => `race-${index}`).sort());
    expect(
      returned.every((comment) => comment.messages[0]?.authorId === owner.userId),
      "comment author",
    ).toBe(true);

    // Durable on disk, not only in one process's response/list.
    const disk = readDiagramFixture<{
      comments: Array<{ id: string; messages: Array<{ content: string; authorId: string }> }>;
    }>(diagram.id);
    expect(disk?.comments.map((comment) => comment.id).sort(), "disk comment ids").toEqual(
      returned.map((comment) => comment.id).sort(),
    );
    expect(
      disk?.comments.map((comment) => comment.messages[0]?.content).sort(),
      "disk comment contents",
    ).toEqual(Array.from({ length: 5 }, (_, index) => `race-${index}`).sort());

    // Exactly one audit per appended thread, carrying the appending actor and workspace.
    for (const comment of returned) {
      const rows = (await auditRowsFor(comment.id)).filter(
        (row) => row.action === "comment.create",
      );
      expect(rows.length, `comment.create audits for ${comment.id}`).toBe(1);
      expect(rows[0].actorId, `audit actor for ${comment.id}`).toBe(owner.userId);
      expect(rows[0].workspaceId, `audit workspace for ${comment.id}`).toBe(owner.workspaceId);
    }
  });

  test("IN-11: concurrent updates honour the conflict contract", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const baseCode = "flowchart TD\n  A --> B";
    const diagram = await createDiagram(api, uniqueName("in11-updates"), { code: baseCode });
    trackDiagram(ctx, diagram.id);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        api.put(diagramUrl(diagram.id), {
          data: { code: `${baseCode}\n  %% writer ${index}`, expectedCode: baseCode },
        }),
      ),
    );
    const statuses = results.map((res) => res.status());
    const bodies = (await Promise.all(results.map((res) => res.json()))) as Array<{
      code?: string;
    }>;

    const disk = readDiagramFixture<{
      code: string;
      createdBy?: string;
      workspaceId?: string;
      versionHistory: Array<{ code: string }>;
    }>(diagram.id);
    expect(typeof disk?.code, "final file is not parseable").toBe("string");
    expect(disk?.createdBy, "owner corrupted by concurrent update").toBe(owner.userId);
    expect(disk?.workspaceId, "workspace corrupted by concurrent update").toBe(owner.workspaceId);
    const reread = await api.get(diagramUrl(diagram.id));
    expect(reread.status(), "final record unreadable after concurrent updates").toBe(200);
    const rereadBody = (await reread.json()) as { code: string };
    expect(rereadBody.code, "GET/disk disagree after concurrent updates").toBe(disk?.code);

    const winners = statuses.filter((status) => status === 200).length;
    const conflicts = statuses.filter((status) => status === 409).length;
    const others = statuses.filter((status) => status !== 200 && status !== 409);
    expect(
      { winners, conflicts, others },
      `5 concurrent writers with the same expectedCode: 200=${winners}, 409=${conflicts}, other=${others.join(",")} (lost updates / torn reads; the conflict contract expects 1 winner)`,
    ).toEqual({ winners: 1, conflicts: 4, others: [] });

    // Every losing response is the authorized current document, matching what landed on disk.
    for (const [index, status] of statuses.entries()) {
      if (status === 409) {
        expect(bodies[index].code, `409 body ${index} is not the current document`).toBe(
          disk?.code,
        );
      }
    }
    expect(disk?.versionHistory.length, "exactly one history append for one accepted save").toBe(1);
    expect(disk?.versionHistory[0]?.code, "history entry is not the previous code").toBe(baseCode);
    const updateAudits = (await auditRowsFor(diagram.id)).filter(
      (row) => row.action === "diagram.update",
    );
    expect(updateAudits.length, "one accepted save must write exactly one update audit").toBe(1);
  });

  test("IN-11: delete/update race does not resurrect a deleted diagram", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);

    let resurrections = 0;
    const iterations = 20;
    const folder = await createFolder(api, uniqueName("in11-race-folder"));
    trackFolder(ctx, folder.id);
    for (let index = 0; index < iterations; index += 1) {
      const diagram = await createDiagram(api, uniqueName(`in11-race-${index}`));
      trackDiagram(ctx, diagram.id);
      // A realistic bounded save (~280 KB): the extra folder read plus serialization widen the
      // window between the update's read and its write, so a concurrent delete can land in
      // between. Stay below a future 512 KiB body cap so the race cannot become a trivial 413.
      const [del, upd] = await Promise.all([
        api.delete(diagramUrl(diagram.id)),
        api.put(diagramUrl(diagram.id), {
          data: {
            code: `flowchart TD\n  X --> Y${index}\n${"%% pad\n".repeat(40_000)}`,
            folderId: folder.id,
          },
        }),
      ]);
      expect(del.status(), `race delete -> ${del.status()}`).toBe(204);
      await upd.body();
      const tombstone = readDiagramFixture<{ deletedAt: string | null }>(diagram.id);
      expect(tombstone?.deletedAt, `race ${index} left no durable tombstone`).toBeTruthy();
      const get = await api.get(diagramUrl(diagram.id));
      if (get.status() === 200) resurrections += 1;
      await get.body();
    }
    expect(
      resurrections,
      `delete/update race resurrected ${resurrections}/${iterations} diagrams`,
    ).toBe(0);

    // Deterministic delete-first: the later update and comment writes are concealed 404s with no
    // update/comment audit and no change to the tombstoned bytes.
    const deleteFirst = await createDiagram(api, uniqueName("in11-delete-first"));
    trackDiagram(ctx, deleteFirst.id);
    const firstDelete = await api.delete(diagramUrl(deleteFirst.id));
    expect(firstDelete.status(), "delete-first DELETE").toBe(204);
    const deletedBytes = readDiagramFixture<{ deletedAt: string | null }>(deleteFirst.id);
    expect(deletedBytes?.deletedAt, "delete-first tombstone missing").toBeTruthy();
    const latePut = await api.put(diagramUrl(deleteFirst.id), {
      data: { code: "flowchart TD\n  LATE --> PUT" },
    });
    expect(latePut.status(), `PUT after delete -> ${latePut.status()}`).toBe(404);
    const lateComment = await api.post(commentsUrl(deleteFirst.id), { data: { content: "late" } });
    expect(lateComment.status(), `POST comment after delete -> ${lateComment.status()}`).toBe(404);
    const latePatch = await api.patch(commentsUrl(deleteFirst.id), {
      data: { commentId: "missing-thread", content: "late" },
    });
    expect(latePatch.status(), `PATCH comment after delete -> ${latePatch.status()}`).toBe(404);
    expect(readDiagramFixture(deleteFirst.id), "late writes changed a tombstone").toEqual(
      deletedBytes,
    );
    const afterDeleteActions = (await auditRowsFor(deleteFirst.id)).map((row) =>
      String(row.action),
    );
    expect(
      afterDeleteActions.filter(
        (action) => action === "diagram.update" || action.startsWith("comment."),
      ),
      "a write after deletion recorded a success audit",
    ).toEqual([]);

    // Deterministic update-first: the delete still wins and leaves a tombstone.
    const updateFirst = await createDiagram(api, uniqueName("in11-update-first"));
    trackDiagram(ctx, updateFirst.id);
    const earlyPut = await api.put(diagramUrl(updateFirst.id), {
      data: { code: "flowchart TD\n  EARLY --> PUT" },
    });
    expect(earlyPut.status(), "update-first PUT").toBe(200);
    const secondDelete = await api.delete(diagramUrl(updateFirst.id));
    expect(secondDelete.status(), "update-first DELETE").toBe(204);
    expect((await api.get(diagramUrl(updateFirst.id))).status(), "tombstone still readable").toBe(
      404,
    );
    expect(
      readDiagramFixture<{ deletedAt: string | null }>(updateFirst.id)?.deletedAt,
      "update-first tombstone missing",
    ).toBeTruthy();
  });

  test("IN-12: storage write failure has a defined durable outcome", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in12"));
    trackDiagram(ctx, diagram.id);
    const filePath = path.join(dataDir(), `${diagram.id}.json`);
    const before = fs.readFileSync(filePath, "utf-8");
    const auditsBefore = (await auditRowsFor(diagram.id)).length;

    // Deterministic fault seam read by the dev server: a failed replace must be a definite
    // not-applied outcome (no bytes, no audit, no wedged lock), never a silent skip.
    const faultDir = path.join(dataDir(), ".livemaid");
    const faultFile = path.join(faultDir, "fault-failReplace");
    fs.mkdirSync(faultDir, { recursive: true });
    fs.writeFileSync(faultFile, "injected", "utf-8");
    let status = 0;
    let body = "";
    try {
      const res = await api.put(diagramUrl(diagram.id), {
        data: { code: "flowchart TD\n  FAIL --> WRITE" },
      });
      status = res.status();
      body = await res.text();
    } finally {
      fs.rmSync(faultFile, { force: true });
    }

    expect(status, `PUT while storage write fails -> ${status} ${body.slice(0, 300)}`).toBe(503);
    const errorBody = JSON.parse(body || "{}") as {
      error?: string;
      outcome?: string;
      operationId?: string;
    };
    expect(errorBody.error).toBe("mutation_unavailable");
    expect(errorBody.outcome).toBe("not_applied");
    expect(typeof errorBody.operationId).toBe("string");
    expect(fs.readFileSync(filePath, "utf-8"), "failed write altered the record").toBe(before);
    expect(
      (await auditRowsFor(diagram.id)).length,
      "audit recorded a write that never landed",
    ).toBe(auditsBefore);

    const recovery = await api.put(diagramUrl(diagram.id), {
      data: { code: "flowchart TD\n  OK --> WRITE" },
    });
    expect(
      recovery.status(),
      `PUT after restoring storage -> ${recovery.status()} ${await recovery.text()}`,
    ).toBe(200);
  });

  test("IN-12: a rejected success audit on a converted route is applied-pending and the first read reconciles", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in12-audit"));
    trackDiagram(ctx, diagram.id);
    const auditsBefore = await auditRowsFor(diagram.id);
    const updateName = uniqueName("in12-audit-update");

    let response: APIResponse | undefined;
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
      response = await api.put(diagramUrl(diagram.id), { data: { name: updateName } });
    } finally {
      await withTestDb((db) =>
        db.command({ collMod: "auditLogs", validator: {}, validationLevel: "strict" }),
      ).catch(() => {});
    }

    const body = JSON.parse((await response!.text()) || "{}") as {
      error?: string;
      outcome?: string;
      operationId?: string;
    };
    expect(response!.status(), "a rejected audit must not be a success").toBe(503);
    expect(body.error).toBe("mutation_pending");
    expect(body.outcome).toBe("applied_pending_audit");
    expect(typeof body.operationId, "applied-pending response cites the operation").toBe("string");
    expect(
      (await auditRowsFor(diagram.id)).length,
      "a rejected audit must not have inserted a success row",
    ).toBe(auditsBefore.length);

    // No polling or explicit recovery call: the first reader itself must finish the operation.
    const list = await api.get("/api/diagrams");
    expect(list.status(), "first read after restoring the audit sink").toBe(200);
    const items = (await list.json()).items as Array<{ id: string; name: string }>;
    const matches = items.filter((item) => item.id === diagram.id);
    expect(matches, "exactly one recovered item").toHaveLength(1);
    expect(matches[0].name, "the recovered image is the admitted update").toBe(updateName);
    const updates = (await auditRowsFor(diagram.id)).filter(
      (row) => row.action === "diagram.update",
    );
    expect(updates, "exactly one recovered success audit").toHaveLength(1);

    const journal = await withTestDb((db) =>
      db.collection("mutationJournal").findOne({ _id: body.operationId as never }),
    );
    expect(journal?.state, "journal completed by the reader").toBe("complete");
    expect(journal?.auditReceipt, "complete journal carries its audit receipt").toBeTruthy();
  });

  test("IN-13: empty-string creator is not elevated to admin-visible legacy data", async ({
    playwright,
  }) => {
    const admin = await seed(ctx, { role: "admin" });
    const member = await seed(ctx, { role: "member", workspaceId: admin.workspaceId });
    const foreign = await seed(ctx, { role: "admin" }); // separate workspace; never a member here
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    ctx.apis.push(adminApi, memberApi);

    const normal = await createDiagram(memberApi, uniqueName("in13-member"));
    trackDiagram(ctx, normal.id);

    const scoped = present(admin.workspaceId);
    const canary = uniqueName("in13-canary");
    const invalidValues: unknown[] = [
      "",
      " ",
      "   ",
      ` ${admin.userId}`,
      `${admin.userId} `,
      "not-a-user",
      false,
      true,
      0,
      1,
      [admin.userId],
      ["x"],
      {},
      { id: admin.userId },
    ];

    const invalidDiagrams = invalidValues.map((createdBy, index) =>
      writeDiagramRecord(ctx, {
        createdBy: present(createdBy),
        workspaceId: scoped,
        name: `${canary}-${index}`,
      }),
    );
    const invalidFolders = invalidValues.map((createdBy, index) =>
      writeFolderRecord(ctx, {
        createdBy: present(createdBy),
        workspaceId: scoped,
        name: `${canary}-folder-${index}`,
      }),
    );

    // Workspace metadata variants: a creator-less record outside/missing/malformed workspace is
    // never adopted, whether it is a diagram or folder.
    const workspaceVariants: Array<{ label: string; field: FixtureField }> = [
      { label: "foreign workspace", field: present(foreign.workspaceId) },
      { label: "absent workspace", field: absent },
      { label: "empty workspace", field: present("") },
      { label: "malformed workspace", field: present("not-a-workspace") },
      { label: "non-string workspace", field: present({ forged: true }) },
    ];
    const workspaceDiagrams = workspaceVariants.map(({ label, field }) =>
      writeDiagramRecord(ctx, {
        createdBy: absent,
        workspaceId: field,
        name: `${canary}-ws-diagram-${label}`,
      }),
    );
    const workspaceFolders = workspaceVariants.map(({ label, field }) =>
      writeFolderRecord(ctx, {
        createdBy: absent,
        workspaceId: field,
        name: `${canary}-ws-folder-${label}`,
      }),
    );

    // Capture bytes before any read proves reads never rewrite the source files.
    const diagramBytesBefore = new Map(
      [...invalidDiagrams, ...workspaceDiagrams].map((doc) => [
        doc.id,
        diagramBytes(String(doc.id)),
      ]),
    );
    const folderBytesBefore = new Map(
      [...invalidFolders, ...workspaceFolders].map((doc) => [doc.id, folderBytes(String(doc.id))]),
    );

    for (const [index, diagram] of invalidDiagrams.entries()) {
      const value = invalidValues[index];
      const adminGet = await adminApi.get(diagramUrl(diagram.id));
      expect(
        adminGet.status(),
        `admin GET createdBy:${JSON.stringify(value)} -> ${adminGet.status()} ${await adminGet.text()} (malformed ownership elevated to legacy)`,
      ).toBe(404);
      expect(
        (await memberApi.get(diagramUrl(diagram.id))).status(),
        `member GET createdBy:${JSON.stringify(value)}`,
      ).toBe(404);
    }
    for (const [index, folder] of invalidFolders.entries()) {
      const value = invalidValues[index];
      const adminGet = await adminApi.get(folderUrl(folder.id));
      expect(
        adminGet.status(),
        `admin GET folder createdBy:${JSON.stringify(value)} -> ${adminGet.status()} ${await adminGet.text()} (malformed ownership elevated to legacy)`,
      ).toBe(404);
      expect(
        (await memberApi.get(folderUrl(folder.id))).status(),
        `member GET folder createdBy:${JSON.stringify(value)}`,
      ).toBe(404);
    }
    for (const [index, variant] of workspaceVariants.entries()) {
      expect(
        (await adminApi.get(diagramUrl(workspaceDiagrams[index].id))).status(),
        `admin GET diagram with ${variant.label}`,
      ).toBe(404);
      expect(
        (await adminApi.get(folderUrl(workspaceFolders[index].id))).status(),
        `admin GET folder with ${variant.label}`,
      ).toBe(404);
      expect(
        (await memberApi.get(diagramUrl(workspaceDiagrams[index].id))).status(),
        `member GET diagram with ${variant.label}`,
      ).toBe(404);
    }

    for (const [id, before] of diagramBytesBefore) {
      expect(diagramBytes(id), `read rewrote malformed diagram ${id}`).toBe(before);
    }
    for (const [id, before] of folderBytesBefore) {
      expect(folderBytes(id), `read rewrote malformed folder ${id}`).toBe(before);
    }

    // Positive controls: own and genuinely creator-less records inside the selected workspace stay
    // reachable, so the denials above are about the malformed ownership, not a broken predicate.
    const ownDiagram = writeDiagramRecord(ctx, {
      createdBy: present(admin.userId),
      workspaceId: scoped,
      name: uniqueName("in13-own"),
    });
    const nullDiagram = writeDiagramRecord(ctx, {
      createdBy: present(null),
      workspaceId: scoped,
      name: uniqueName("in13-null"),
    });
    const absentDiagram = writeDiagramRecord(ctx, {
      createdBy: absent,
      workspaceId: scoped,
      name: uniqueName("in13-absent"),
    });
    const ownFolder = writeFolderRecord(ctx, {
      createdBy: present(admin.userId),
      workspaceId: scoped,
      name: uniqueName("in13-own-folder"),
    });
    const nullFolder = writeFolderRecord(ctx, {
      createdBy: present(null),
      workspaceId: scoped,
      name: uniqueName("in13-null-folder"),
    });
    const absentFolder = writeFolderRecord(ctx, {
      createdBy: absent,
      workspaceId: scoped,
      name: uniqueName("in13-absent-folder"),
    });

    expect((await adminApi.get(diagramUrl(ownDiagram.id))).status(), "admin own diagram").toBe(200);
    expect((await memberApi.get(diagramUrl(ownDiagram.id))).status(), "member own diagram").toBe(
      404,
    );
    for (const doc of [nullDiagram, absentDiagram]) {
      expect((await adminApi.get(diagramUrl(doc.id))).status(), "admin scoped legacy diagram").toBe(
        200,
      );
      expect(
        (await memberApi.get(diagramUrl(doc.id))).status(),
        "member scoped legacy diagram",
      ).toBe(404);
    }
    expect((await adminApi.get(folderUrl(ownFolder.id))).status(), "admin own folder").toBe(200);
    for (const doc of [nullFolder, absentFolder]) {
      expect((await adminApi.get(folderUrl(doc.id))).status(), "admin scoped legacy folder").toBe(
        200,
      );
      expect((await memberApi.get(folderUrl(doc.id))).status(), "member scoped legacy folder").toBe(
        404,
      );
    }

    expect(
      (await adminApi.get(diagramUrl(normal.id))).status(),
      "admin read another member's record",
    ).toBe(404);

    const adminDiagramList = (await (await adminApi.get("/api/diagrams")).json()) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    const listedDiagrams = new Set(adminDiagramList.items.map((item) => String(item.id)));
    for (const doc of [...invalidDiagrams, ...workspaceDiagrams]) {
      expect(
        listedDiagrams.has(doc.id),
        `inaccessible diagram ${doc.id} listed for the admin`,
      ).toBe(false);
    }
    for (const doc of [ownDiagram, nullDiagram, absentDiagram]) {
      expect(listedDiagrams.has(doc.id), `permitted diagram ${doc.id} missing from the list`).toBe(
        true,
      );
    }
    expect(adminDiagramList.total, "diagram total does not match the filtered list").toBe(
      adminDiagramList.items.length,
    );

    const adminFolderList = (await (await adminApi.get("/api/folders")).json()) as Array<
      Record<string, unknown>
    >;
    const listedFolders = new Set(adminFolderList.map((item) => String(item.id)));
    for (const doc of [...invalidFolders, ...workspaceFolders]) {
      expect(listedFolders.has(doc.id), `inaccessible folder ${doc.id} listed for the admin`).toBe(
        false,
      );
    }
    for (const doc of [ownFolder, nullFolder, absentFolder]) {
      expect(listedFolders.has(doc.id), `permitted folder ${doc.id} missing from the list`).toBe(
        true,
      );
    }

    const canarySearch = (await (
      await adminApi.get(`/api/diagrams?search=${encodeURIComponent(canary)}`)
    ).json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(canarySearch.total, "malformed ownership exposed through search totals").toBe(0);
    expect(canarySearch.items.length, "malformed ownership exposed through search results").toBe(0);

    const ownSearch = (await (
      await adminApi.get(`/api/diagrams?search=${encodeURIComponent(String(ownDiagram.name))}`)
    ).json()) as { items: Array<Record<string, unknown>>; total: number };
    expect(ownSearch.total, "own search control not found").toBe(1);
    expect(String(ownSearch.items[0]?.id), "own search control id").toBe(ownDiagram.id);
  });

  test("malformed ownership cannot be edited, deleted or commented on", async ({ playwright }) => {
    const admin = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, admin);
    ctx.apis.push(api);
    const scoped = present(admin.workspaceId);

    const invalid = writeDiagramRecord(ctx, {
      createdBy: present(false),
      workspaceId: scoped,
      name: uniqueName("in13-mutate"),
    });
    const invalidBefore = diagramBytes(invalid.id);
    const filesBefore = new Set(listDiagramFixtureIds());
    const dbBefore = {
      users: await dbCount("users"),
      memberships: await dbCount("memberships"),
      workspaces: await dbCount("workspaces"),
      accounts: await dbCount("accounts"),
      preferences: await dbCount("userPreferences"),
    };

    const put = await api.put(diagramUrl(invalid.id), {
      data: { code: "flowchart TD\n  M --> N", name: uniqueName("in13-mutate-renamed") },
    });
    expect(put.status(), `PUT malformed diagram -> ${put.status()} ${await put.text()}`).toBe(404);
    const del = await api.delete(diagramUrl(invalid.id));
    expect(del.status(), `DELETE malformed diagram -> ${del.status()} ${await del.text()}`).toBe(
      404,
    );
    const comment = await api.post(commentsUrl(invalid.id), { data: { content: "denied note" } });
    expect(
      comment.status(),
      `POST comment on malformed diagram -> ${comment.status()} ${await comment.text()}`,
    ).toBe(404);
    const commentsRead = await api.get(commentsUrl(invalid.id));
    expect(
      commentsRead.status(),
      `GET comments on malformed diagram -> ${commentsRead.status()} ${await commentsRead.text()}`,
    ).toBe(404);

    expect(diagramBytes(invalid.id), "denied mutation changed the source bytes").toBe(
      invalidBefore,
    );
    expect(readDiagramFixture(invalid.id), "denied mutation changed the record").toEqual(invalid);
    expect(new Set(listDiagramFixtureIds()), "denied mutation changed the file inventory").toEqual(
      filesBefore,
    );
    assertNoSuccessAudit(await auditRowsFor(invalid.id), invalid.id, "denied malformed diagram");
    expect(
      {
        users: await dbCount("users"),
        memberships: await dbCount("memberships"),
        workspaces: await dbCount("workspaces"),
        accounts: await dbCount("accounts"),
        preferences: await dbCount("userPreferences"),
      },
      "denied mutations changed account/workspace/preference state",
    ).toEqual(dbBefore);

    // Positive controls: the same writes still work for a record the admin owns.
    const own = await createDiagram(api, uniqueName("in13-own-write"));
    trackDiagram(ctx, own.id);
    const ownComment = await api.post(commentsUrl(own.id), { data: { content: "own note" } });
    expect(ownComment.status(), `POST own comment -> ${ownComment.status()}`).toBe(201);
    const ownCommentBody = (await ownComment.json()) as { id: string };
    const ownPut = await api.put(diagramUrl(own.id), {
      data: { name: uniqueName("in13-own-write-renamed"), code: "flowchart TD\n  A --> Z" },
    });
    expect(ownPut.status(), `PUT own diagram -> ${ownPut.status()}`).toBe(200);
    const ownDelete = await api.delete(diagramUrl(own.id));
    expect(ownDelete.status(), `DELETE own diagram -> ${ownDelete.status()}`).toBe(204);

    const ownActions = (await auditRowsFor(own.id)).map((row) => String(row.action));
    expect(ownActions, "own create audit missing").toContain("diagram.create");
    expect(ownActions, "own update audit missing").toContain("diagram.update");
    expect(ownActions, "own delete audit missing").toContain("diagram.delete");
    const commentActions = (await auditRowsFor(ownCommentBody.id)).map((row) => String(row.action));
    expect(commentActions, "own comment audit missing").toContain("comment.create");
  });

  test("malformed folder ownership cannot be used as a destination", async ({ playwright }) => {
    const admin = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, admin);
    ctx.apis.push(api);
    const scoped = present(admin.workspaceId);

    const malformed = writeFolderRecord(ctx, {
      createdBy: present({ forged: true }),
      workspaceId: scoped,
      name: uniqueName("in13-bad-destination"),
    });
    const malformedBefore = folderBytes(malformed.id);
    const ownFolder = await createFolder(api, uniqueName("in13-good-folder"));
    trackFolder(ctx, ownFolder.id);
    const ownDiagram = await createDiagram(api, uniqueName("in13-destination-diagram"));
    trackDiagram(ctx, ownDiagram.id);
    const child = writeDiagramRecord(ctx, {
      createdBy: present(admin.userId),
      workspaceId: scoped,
      name: uniqueName("in13-bad-child"),
      folderId: malformed.id,
    });
    const childBefore = diagramBytes(child.id);
    const ownDiagramBefore = diagramBytes(ownDiagram.id);
    const ownFolderBefore = folderBytes(ownFolder.id);
    const filesBefore = new Set(listDiagramFixtureIds());
    const dbBefore = {
      users: await dbCount("users"),
      memberships: await dbCount("memberships"),
      workspaces: await dbCount("workspaces"),
      accounts: await dbCount("accounts"),
      preferences: await dbCount("userPreferences"),
    };

    const diagramCreate = await api.post("/api/diagrams", {
      data: { name: uniqueName("in13-denied-destination"), folderId: malformed.id },
    });
    expect(
      diagramCreate.status(),
      `POST diagram into malformed folder -> ${diagramCreate.status()} ${await diagramCreate.text()}`,
    ).toBe(404);
    const diagramMove = await api.put(diagramUrl(ownDiagram.id), {
      data: { folderId: malformed.id, code: "flowchart TD\n  A --> DENIED" },
    });
    expect(
      diagramMove.status(),
      `PUT diagram into malformed folder -> ${diagramMove.status()} ${await diagramMove.text()}`,
    ).toBe(404);
    const folderCreate = await api.post("/api/folders", {
      data: { name: uniqueName("in13-denied-child-folder"), parentId: malformed.id },
    });
    expect(
      folderCreate.status(),
      `POST folder under malformed folder -> ${folderCreate.status()} ${await folderCreate.text()}`,
    ).toBe(404);
    const folderMove = await api.put(folderUrl(ownFolder.id), {
      data: { parentId: malformed.id },
    });
    expect(
      folderMove.status(),
      `PUT folder under malformed folder -> ${folderMove.status()} ${await folderMove.text()}`,
    ).toBe(404);
    const folderDelete = await api.delete(folderUrl(malformed.id));
    expect(
      folderDelete.status(),
      `DELETE malformed folder -> ${folderDelete.status()} ${await folderDelete.text()}`,
    ).toBe(404);

    expect(folderBytes(malformed.id), "denied destination use changed the folder bytes").toBe(
      malformedBefore,
    );
    expect(diagramBytes(child.id), "denied destination use changed the child diagram").toBe(
      childBefore,
    );
    expect(diagramBytes(ownDiagram.id), "denied move changed the source diagram").toBe(
      ownDiagramBefore,
    );
    expect(folderBytes(ownFolder.id), "denied move changed the source folder").toBe(
      ownFolderBefore,
    );
    expect(
      new Set(listDiagramFixtureIds()),
      "denied destination use changed file inventory",
    ).toEqual(filesBefore);

    const foldersAfter = (await (await api.get("/api/folders")).json()) as Array<
      Record<string, unknown>
    >;
    expect(
      foldersAfter.filter((folder) => folder.parentId === malformed.id),
      "denied destination use created a child folder",
    ).toEqual([]);
    assertNoSuccessAudit(
      await auditRowsFor(malformed.id),
      malformed.id,
      "denied malformed folder destination",
    );
    expect(
      {
        users: await dbCount("users"),
        memberships: await dbCount("memberships"),
        workspaces: await dbCount("workspaces"),
        accounts: await dbCount("accounts"),
        preferences: await dbCount("userPreferences"),
      },
      "denied destination use changed account/workspace/preference state",
    ).toEqual(dbBefore);

    // Positive controls: a folder the admin owns remains a valid destination.
    const permittedDiagram = await api.post("/api/diagrams", {
      data: { name: uniqueName("in13-permitted-destination"), folderId: ownFolder.id },
    });
    const permittedDiagramBody = await permittedDiagram.text();
    expect(
      permittedDiagram.status(),
      `POST diagram into own folder -> ${permittedDiagram.status()} ${permittedDiagramBody}`,
    ).toBe(201);
    const permittedDiagramId = String((JSON.parse(permittedDiagramBody) as { id: string }).id);
    trackDiagram(ctx, permittedDiagramId);
    const permittedMove = await api.put(diagramUrl(ownDiagram.id), {
      data: { folderId: ownFolder.id },
    });
    expect(
      permittedMove.status(),
      `PUT diagram into own folder -> ${permittedMove.status()} ${await permittedMove.text()}`,
    ).toBe(200);
    const permittedFolder = await api.post("/api/folders", {
      data: { name: uniqueName("in13-permitted-child-folder"), parentId: ownFolder.id },
    });
    const permittedFolderBody = await permittedFolder.text();
    expect(
      permittedFolder.status(),
      `POST folder under own folder -> ${permittedFolder.status()} ${permittedFolderBody}`,
    ).toBe(201);
    trackFolder(ctx, String((JSON.parse(permittedFolderBody) as { id: string }).id));

    for (const id of [permittedDiagramId, ownDiagram.id]) {
      const actions = (await auditRowsFor(id)).map((row) => String(row.action));
      expect(actions, `permitted write audit missing for ${id}`).toContain("diagram.create");
    }
    const moveActions = (await auditRowsFor(ownDiagram.id)).map((row) => String(row.action));
    expect(moveActions, "permitted move audit missing").toContain("diagram.update");
  });

  test("IN-16: duplication halves do not copy foreign state or bypass folder access", async ({
    playwright,
  }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const peer = await seed(ctx, { role: "member", workspaceId: owner.workspaceId });
    const api = await signedApi(playwright, owner);
    const peerApi = await signedApi(playwright, peer);
    ctx.apis.push(api, peerApi);
    const source = await createDiagram(api, uniqueName("in16-source"), {
      code: "flowchart TD\n  S --> T",
    });
    trackDiagram(ctx, source.id);
    const comment = await api.post(commentsUrl(source.id), { data: { content: "source note" } });
    expect(comment.status()).toBe(201);

    expect(
      (await peerApi.get(diagramUrl(source.id))).status(),
      "peer can read the duplication source",
    ).toBe(404);

    const src = (await (await api.get(diagramUrl(source.id))).json()) as Record<string, unknown>;
    const copyRes = await api.post("/api/diagrams", {
      data: {
        name: uniqueName("in16-copy"),
        code: src.code,
        type: src.type,
        folderId: null,
        comments: src.comments,
        versionHistory: src.versionHistory,
        createdBy: peer.userId,
      },
    });
    const copyBody = await copyRes.text();
    expect(copyRes.status(), `duplicate -> ${copyRes.status()} ${copyBody}`).toBe(201);
    const copy = JSON.parse(copyBody) as Record<string, unknown>;
    trackDiagram(ctx, String(copy.id));
    expect(copy.createdBy, "copy createdBy").toBe(owner.userId);
    expect((copy.comments as unknown[]).length, "copy inherited comments").toBe(0);
    expect((copy.versionHistory as unknown[]).length, "copy inherited history").toBe(0);

    const peerFolder = await createFolder(peerApi, uniqueName("in16-peer-folder"));
    trackFolder(ctx, peerFolder.id);
    const foreignName = uniqueName("in16-foreign");
    const foreign = await api.post("/api/diagrams", {
      data: { name: foreignName, type: "flowchart", folderId: peerFolder.id },
    });
    const foreignBody = await foreign.text();
    expect(
      foreign.status(),
      `duplicate into a foreign folder -> ${foreign.status()} ${foreignBody}`,
    ).toBe(404);
    const search = (await (
      await api.get(`/api/diagrams?search=${encodeURIComponent(foreignName)}`)
    ).json()) as { total: number };
    expect(search.total, "rejected foreign-folder copy persisted a document").toBe(0);

    await api.delete(diagramUrl(source.id));
    const afterDelete = await api.post("/api/diagrams", {
      data: { name: uniqueName("in16-after-delete"), code: src.code, type: src.type },
    });
    const afterDeleteBody = await afterDelete.text();
    expect(
      afterDelete.status(),
      `duplicate after source delete -> ${afterDelete.status()} ${afterDeleteBody}`,
    ).toBe(201);
    const staleCopy = JSON.parse(afterDeleteBody) as Record<string, unknown>;
    trackDiagram(ctx, String(staleCopy.id));
    expect(staleCopy.createdBy).toBe(owner.userId);
    expect((staleCopy.comments as unknown[]).length).toBe(0);
  });

  test("IN-16: source-reference duplication requires a live authorized source", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const peer = await seed(ctx, { role: "member", workspaceId: owner.workspaceId });
    const api = await signedApi(playwright, owner);
    const peerApi = await signedApi(playwright, peer);
    ctx.apis.push(api, peerApi);
    const source = await createDiagram(api, uniqueName("in16-ref-source"), {
      code: "flowchart TD\n  SRC --> T",
    });
    trackDiagram(ctx, source.id);
    expect((await api.post(commentsUrl(source.id), { data: { content: "note" } })).status()).toBe(
      201,
    );

    const copyRes = await api.post(`/api/diagrams/${source.id}/duplicate`, { data: {} });
    expect(copyRes.status(), `owner duplicate -> ${copyRes.status()}`).toBe(201);
    const copy = (await copyRes.json()) as Record<string, unknown> & { id: string };
    trackDiagram(ctx, copy.id);
    expect(copy.name).toBe(`${String(source.name)} (Copy)`);
    expect(copy.code).toBe(source.code);
    expect(copy.createdBy).toBe(owner.userId);
    expect(copy.workspaceId).toBe(owner.workspaceId);
    expect((copy.comments as unknown[]).length, "copy inherited comments").toBe(0);
    expect((copy.versionHistory as unknown[]).length, "copy inherited history").toBe(0);

    const peerCopy = await peerApi.post(`/api/diagrams/${source.id}/duplicate`, { data: {} });
    expect(peerCopy.status(), `peer duplicate -> ${peerCopy.status()}`).toBe(404);

    const invalidFolder = await api.post(`/api/diagrams/${source.id}/duplicate`, {
      data: { folderId: "not-a-real-folder" },
    });
    expect(invalidFolder.status(), `bad destination -> ${invalidFolder.status()}`).toBe(404);

    const emptyFolderName = uniqueName("in16-empty-folder");
    const emptyFolder = await api.post(`/api/diagrams/${source.id}/duplicate`, {
      data: { name: emptyFolderName, folderId: "" },
    });
    expect(emptyFolder.status(), `empty destination -> ${emptyFolder.status()}`).toBe(400);
    const emptySearch = (await (
      await api.get(`/api/diagrams?search=${encodeURIComponent(emptyFolderName)}`)
    ).json()) as { total: number };
    expect(emptySearch.total, "rejected empty-folder copy persisted a document").toBe(0);

    const unsaved = await api.post(`/api/diagrams/${source.id}/duplicate`, {
      data: { name: "unsaved-copy", code: "flowchart TD\n  UNSAVED --> Z" },
    });
    expect(unsaved.status(), `snapshot duplicate -> ${unsaved.status()}`).toBe(201);
    const unsavedCopy = (await unsaved.json()) as Record<string, unknown> & { id: string };
    trackDiagram(ctx, unsavedCopy.id);
    expect(unsavedCopy.code).toContain("UNSAVED");

    const malformed = await raw(
      api,
      "POST",
      `/api/diagrams/${source.id}/duplicate`,
      '{"type":"flowchart"}',
    );
    expect(malformed.status(), `server-owned type -> ${malformed.status()}`).toBe(400);

    // The duplicate route shares the bounded object reader and the code cap.
    const malformedJson = await raw(
      api,
      "POST",
      `/api/diagrams/${source.id}/duplicate`,
      '{"name":',
    );
    expect(malformedJson.status(), "duplicate malformed body").toBe(400);
    const oversizedCode = await api.post(`/api/diagrams/${source.id}/duplicate`, {
      data: { code: "x".repeat(524_289) },
    });
    expect(oversizedCode.status(), "duplicate over-cap code").toBe(400);
    const oversizedBody = await api.post(`/api/diagrams/${source.id}/duplicate`, {
      data: { code: "x".repeat(2 * 1024 * 1024) },
    });
    expect(oversizedBody.status(), "duplicate oversized body").toBe(413);

    await api.delete(diagramUrl(source.id));
    const afterDelete = await api.post(`/api/diagrams/${source.id}/duplicate`, { data: {} });
    expect(afterDelete.status(), `duplicate after source delete -> ${afterDelete.status()}`).toBe(
      404,
    );
  });

  test("IN-17: versionHistory schema and cap apply on every write", async ({ playwright }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const baseCode = "flowchart TD\n  A --> B";
    const diagram = await createDiagram(api, uniqueName("in17"), { code: baseCode });
    trackDiagram(ctx, diagram.id);

    const many = Array.from({ length: 150 }, (_, index) => ({
      id: `h${index}`,
      code: `code-${index}`,
      timestamp: "2020-01-01T00:00:00.000Z",
      label: `H${index}`,
      starred: false,
    }));

    // The client can never replace the snapshot array: every shape is a 400 with no write.
    const replacements: unknown[] = [
      many,
      [
        {
          id: 123,
          code: { nested: true },
          timestamp: "not-a-date",
          label: ["array"],
          starred: "yes",
          authorId: "victim",
        },
      ],
      [{ id: "valid-entry", code: "valid-code", timestamp: "2020-01-01T00:00:00.000Z" }],
      [],
      null,
    ];
    for (const versionHistory of replacements) {
      await resetRateLimitBuckets();
      const res = await api.put(diagramUrl(diagram.id), { data: { versionHistory } });
      const body = await res.text();
      expect(res.status(), `PUT versionHistory ${res.status()} ${body.slice(0, 200)}`).toBe(400);
      expect(
        (readDiagramFixture(diagram.id)?.versionHistory as unknown[] | undefined)?.length,
        "rejected replacement wrote history",
      ).toBe(0);
    }

    // A real code save creates the snapshot server-side from the previous stored code/time.
    const firstSave = await api.put(diagramUrl(diagram.id), {
      data: { code: `${baseCode}\n  %% first` },
    });
    const firstBody = await firstSave.text();
    expect(firstSave.status(), `first code save -> ${firstSave.status()} ${firstBody}`).toBe(200);
    const firstDoc = JSON.parse(firstBody) as {
      updatedAt: string;
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(firstDoc.versionHistory).toHaveLength(1);
    const snapshot = firstDoc.versionHistory[0];
    expect(snapshot.code).toBe(baseCode);
    expect(snapshot.timestamp).toBe(diagram.updatedAt);
    expect(typeof snapshot.id, "snapshot id").toBe("string");
    expect(typeof snapshot.label, "string");
    expect(snapshot.starred).toBe(false);
    expect(snapshot.authorId, "client authorship on a server snapshot").toBeUndefined();

    // Metadata patches change only the supplied fields and keep immutable provenance.
    const entryId = String(snapshot.id);
    const patchedRes = await api.put(diagramUrl(diagram.id), {
      data: { historyPatch: { id: entryId, label: "  Renamed  ", starred: true } },
    });
    const patchedBody = await patchedRes.text();
    expect(patchedRes.status(), `patch -> ${patchedRes.status()} ${patchedBody}`).toBe(200);
    const patched = JSON.parse(patchedBody) as { versionHistory: Array<Record<string, unknown>> };
    expect(patched.versionHistory[0]).toMatchObject({
      id: entryId,
      code: baseCode,
      timestamp: diagram.updatedAt,
      label: "Renamed",
      starred: true,
    });
    expect(patched.versionHistory[0].authorId).toBeUndefined();

    // Provenance/array fields in the patch, malformed shapes and overlong labels are exact 400s.
    const invalidPatches: Array<Record<string, unknown>> = [
      { id: entryId, code: "forged" },
      { id: entryId, timestamp: "1999-01-01T00:00:00.000Z" },
      { id: entryId, authorId: "victim" },
      { id: entryId },
      { id: "bad/id", starred: true },
      { id: entryId, label: "x".repeat(257) },
      { id: entryId, starred: "yes" },
      [] as unknown as Record<string, unknown>,
    ];
    for (const historyPatch of invalidPatches) {
      await resetRateLimitBuckets();
      const res = await api.put(diagramUrl(diagram.id), { data: { historyPatch } });
      const body = await res.text();
      expect(
        res.status(),
        `invalid patch ${JSON.stringify(historyPatch)} -> ${res.status()} ${body.slice(0, 200)}`,
      ).toBe(400);
    }

    const unknown = await api.put(diagramUrl(diagram.id), {
      data: { historyPatch: { id: "does-not-exist", starred: true } },
    });
    const unknownBody = await unknown.text();
    expect(unknown.status(), `unknown history id -> ${unknown.status()}`).toBe(404);
    expect(unknownBody).toContain("History entry not found");

    // Concurrent label + star patches both survive the shared lock.
    const [labelRes, starRes] = await Promise.all([
      api.put(diagramUrl(diagram.id), { data: { historyPatch: { id: entryId, label: "Both" } } }),
      api.put(diagramUrl(diagram.id), { data: { historyPatch: { id: entryId, starred: false } } }),
    ]);
    expect(labelRes.status(), "concurrent label").toBe(200);
    expect(starRes.status(), "concurrent star").toBe(200);
    const merged = (await (await api.get(diagramUrl(diagram.id))).json()) as {
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(merged.versionHistory[0]).toMatchObject({ id: entryId, label: "Both", starred: false });

    // A stale expectedCode rejects the whole command and leaves history/audit untouched.
    const auditBefore = (await auditRowsFor(diagram.id)).length;
    const currentCode = String((await (await api.get(diagramUrl(diagram.id))).json()).code);
    const stale = await api.put(diagramUrl(diagram.id), {
      data: {
        expectedCode: baseCode,
        historyPatch: { id: entryId, label: "Stale" },
      },
    });
    expect(stale.status(), `stale expectedCode -> ${stale.status()}`).toBe(409);
    const afterStale = (await (await api.get(diagramUrl(diagram.id))).json()) as {
      code: string;
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(afterStale.code).toBe(currentCode);
    expect(afterStale.versionHistory[0].label).toBe("Both");
    expect((await auditRowsFor(diagram.id)).length, "denied patch audited").toBe(auditBefore);
  });

  test("history retention counts serialized UTF-8 bytes on every write", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const baseCode = "flowchart TD\n  A --> B";

    // A trusted legacy array over the entry cap is bounded by a metadata PUT, evicting oldest.
    const capped = await createDiagram(api, uniqueName("in17-cap"), { code: baseCode });
    trackDiagram(ctx, capped.id);
    const many = Array.from({ length: 150 }, (_, index) => ({
      id: `h${index}`,
      code: `code-${index}`,
      timestamp: "2020-01-01T00:00:00.000Z",
      label: `H${index}`,
      starred: index % 10 === 0,
    }));
    writeDiagramFixture({ ...capped, versionHistory: many });

    // Patching an entry that retention would evict is a 400 with no write.
    const evicted = await api.put(diagramUrl(capped.id), {
      data: { historyPatch: { id: "h149", label: "lost" } },
    });
    expect(evicted.status(), `evicted patch -> ${evicted.status()}`).toBe(400);
    expect(
      (readDiagramFixture(capped.id)?.versionHistory as unknown[] | undefined)?.length,
      "evicted patch wrote",
    ).toBe(150);

    const trimmed = await api.put(diagramUrl(capped.id), {
      data: { name: uniqueName("in17-cap") },
    });
    const trimmedBody = await trimmed.text();
    expect(trimmed.status(), `metadata trim -> ${trimmed.status()}`).toBe(200);
    const trimmedDoc = JSON.parse(trimmedBody) as {
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(trimmedDoc.versionHistory).toHaveLength(100);
    expect(trimmedDoc.versionHistory[0].id).toBe("h0");
    expect(trimmedDoc.versionHistory[99].id).toBe("h99");
    expect(
      (readDiagramFixture(capped.id)?.versionHistory as unknown[] | undefined)?.length,
      "trimmed history on disk",
    ).toBe(100);

    const diskBeforeCode = readDiagramFixture<{
      code: string;
      updatedAt: string;
      versionHistory: Array<Record<string, unknown>>;
    }>(capped.id)!;
    const changed = await api.put(diagramUrl(capped.id), {
      data: { code: `${baseCode}\n  %% changed` },
    });
    const changedBody = await changed.text();
    expect(changed.status(), `changed code -> ${changed.status()}`).toBe(200);
    const changedDoc = JSON.parse(changedBody) as {
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(changedDoc.versionHistory).toHaveLength(100);
    expect(changedDoc.versionHistory[0].code).toBe(diskBeforeCode.code);
    expect(changedDoc.versionHistory[0].timestamp).toBe(diskBeforeCode.updatedAt);
    expect(typeof changedDoc.versionHistory[0].id).toBe("string");
    expect(changedDoc.versionHistory[1].id).toBe("h0");

    // UTF-8 byte accounting (not UTF-16 length) evicts from the oldest end on metadata writes.
    // Five ~430 KiB multibyte snapshots exceed 2 MiB of encoded bytes but only ~1 MiB of UTF-16
    // units, so a JS-length implementation would keep one entry too many.
    const emojiBase = await createDiagram(api, uniqueName("in17-bytes"));
    trackDiagram(ctx, emojiBase.id);
    writeDiagramFixture({
      ...emojiBase,
      versionHistory: Array.from({ length: 5 }, (_, index) => ({
        id: `e${index}`,
        code: "😀".repeat(107_500),
        timestamp: "2020-01-01T00:00:00.000Z",
        label: `E${index}`,
        starred: false,
      })),
    });
    const emojiTrim = await api.put(diagramUrl(emojiBase.id), {
      data: { name: uniqueName("in17-bytes") },
    });
    const emojiBody = await emojiTrim.text();
    expect(
      emojiTrim.status(),
      `byte trim -> ${emojiTrim.status()} ${emojiBody.slice(0, 200)}`,
    ).toBe(200);
    const emojiDoc = JSON.parse(emojiBody) as { versionHistory: Array<Record<string, unknown>> };
    expect(emojiDoc.versionHistory).toHaveLength(4);
    expect(Buffer.byteLength(JSON.stringify(emojiDoc.versionHistory), "utf8")).toBeLessThanOrEqual(
      2_097_152,
    );
    expect(
      Buffer.byteLength(
        String(JSON.stringify(readDiagramFixture(emojiBase.id)?.versionHistory)),
        "utf8",
      ),
    ).toBeLessThanOrEqual(2_097_152);

    // A history over 1 MiB still accepts a tiny metadata patch on a retained entry.
    const tinyPatch = await api.put(diagramUrl(emojiBase.id), {
      data: { historyPatch: { id: "e0", label: "Kept" } },
    });
    expect(tinyPatch.status(), `tiny patch on large history -> ${tinyPatch.status()}`).toBe(200);
    expect((await tinyPatch.json()).versionHistory[0]).toMatchObject({ id: "e0", label: "Kept" });

    // The decoded snapshot-code cap is exactly 512 KiB; one byte over is invalid stored state.
    const codeBase = await createDiagram(api, uniqueName("in17-code"));
    trackDiagram(ctx, codeBase.id);
    const bigCode = "x".repeat(524_288);
    writeDiagramFixture({
      ...codeBase,
      versionHistory: [
        {
          id: "big",
          code: bigCode,
          timestamp: "2020-01-01T00:00:00.000Z",
          label: "Big",
          starred: false,
        },
      ],
    });
    const fits = await api.put(diagramUrl(codeBase.id), {
      data: { historyPatch: { id: "big", label: "Bigger" } },
    });
    expect(fits.status(), `512 KiB snapshot -> ${fits.status()}`).toBe(200);
    expect((await fits.json()).versionHistory[0].code.length).toBe(524_288);

    writeDiagramFixture({
      ...codeBase,
      versionHistory: [
        {
          id: "big",
          code: "x".repeat(524_289),
          timestamp: "2020-01-01T00:00:00.000Z",
          label: "Big",
          starred: false,
        },
      ],
    });
    const corruptFile = path.join(dataDir(), `${codeBase.id}.json`);
    const corruptBefore = fs.readFileSync(corruptFile, "utf-8");
    expect((await api.get(diagramUrl(codeBase.id))).status(), "over-limit stored code").toBe(503);
    const corruptPatch = await api.put(diagramUrl(codeBase.id), {
      data: { historyPatch: { id: "big", label: "No" } },
    });
    expect(corruptPatch.status(), `patch over-limit stored code -> ${corruptPatch.status()}`).toBe(
      503,
    );
    expect(fs.readFileSync(corruptFile, "utf-8")).toBe(corruptBefore);

    // A final record over 4 MiB is a 413 and never trims the comments that caused it.
    const recordBase = await createDiagram(api, uniqueName("in17-record"));
    trackDiagram(ctx, recordBase.id);
    writeDiagramFixture({
      ...recordBase,
      comments: [
        {
          id: "big-comment",
          anchor: { type: "canvas", position: { x: 0, y: 0 } },
          messages: [
            {
              id: "big-message",
              content: "x".repeat(4_300_000),
              authorId: owner.userId,
              timestamp: "2020-01-01T00:00:00.000Z",
            },
          ],
          resolved: false,
          starred: false,
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        },
      ],
    });
    const recordFile = path.join(dataDir(), `${recordBase.id}.json`);
    const recordBefore = fs.readFileSync(recordFile, "utf-8");
    const overflow = await api.put(diagramUrl(recordBase.id), {
      data: { code: `${recordBase.code}\n  %% overflow` },
    });
    expect(overflow.status(), `4 MiB record -> ${overflow.status()}`).toBe(413);
    expect(fs.readFileSync(recordFile, "utf-8")).toBe(recordBefore);
  });

  test("legacy oversized history is repaired by a metadata PUT", async ({ playwright }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in17-repair"));
    trackDiagram(ctx, diagram.id);

    // ~2.4 MiB of valid, server-shaped snapshots (above the 2 MiB publication bound, and both
    // journal images still have to fit #255's sealed-plan limit).
    const many = Array.from({ length: 100 }, (_, index) => ({
      id: `r${index}`,
      code: "😀".repeat(6000),
      timestamp: "2020-01-01T00:00:00.000Z",
      label: `R${index}`,
      starred: index % 25 === 0,
    }));
    writeDiagramFixture({ ...diagram, versionHistory: many });
    expect(Buffer.byteLength(JSON.stringify(many), "utf8")).toBeGreaterThan(2_097_152);
    const auditBefore = (await auditRowsFor(diagram.id)).length;

    // No client history: the server retains only a legal newest-first prefix and audits once.
    const res = await api.put(diagramUrl(diagram.id), {
      data: { name: uniqueName("in17-repair") },
    });
    const body = await res.text();
    expect(res.status(), `legacy repair -> ${res.status()} ${body.slice(0, 200)}`).toBe(200);
    const repaired = JSON.parse(body) as { versionHistory: Array<Record<string, unknown>> };
    expect(repaired.versionHistory.length).toBeLessThan(100);
    expect(Buffer.byteLength(JSON.stringify(repaired.versionHistory), "utf8")).toBeLessThanOrEqual(
      2_097_152,
    );
    expect(repaired.versionHistory[0].id).toBe("r0");
    for (const entry of repaired.versionHistory) {
      expect(entry).toEqual(many[Number(String(entry.id).slice(1))]);
    }
    const disk = readDiagramFixture<{ versionHistory: Array<Record<string, unknown>> }>(
      diagram.id,
    )!;
    expect(disk.versionHistory).toEqual(repaired.versionHistory);
    const fetched = (await (await api.get(diagramUrl(diagram.id))).json()) as {
      versionHistory: Array<Record<string, unknown>>;
    };
    expect(fetched.versionHistory).toEqual(repaired.versionHistory);
    expect((await auditRowsFor(diagram.id)).length, "repair success audit").toBe(auditBefore + 1);
  });

  test("IN-18: comment length boundaries", async ({ playwright }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in18"));
    trackDiagram(ctx, diagram.id);

    const post = async (content: string) => {
      const res = await api.post(commentsUrl(diagram.id), { data: { content } });
      const body = await res.text();
      return { status: res.status(), body };
    };
    expect((await post("   ")).status, "empty trimmed comment accepted").toBe(400);
    expect((await post("x")).status, "1-char comment rejected").toBe(201);
    expect((await post("x".repeat(4000))).status, "4000-char comment rejected").toBe(201);
    const over = await post("x".repeat(4001));
    expect(over.status, `4001-char comment -> ${over.status} ${over.body.slice(0, 200)}`).toBe(400);

    const list = (await (await api.get(commentsUrl(diagram.id))).json()) as Array<{
      id: string;
      messages: unknown[];
    }>;
    expect(list.length, "rejected over-limit comment persisted").toBe(2);
    const target = list[0];

    for (const blank of ["", "   "]) {
      const res = await api.patch(commentsUrl(diagram.id), {
        data: { commentId: target.id, content: blank },
      });
      const body = await res.text();
      expect(res.status(), `PATCH blank -> ${res.status()} ${body}`).toBe(200);
      const patched = JSON.parse(body) as { messages: unknown[] };
      expect(
        patched.messages.length,
        `PATCH content=${JSON.stringify(blank)} appended a message`,
      ).toBe(target.messages.length);
    }

    const rejected = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: target.id, content: "x".repeat(4001) },
    });
    const rejectedBody = await rejected.text();
    expect(
      rejected.status(),
      `PATCH 4001 chars -> ${rejected.status()} ${rejectedBody.slice(0, 200)}`,
    ).toBe(400);
    const disk = readDiagramFixture(diagram.id);
    const stored = (disk?.comments as Array<{ id: string; messages: unknown[] }>).find(
      (comment) => comment.id === target.id,
    );
    expect(stored?.messages.length, "rejected PATCH wrote a message").toBe(target.messages.length);

    const accepted = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: target.id, content: "x".repeat(4000) },
    });
    const acceptedBody = await accepted.text();
    expect(accepted.status(), `PATCH 4000 chars -> ${accepted.status()}`).toBe(200);
    const acceptedDoc = JSON.parse(acceptedBody) as { messages: Array<Record<string, unknown>> };
    expect(acceptedDoc.messages.length).toBe(target.messages.length + 1);
    expect(acceptedDoc.messages.at(-1)?.authorId).toBe(owner.userId);
  });

  test("IN-19: supplied anchors must be structurally valid and finite", async ({ playwright }) => {
    await resetRateLimitBuckets();
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in19"), {
      code: "sequenceDiagram\n  Alice->>Bob: ping\n  Alice->>Bob: ping",
    });
    trackDiagram(ctx, diagram.id);

    const filePath = path.join(dataDir(), `${diagram.id}.json`);
    const bytesBefore = fs.readFileSync(filePath, "utf-8");
    const auditsBefore = await dbCount("auditLogs", { actorId: owner.userId });

    // Every malformed supplied anchor is a 400 with no write and no success audit. 1e999 must be
    // sent as raw bytes: JSON.stringify(Infinity) would silently become null.
    const malformed: Array<{ label: string; anchor: unknown }> = [
      { label: "finite overflow", anchor: { type: "canvas", position: { x: 1_000_000.01, y: 0 } } },
      {
        label: "finite underflow",
        anchor: { type: "canvas", position: { x: 0, y: -1_000_000.01 } },
      },
      { label: "string coordinate", anchor: { type: "canvas", position: { x: "0.1", y: 0 } } },
      { label: "null coordinate", anchor: { type: "canvas", position: { x: null, y: 0 } } },
      { label: "missing coordinate", anchor: { type: "canvas", position: { x: 0.1 } } },
      { label: "array position", anchor: { type: "canvas", position: [0, 0] } },
      { label: "missing position", anchor: { type: "canvas" } },
      { label: "null anchor", anchor: null },
      { label: "array anchor", anchor: [1, 2, 3] },
      { label: "string anchor", anchor: "canvas" },
      { label: "unknown type", anchor: { type: "other", shapeId: "n1" } },
      { label: "shape without id", anchor: { type: "shape" } },
      { label: "shape empty id", anchor: { type: "shape", shapeId: "" } },
      {
        label: "shape fallback overflow",
        anchor: { type: "shape", shapeId: "n1", fallbackPos: { x: 1_000_000.01, y: 0 } },
      },
      {
        label: "shape fallback array",
        anchor: { type: "shape", shapeId: "n1", fallbackPos: [1, 2] },
      },
      {
        label: "sequence missing occurrence",
        anchor: {
          type: "shape",
          shapeId: "n1",
          sequenceMessage: { sender: "A", receiver: "B", operator: "->>", label: "x" },
        },
      },
      {
        label: "sequence negative occurrence",
        anchor: {
          type: "shape",
          shapeId: "n1",
          sequenceMessage: {
            sender: "A",
            receiver: "B",
            operator: "->>",
            label: "x",
            occurrence: -1,
          },
        },
      },
      {
        label: "sequence fractional occurrence",
        anchor: {
          type: "shape",
          shapeId: "n1",
          sequenceMessage: {
            sender: "A",
            receiver: "B",
            operator: "->>",
            label: "x",
            occurrence: 1.5,
          },
        },
      },
      {
        label: "sequence unsafe occurrence",
        anchor: {
          type: "shape",
          shapeId: "n1",
          sequenceMessage: {
            sender: "A",
            receiver: "B",
            operator: "->>",
            label: "x",
            occurrence: 9_007_199_254_740_992,
          },
        },
      },
      {
        label: "sequence missing label",
        anchor: {
          type: "shape",
          shapeId: "n1",
          sequenceMessage: { sender: "A", receiver: "B", operator: "->>", occurrence: 0 },
        },
      },
    ];

    for (const probe of malformed) {
      const res = await api.post(commentsUrl(diagram.id), {
        data: { content: "invalid", anchor: probe.anchor },
      });
      const body = await res.text();
      expect(res.status(), `${probe.label} -> ${res.status()} ${body.slice(0, 200)}`).toBe(400);
      expect(body, `${probe.label} body`).toBe(JSON.stringify({ error: "Invalid anchor" }));
    }

    for (const rawBody of [
      '{"content":"huge","anchor":{"type":"canvas","position":{"x":1e999,"y":-1e999}}}',
      '{"content":"huge","anchor":{"type":"shape","shapeId":"n1","fallbackPos":{"x":1e999,"y":1e999}}}',
      '{"content":"nonfinite","anchor":{"type":"shape","shapeId":"n1","sequenceMessage":{"sender":"A","receiver":"B","operator":"->>","label":"x","occurrence":1e999}}}',
    ]) {
      const res = await raw(api, "POST", commentsUrl(diagram.id), rawBody);
      const body = await res.text();
      expect(res.status(), `raw anchor -> ${res.status()} ${body.slice(0, 200)}`).toBe(400);
      expect(body, "raw anchor body").toBe(JSON.stringify({ error: "Invalid anchor" }));
    }

    expect(fs.readFileSync(filePath, "utf-8"), "a rejected anchor rewrote the diagram").toBe(
      bytesBefore,
    );
    expect(
      (readDiagramFixture(diagram.id)?.comments as unknown[] | undefined)?.length ?? 0,
      "a rejected anchor persisted a comment",
    ).toBe(0);
    expect(
      await dbCount("auditLogs", { actorId: owner.userId }),
      "a rejected anchor wrote a success audit",
    ).toBe(auditsBefore);

    // Supplied valid coordinates are preserved exactly, including negative, fractional, zero and
    // both inclusive boundaries. Only supported anchor keys survive.
    const canvasControls: Array<{ label: string; x: number; y: number }> = [
      { label: "zero", x: 0, y: 0 },
      { label: "negative fractional", x: -1.5, y: 2.25 },
      { label: "positive boundary", x: 1_000_000, y: 1_000_000 },
      { label: "negative boundary", x: -1_000_000, y: -1_000_000 },
    ];
    for (const control of canvasControls) {
      const res = await api.post(commentsUrl(diagram.id), {
        data: {
          content: control.label,
          anchor: { type: "canvas", position: { x: control.x, y: control.y } },
        },
      });
      const body = await res.text();
      expect(res.status(), `${control.label} canvas -> ${res.status()} ${body.slice(0, 200)}`).toBe(
        201,
      );
      const comment = JSON.parse(body) as {
        anchor: Record<string, unknown> & { position: { x: number; y: number } };
      };
      expect(comment.anchor).toEqual({
        type: "canvas",
        position: { x: control.x, y: control.y },
      });
      expect(Object.keys(comment.anchor).sort()).toEqual(["position", "type"]);
    }

    const omitted = await api.post(commentsUrl(diagram.id), { data: { content: "omitted" } });
    expect(omitted.status(), `omitted anchor -> ${await omitted.text()}`).toBe(201);
    const omittedComment = (await omitted.json()) as {
      anchor: { type: string; position: { x: number; y: number } };
    };
    expect(omittedComment.anchor).toEqual({ type: "canvas", position: { x: 0.5, y: 0.5 } });

    // A shape anchor projects only the supported keys and keeps empty labels and occurrence 0/2.
    for (const occurrence of [0, 2]) {
      const res = await api.post(commentsUrl(diagram.id), {
        data: {
          content: `shape-${occurrence}`,
          anchor: {
            type: "shape",
            shapeId: "node-1",
            fallbackPos: { x: -2.5, y: 1_000_000 },
            sequenceMessage: {
              sender: "Alice",
              receiver: "Bob",
              operator: "->>",
              label: "",
              occurrence,
            },
            unrelated: { forged: true },
          },
        },
      });
      const body = await res.text();
      expect(res.status(), `shape occurrence ${occurrence} -> ${res.status()} ${body}`).toBe(201);
      const comment = JSON.parse(body) as { anchor: Record<string, unknown> };
      expect(comment.anchor).toEqual({
        type: "shape",
        shapeId: "node-1",
        fallbackPos: { x: -2.5, y: 1_000_000 },
        sequenceMessage: {
          sender: "Alice",
          receiver: "Bob",
          operator: "->>",
          label: "",
          occurrence,
        },
      });
      expect(Object.keys(comment.anchor).sort()).toEqual([
        "fallbackPos",
        "sequenceMessage",
        "shapeId",
        "type",
      ]);
    }

    // Real first/repeated-message controls: the legacy SEQ_MSG_n derivation is zero-based and the
    // exact target/signature survives reload.
    const legacyFirst = await api.post(commentsUrl(diagram.id), {
      data: { content: "first", anchor: { type: "shape", shapeId: "SEQ_MSG_0" } },
    });
    const legacySecond = await api.post(commentsUrl(diagram.id), {
      data: { content: "second", anchor: { type: "shape", shapeId: "SEQ_MSG_1" } },
    });
    expect(legacyFirst.status(), `legacy first -> ${await legacyFirst.text()}`).toBe(201);
    expect(legacySecond.status(), `legacy second -> ${await legacySecond.text()}`).toBe(201);
    const firstAnchor = ((await legacyFirst.json()) as { anchor: Record<string, unknown> }).anchor;
    const secondAnchor = ((await legacySecond.json()) as { anchor: Record<string, unknown> })
      .anchor;
    const expectedSignature = {
      sender: "Alice",
      receiver: "Bob",
      operator: "->>",
      label: "ping",
    };
    expect(firstAnchor.sequenceMessage).toEqual({ ...expectedSignature, occurrence: 0 });
    expect(secondAnchor.sequenceMessage).toEqual({ ...expectedSignature, occurrence: 1 });

    const reloaded = (await (await api.get(diagramUrl(diagram.id))).json()) as {
      comments: Array<{ anchor: Record<string, unknown> }>;
    };
    expect(reloaded.comments[0].anchor).toEqual({
      type: "canvas",
      position: { x: 0, y: 0 },
    });
    expect(reloaded.comments.at(-2)?.anchor.sequenceMessage).toEqual({
      ...expectedSignature,
      occurrence: 0,
    });
    expect(reloaded.comments.at(-1)?.anchor.sequenceMessage).toEqual({
      ...expectedSignature,
      occurrence: 1,
    });
  });

  test("IN-20: PATCH of an absent thread must not succeed or audit", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("in20"), {
      code: "sequenceDiagram\n  Alice->>Bob: ping",
    });
    trackDiagram(ctx, diagram.id);
    const first = await api.post(commentsUrl(diagram.id), {
      data: { content: "first", anchor: { type: "shape", shapeId: "SEQ_MSG_0" } },
    });
    const second = await api.post(commentsUrl(diagram.id), {
      data: { content: "second", anchor: { type: "canvas", position: { x: -2.5, y: 3 } } },
    });
    const firstComment = (await first.json()) as {
      id: string;
      anchor: Record<string, unknown>;
    };
    const secondComment = (await second.json()) as {
      id: string;
      anchor: Record<string, unknown>;
    };
    const filePath = path.join(dataDir(), `${diagram.id}.json`);
    const before = readDiagramFixture(diagram.id);
    const bytesBefore = fs.readFileSync(filePath, "utf-8");
    const absent = `absent-${randomUUID()}`;

    const res = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: absent, resolved: true, starred: true, content: "ghost" },
    });
    const body = await res.text();
    expect(res.status(), `PATCH ${absent} -> ${res.status()} ${body.slice(0, 200)}`).toBe(404);
    expect(body, "absent-thread 404 body").toBe(JSON.stringify({ error: "Comment not found" }));
    expect(res.headers()["x-livemaid-workspace-denied"]).toBeUndefined();

    expect(await auditRowsFor(absent), "absent-thread PATCH wrote a success audit").toEqual([]);
    const after = readDiagramFixture(diagram.id);
    expect(after?.updatedAt, "absent-thread PATCH mutated the diagram timestamp").toBe(
      before?.updatedAt,
    );
    expect(fs.readFileSync(filePath, "utf-8"), "absent-thread PATCH rewrote the diagram").toBe(
      bytesBefore,
    );
    const threads = (after?.comments as Array<Record<string, unknown>>) ?? [];
    expect(threads.length, "absent-thread PATCH changed the comment count").toBe(2);
    expect(threads.find((thread) => thread.id === secondComment.id)).toEqual(
      (before?.comments as Array<Record<string, unknown>>).find(
        (thread) => thread.id === secondComment.id,
      ),
    );
    expect(threads.find((thread) => thread.id === firstComment.id)).toEqual(
      (before?.comments as Array<Record<string, unknown>>).find(
        (thread) => thread.id === firstComment.id,
      ),
    );

    // Missing, empty and wrong-type comment ids are malformed requests, not 404s.
    for (const data of [
      { resolved: true },
      { commentId: "", resolved: true },
      { commentId: 123, resolved: true },
      { commentId: null, resolved: true },
      { commentId: [], resolved: true },
    ]) {
      const bad = await api.patch(commentsUrl(diagram.id), { data });
      expect(bad.status(), `PATCH commentId=${JSON.stringify(data)}`).toBe(400);
    }
    expect(fs.readFileSync(filePath, "utf-8"), "malformed commentId rewrote the diagram").toBe(
      bytesBefore,
    );

    // Existing-thread reply/resolve/star/combined controls preserve the anchor and sibling.
    const reply = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: firstComment.id, content: "reply" },
    });
    expect(reply.status(), `reply -> ${await reply.text()}`).toBe(200);
    const resolved = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: firstComment.id, resolved: true },
    });
    expect(resolved.status(), `resolve -> ${await resolved.text()}`).toBe(200);
    const starred = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: firstComment.id, starred: true },
    });
    expect(starred.status(), `star -> ${await starred.text()}`).toBe(200);
    const combined = await api.patch(commentsUrl(diagram.id), {
      data: { commentId: secondComment.id, content: "combined", resolved: true, starred: true },
    });
    const combinedBody = await combined.text();
    expect(combined.status(), `combined -> ${combined.status()} ${combinedBody}`).toBe(200);

    const finalDoc = readDiagramFixture<{
      comments: Array<{
        id: string;
        anchor: Record<string, unknown>;
        messages: Array<Record<string, unknown>>;
        resolved: boolean;
        starred: boolean;
      }>;
    }>(diagram.id)!;
    const finalFirst = finalDoc.comments.find((thread) => thread.id === firstComment.id)!;
    const finalSecond = finalDoc.comments.find((thread) => thread.id === secondComment.id)!;
    expect(finalFirst.anchor).toEqual(firstComment.anchor);
    expect(finalFirst.messages.map((message) => message.content)).toEqual(["first", "reply"]);
    expect(finalFirst.resolved).toBe(true);
    expect(finalFirst.starred).toBe(true);
    expect(finalSecond.anchor).toEqual(secondComment.anchor);
    expect(finalSecond.messages.map((message) => message.content)).toEqual(["second", "combined"]);
    expect(finalSecond.resolved).toBe(true);
    expect(finalSecond.starred).toBe(true);
    const updateAudits = (await auditRowsFor(firstComment.id)).filter(
      (row) => row.action === "comment.update",
    );
    expect(updateAudits.length, "existing-thread PATCH success audits").toBe(3);
  });

  test("IN-21: absent/null/empty/non-string folder refs have an explicit contract", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const parent = await createFolder(api, uniqueName("in21-parent"));
    trackFolder(ctx, parent.id);
    const child = await createFolder(api, uniqueName("in21-child"), parent.id);
    trackFolder(ctx, child.id);
    const diagram = await createDiagram(api, uniqueName("in21-diagram"), {
      folderId: parent.id,
    });
    trackDiagram(ctx, diagram.id);

    const diagramFile = path.join(dataDir(), `${diagram.id}.json`);
    const folderFile = path.join(dataDir(), "folders", `${child.id}.json`);
    const diagramBytesBefore = fs.readFileSync(diagramFile, "utf-8");
    const folderBytesBefore = fs.readFileSync(folderFile, "utf-8");
    const diagramInventory = new Set(listDiagramFixtureIds());
    const folderInventory = new Set(fs.readdirSync(path.join(dataDir(), "folders")));
    const auditsBefore = await dbCount("auditLogs", { actorId: owner.userId });

    // Every malformed reference is a 400 even when the body also carries a valid field, and it
    // never detaches or creates anything.
    const invalidRefs: unknown[] = [
      123,
      true,
      false,
      0,
      {},
      [],
      "",
      " ",
      " padded",
      "padded ",
      "../escape",
      "a/b",
      "a b",
      "a.b",
      "é",
      "a".repeat(251),
    ];
    for (const reference of invalidRefs) {
      const diagramPut = await api.put(diagramUrl(diagram.id), {
        data: { name: uniqueName("in21-invalid-name"), folderId: reference },
      });
      expect(
        diagramPut.status(),
        `PUT diagram folderId=${JSON.stringify(reference)} -> ${await diagramPut.text()}`,
      ).toBe(400);
      const folderPut = await api.put(folderUrl(child.id), {
        data: { name: uniqueName("in21-invalid-folder-name"), parentId: reference },
      });
      expect(
        folderPut.status(),
        `PUT folder parentId=${JSON.stringify(reference)} -> ${await folderPut.text()}`,
      ).toBe(400);
      const diagramPost = await api.post("/api/diagrams", {
        data: { name: uniqueName("in21-invalid-create"), folderId: reference },
      });
      expect(
        diagramPost.status(),
        `POST diagram folderId=${JSON.stringify(reference)} -> ${await diagramPost.text()}`,
      ).toBe(400);
      const folderPost = await api.post("/api/folders", {
        data: { name: uniqueName("in21-invalid-create-folder"), parentId: reference },
      });
      expect(
        folderPost.status(),
        `POST folder parentId=${JSON.stringify(reference)} -> ${await folderPost.text()}`,
      ).toBe(400);
    }

    expect(fs.readFileSync(diagramFile, "utf-8"), "a rejected reference changed the diagram").toBe(
      diagramBytesBefore,
    );
    expect(fs.readFileSync(folderFile, "utf-8"), "a rejected reference changed the folder").toBe(
      folderBytesBefore,
    );
    expect(new Set(listDiagramFixtureIds()), "a rejected reference created a diagram").toEqual(
      diagramInventory,
    );
    expect(
      new Set(fs.readdirSync(path.join(dataDir(), "folders"))),
      "a rejected reference created a folder",
    ).toEqual(folderInventory);
    expect(
      await dbCount("auditLogs", { actorId: owner.userId }),
      "a rejected reference wrote a success audit",
    ).toBe(auditsBefore);
    expect(readDiagramFixture(diagram.id)?.folderId, "a rejected value detached the diagram").toBe(
      parent.id,
    );
    expect(readFolderFixture(child.id)?.parentId, "a rejected value detached the folder").toBe(
      parent.id,
    );

    // A well-formed but absent reference is the concealed 404 on all four routes.
    const absent = `absent-${randomUUID()}`;
    const missingProbes = [
      {
        label: "PUT diagram",
        res: await api.put(diagramUrl(diagram.id), { data: { folderId: absent } }),
      },
      {
        label: "PUT folder",
        res: await api.put(folderUrl(child.id), { data: { parentId: absent } }),
      },
      {
        label: "POST diagram",
        res: await api.post("/api/diagrams", {
          data: { name: uniqueName("in21-absent"), folderId: absent },
        }),
      },
      {
        label: "POST folder",
        res: await api.post("/api/folders", {
          data: { name: uniqueName("in21-absent-folder"), parentId: absent },
        }),
      },
    ];
    for (const probe of missingProbes) {
      const body = await probe.res.text();
      expect(probe.res.status(), `${probe.label} absent -> ${probe.res.status()} ${body}`).toBe(
        404,
      );
      expect(body, `${probe.label} absent body`).toBe(
        JSON.stringify({ error: "Folder not found" }),
      );
      expect(probe.res.headers()["x-livemaid-workspace-denied"]).toBeUndefined();
    }
    expect(fs.readFileSync(diagramFile, "utf-8"), "an absent reference changed the diagram").toBe(
      diagramBytesBefore,
    );
    expect(fs.readFileSync(folderFile, "utf-8"), "an absent reference changed the folder").toBe(
      folderBytesBefore,
    );

    // Omission preserves, null selects root, and a live reference moves on PUT.
    const omittedDiagram = await api.put(diagramUrl(diagram.id), {
      data: { name: uniqueName("in21-renamed") },
    });
    expect(omittedDiagram.status(), `omitted diagram -> ${await omittedDiagram.text()}`).toBe(200);
    expect(readDiagramFixture(diagram.id)?.folderId, "omitted folderId detached").toBe(parent.id);
    const nullDiagram = await api.put(diagramUrl(diagram.id), { data: { folderId: null } });
    expect(nullDiagram.status(), `null diagram -> ${await nullDiagram.text()}`).toBe(200);
    expect(
      readDiagramFixture(diagram.id)?.folderId,
      "explicit null did not select root",
    ).toBeNull();
    const ownDiagramMove = await api.put(diagramUrl(diagram.id), {
      data: { folderId: parent.id },
    });
    expect(ownDiagramMove.status(), `own diagram move -> ${await ownDiagramMove.text()}`).toBe(200);
    expect(readDiagramFixture(diagram.id)?.folderId, "own move failed").toBe(parent.id);

    const omittedFolder = await api.put(folderUrl(child.id), {
      data: { name: uniqueName("in21-child-renamed") },
    });
    expect(omittedFolder.status(), `omitted folder -> ${await omittedFolder.text()}`).toBe(200);
    expect(readFolderFixture(child.id)?.parentId, "omitted parentId detached").toBe(parent.id);
    const nullFolder = await api.put(folderUrl(child.id), { data: { parentId: null } });
    expect(nullFolder.status(), `null folder -> ${await nullFolder.text()}`).toBe(200);
    expect(readFolderFixture(child.id)?.parentId, "explicit null did not select root").toBeNull();
    const ownFolderMove = await api.put(folderUrl(child.id), { data: { parentId: parent.id } });
    expect(ownFolderMove.status(), `own folder move -> ${await ownFolderMove.text()}`).toBe(200);
    expect(readFolderFixture(child.id)?.parentId, "own folder move failed").toBe(parent.id);

    // POST omission/null default to root; an own reference is accepted.
    for (const [label, folderId, expected] of [
      ["omitted diagram", undefined, null],
      ["null diagram", null, null],
      ["own diagram", parent.id, parent.id],
    ] as const) {
      const res = await api.post("/api/diagrams", {
        data: { name: uniqueName("in21-post"), folderId },
      });
      const body = await res.text();
      expect(res.status(), `${label} POST -> ${res.status()} ${body}`).toBe(201);
      const created = JSON.parse(body) as { id: string; folderId: string | null };
      trackDiagram(ctx, created.id);
      expect(created.folderId, `${label} folderId`).toBe(expected);
    }
    for (const [label, parentId, expected] of [
      ["omitted folder", undefined, null],
      ["null folder", null, null],
      ["own folder", parent.id, parent.id],
    ] as const) {
      const res = await api.post("/api/folders", {
        data: { name: uniqueName("in21-post-folder"), parentId },
      });
      const body = await res.text();
      expect(res.status(), `${label} POST -> ${res.status()} ${body}`).toBe(201);
      const created = JSON.parse(body) as { id: string; parentId: string | null };
      trackFolder(ctx, created.id);
      expect(created.parentId, `${label} parentId`).toBe(expected);
    }
  });

  test("bodyless deletes accept empty bodies and refuse nonempty ones", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const peer = await seed(ctx, { role: "member", workspaceId: owner.workspaceId });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("delete-body"));
    trackDiagram(ctx, diagram.id);
    const folder = await createFolder(api, uniqueName("delete-body-folder"));
    trackFolder(ctx, folder.id);
    const membership = await findMembership(peer.userId, owner.workspaceId);
    expect(membership, "peer membership fixture").toBeTruthy();
    const memberId = String(membership!._id);

    const deleteWithBody = (url: string, body: string) =>
      api.fetch(url, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        data: Buffer.from(body, "utf-8"),
      });

    const before = diagramBytes(diagram.id);
    const auditsBefore = (await auditRowsFor(diagram.id)).length;
    const withBody = await deleteWithBody(diagramUrl(diagram.id), '{"reason":"x"}');
    expect(withBody.status(), `diagram DELETE body -> ${withBody.status()}`).toBe(400);
    expect(diagramBytes(diagram.id), "refused DELETE body changed bytes").toBe(before);
    expect((await auditRowsFor(diagram.id)).length, "refused diagram DELETE audited").toBe(
      auditsBefore,
    );

    const folderBefore = folderBytes(folder.id);
    const folderBody = await deleteWithBody(folderUrl(folder.id), '{"reason":"x"}');
    expect(folderBody.status(), `folder DELETE body -> ${folderBody.status()}`).toBe(400);
    expect(folderBytes(folder.id), "refused folder DELETE body changed bytes").toBe(folderBefore);

    const memberBody = await deleteWithBody(
      `/api/workspace/${owner.workspaceId}/members/${memberId}`,
      '{"role":"admin"}',
    );
    expect(memberBody.status(), `member DELETE body -> ${memberBody.status()}`).toBe(400);
    expect(
      await findMembership(peer.userId, owner.workspaceId),
      "refused member DELETE removed the membership",
    ).toBeTruthy();

    // Positive controls: a genuinely bodyless delete (and an empty JSON object) still works.
    const emptyObject = await deleteWithBody(diagramUrl(diagram.id), "{}");
    expect(emptyObject.status(), `diagram DELETE {} -> ${emptyObject.status()}`).toBe(204);
    expect(readDiagramFixture<{ deletedAt: string | null }>(diagram.id)?.deletedAt).toBeTruthy();

    const bodylessFolder = await api.delete(folderUrl(folder.id));
    expect(bodylessFolder.status(), `bodyless folder DELETE -> ${bodylessFolder.status()}`).toBe(
      204,
    );
    expect(readFolderFixture<{ deletedAt: string | null }>(folder.id)?.deletedAt).toBeTruthy();
  });

  test("record growth: a final record over 4 MiB is 413 before publication", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const diagram = await createDiagram(api, uniqueName("record-growth"));
    trackDiagram(ctx, diagram.id);
    writeDiagramFixture({
      ...diagram,
      comments: [
        {
          id: "growth-comment",
          anchor: { type: "canvas", position: { x: 0, y: 0 } },
          messages: [
            {
              id: "growth-message",
              content: "x".repeat(4_300_000),
              authorId: owner.userId,
              timestamp: "2020-01-01T00:00:00.000Z",
            },
          ],
          resolved: false,
          starred: false,
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
        },
      ],
    });
    const filePath = path.join(dataDir(), `${diagram.id}.json`);
    const before = fs.readFileSync(filePath, "utf-8");
    const auditsBefore = (await auditRowsFor(diagram.id)).length;

    const res = await api.put(diagramUrl(diagram.id), {
      data: { name: uniqueName("record-growth-renamed") },
    });
    expect(res.status(), `record growth -> ${res.status()} ${await res.text()}`).toBe(413);
    expect(fs.readFileSync(filePath, "utf-8"), "rejected growth changed the record").toBe(before);
    expect((await auditRowsFor(diagram.id)).length, "rejected growth audited").toBe(auditsBefore);
  });

  test("response byte budgets: lists stay bounded and continue without losing records", async ({
    playwright,
  }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const now = new Date().toISOString();
    const ids: string[] = [];
    for (const [index, size] of [3 * 1024 * 1024, 3 * 1024 * 1024, 1024].entries()) {
      const id = `budget-${randomUUID().slice(0, 8)}`;
      writeDiagramFixture({
        id,
        name: `budget-${index}`,
        code: "x".repeat(size),
        type: "flowchart",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        folderId: null,
        workspaceId: owner.workspaceId,
        createdBy: owner.userId,
        starred: false,
        starredAt: null,
        subPages: [],
        comments: [],
        versionHistory: [],
      });
      ids.push(id);
      trackDiagram(ctx, id);
    }

    const seen = new Set<string>();
    let offset = 0;
    let pages = 0;
    for (;;) {
      const res = await api.get(`/api/diagrams?limit=100&offset=${offset}`);
      const body = await res.text();
      expect(res.status(), `budget page -> ${res.status()} ${body.slice(0, 200)}`).toBe(200);
      expect(
        Buffer.byteLength(body, "utf8"),
        "list response exceeded the byte budget",
      ).toBeLessThanOrEqual(4_259_840);
      const payload = JSON.parse(body) as { items: Array<{ id: string }>; total: number };
      expect(payload.total, "authorized total").toBeGreaterThanOrEqual(ids.length);
      for (const item of payload.items) seen.add(item.id);
      pages += 1;
      const next = res.headers()["x-livemaid-next-offset"];
      if (!next) break;
      expect(Number(next), "next offset did not advance").toBeGreaterThan(offset);
      offset = Number(next);
      expect(pages, "byte-budget paging did not terminate").toBeLessThan(20);
    }
    for (const id of ids) {
      expect(seen.has(id), `record ${id} skipped by the byte budget`).toBe(true);
    }
  });

  test("boundary-sized created code remains saveable with expectedCode", async ({ playwright }) => {
    const owner = await seed(ctx, { role: "admin" });
    const api = await signedApi(playwright, owner);
    ctx.apis.push(api);
    const ordinary = "x".repeat(524_288);
    const create = await api.post("/api/diagrams", {
      data: { name: uniqueName("boundary-code"), type: "flowchart", code: ordinary },
    });
    const createBody = await create.text();
    expect(create.status(), `512 KiB create -> ${create.status()}`).toBe(201);
    const created = JSON.parse(createBody) as { id: string; code: string };
    trackDiagram(ctx, created.id);
    expect(created.code.length).toBe(524_288);

    const changed = "y".repeat(524_288);
    const save = await api.put(diagramUrl(created.id), {
      data: { code: changed, expectedCode: created.code },
    });
    const saveBody = await save.text();
    expect(save.status(), `boundary autosave -> ${save.status()} ${saveBody.slice(0, 200)}`).toBe(
      200,
    );
    const saved = JSON.parse(saveBody) as {
      code: string;
      versionHistory: Array<{ code: string }>;
    };
    expect(saved.code, "newest server code").toBe(changed);
    expect(saved.versionHistory[0]?.code, "the newest snapshot was evicted").toBe(ordinary);

    // An under-body but escaping-boundary code over the encoded cap is a deterministic 400.
    const escaping = '"'.repeat(400_000); // JSON.stringify -> 800,002 bytes
    const rejected = await api.put(diagramUrl(created.id), { data: { code: escaping } });
    expect(
      rejected.status(),
      `escaping-boundary code -> ${rejected.status()} ${await rejected.text()}`,
    ).toBe(400);
  });
});

import { test, expect, type APIRequestContext } from "@playwright/test";
import { ObjectId } from "mongodb";
import {
  auditRowsFor,
  dataDir,
  deleteDiagramFixture,
  readDiagramFixture,
  seedWorkspace,
  setUserActive,
  signSessionToken,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";
import { startStorageRaceCluster } from "../../setup/storage-race-server.mjs";
import { withFsStoreLock } from "../../../src/lib/api/storageFsLock";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";

// Two independent Next servers, one shared isolated DATA_DIR + Mongo database, one canonical
// origin (test gateway). Every request names its worker, so a race is split across two real
// processes that each load their own adapter and contend on the same on-disk lock.
test.describe.configure({ mode: "serial", timeout: 600_000 });

type Cluster = Awaited<ReturnType<typeof startStorageRaceCluster>>;
type Playwright = typeof import("playwright-core");

let cluster: Cluster;
const diagramIds: string[] = [];
const workspaceIds: string[] = [];
const userIds: string[] = [];

async function signedApiAt(
  playwright: Playwright,
  seeded: SeededWorkspace,
): Promise<APIRequestContext> {
  const value = await signSessionToken(seeded, cluster.url);
  const policy = getCookiePolicy(cluster.url);
  return playwright.request.newContext({
    baseURL: cluster.url,
    extraHTTPHeaders: { Origin: new URL(cluster.url).origin },
    storageState: {
      cookies: [
        {
          name: policy.sessionName,
          value,
          domain: new URL(cluster.url).hostname,
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: policy.secure,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  });
}

// Owners are derived by the server each worker fronts; cache per request context so a seeded
// session always sends the exact deployment/user/workspace the worker will validate (#244).
const ownerByApi = new WeakMap<APIRequestContext, Map<"a" | "b", string>>();

async function ownerOn(api: APIRequestContext, worker: "a" | "b"): Promise<string> {
  let owners = ownerByApi.get(api);
  if (!owners) {
    owners = new Map();
    ownerByApi.set(api, owners);
  }
  const cached = owners.get(worker);
  if (cached) return cached;
  const res = await api.fetch("/api/client-owner", { headers: cluster.workerHeaders(worker) });
  expect(res.status(), `client-owner on worker ${worker}: ${await res.text()}`).toBe(200);
  const { owner } = (await res.json()) as {
    owner: { deploymentId: string; userId: string; workspaceId: string | null };
  };
  const value = JSON.stringify([owner.deploymentId, owner.userId, owner.workspaceId]);
  owners.set(worker, value);
  return value;
}

async function hit(
  api: APIRequestContext,
  worker: "a" | "b",
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  url: string,
  data?: Record<string, unknown>,
) {
  const headers: Record<string, string> = {
    ...cluster.workerHeaders(worker),
    Origin: new URL(cluster.url).origin,
  };
  if (method !== "GET") headers["x-livemaid-owner"] = await ownerOn(api, worker);
  return api.fetch(url, {
    method,
    headers,
    ...(data === undefined ? {} : { data }),
  });
}

async function seed(
  playwright: Playwright,
  options: Parameters<typeof seedWorkspace>[0] = {},
): Promise<{ seeded: SeededWorkspace; api: APIRequestContext }> {
  const seeded = await seedWorkspace(options);
  userIds.push(seeded.userId);
  workspaceIds.push(seeded.workspaceId);
  const api = await signedApiAt(playwright, seeded);
  // Resolve both workers' owners up front so a later revocation race cannot turn the owner
  // discovery request itself into a 401.
  await Promise.all([ownerOn(api, "a"), ownerOn(api, "b")]);
  return { seeded, api };
}

async function createOn(
  api: APIRequestContext,
  worker: "a" | "b",
  name: string,
  code = "flowchart TD\n  A --> B",
): Promise<{ id: string; code: string }> {
  const res = await hit(api, worker, "POST", "/api/diagrams", {
    name,
    type: "flowchart",
    code,
  });
  expect(res.status(), `create on worker ${worker}: ${await res.text()}`).toBe(201);
  const diagram = (await res.json()) as { id: string; code: string };
  diagramIds.push(diagram.id);
  return diagram;
}

test.beforeAll(async () => {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGODB_URI must be set by the auth global setup");
  cluster = await startStorageRaceCluster({ dataDir: dataDir(), mongoUri });
});

test.afterAll(async () => {
  for (const id of diagramIds) deleteDiagramFixture(id);
  const workspaces = [...new Set(workspaceIds)];
  const users = [...new Set(userIds)];
  if (workspaces.length > 0 || users.length > 0) {
    await withTestDb(async (db) => {
      await db.collection("auditLogs").deleteMany({
        $or: [{ workspaceId: { $in: workspaces } }, { actorId: { $in: users } }],
      });
      const workspaceObjectIds = workspaces.map((id) => new ObjectId(id));
      const userObjectIds = users.map((id) => new ObjectId(id));
      if (workspaces.length > 0) {
        await db.collection("memberships").deleteMany({ workspaceId: { $in: workspaceObjectIds } });
        await db.collection("workspaces").deleteMany({ _id: { $in: workspaceObjectIds } });
      }
      if (users.length > 0) {
        await db.collection("users").deleteMany({ _id: { $in: userObjectIds } });
        await db.collection<{ _id: string }>("userPreferences").deleteMany({ _id: { $in: users } });
      }
    });
  }
  await cluster?.stop();
});

test("two server processes preserve five concurrent comment appends", async ({ playwright }) => {
  const { seeded, api } = await seed(playwright);
  const source = await createOn(api, "a", `concurrency-comments-${Date.now()}`);

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      hit(api, index % 2 === 0 ? "a" : "b", "POST", `/api/diagrams/${source.id}/comments`, {
        content: `cross-${index}`,
      }),
    ),
  );
  expect(results.map((res) => res.status())).toEqual([201, 201, 201, 201, 201]);
  const returned = (await Promise.all(results.map((res) => res.json()))) as Array<{
    id: string;
    messages: Array<{ content: string; authorId: string }>;
  }>;
  expect(new Set(returned.map((comment) => comment.id)).size).toBe(5);
  expect(returned.map((comment) => comment.messages[0]?.content).sort()).toEqual(
    Array.from({ length: 5 }, (_, index) => `cross-${index}`).sort(),
  );
  expect(returned.every((comment) => comment.messages[0]?.authorId === seeded.userId)).toBe(true);

  // Both processes re-read the same five durable appends.
  for (const worker of ["a", "b"] as const) {
    const listRes = await hit(api, worker, "GET", `/api/diagrams/${source.id}/comments`);
    const list = (await listRes.json()) as Array<{
      id: string;
      messages: Array<{ content: string }>;
    }>;
    expect(list.map((comment) => comment.id).sort(), `worker ${worker} comment ids`).toEqual(
      returned.map((comment) => comment.id).sort(),
    );
    expect(list.map((comment) => comment.messages[0]?.content).sort()).toEqual(
      Array.from({ length: 5 }, (_, index) => `cross-${index}`).sort(),
    );
  }
  const disk = readDiagramFixture<{
    comments: Array<{ id: string; messages: Array<{ content: string }> }>;
  }>(source.id);
  expect(disk?.comments.length, "disk comment count").toBe(5);
  for (const comment of returned) {
    const audits = (await auditRowsFor(comment.id)).filter(
      (row) => row.action === "comment.create",
    );
    expect(audits.length, `comment.create audits for ${comment.id}`).toBe(1);
  }
  await api.dispose();
});

test("two server processes admit exactly one expected-code save", async ({ playwright }) => {
  const { api } = await seed(playwright);
  const baseCode = "flowchart TD\n  A --> B";
  const source = await createOn(api, "a", `concurrency-updates-${Date.now()}`, baseCode);

  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      hit(api, index % 2 === 0 ? "a" : "b", "PUT", `/api/diagrams/${source.id}`, {
        code: `${baseCode}\n  %% cross writer ${index}`,
        expectedCode: baseCode,
      }),
    ),
  );
  const statuses = results.map((res) => res.status());
  const bodies = (await Promise.all(results.map((res) => res.json()))) as Array<{
    code?: string;
  }>;
  expect(
    {
      winners: statuses.filter((status) => status === 200).length,
      conflicts: statuses.filter((status) => status === 409).length,
      others: statuses.filter((status) => status !== 200 && status !== 409),
    },
    "one cross-process winner and four conflicts",
  ).toEqual({ winners: 1, conflicts: 4, others: [] });

  const disk = readDiagramFixture<{ code: string; versionHistory: unknown[] }>(source.id);
  for (const [index, status] of statuses.entries()) {
    if (status === 200 || status === 409) {
      expect(bodies[index].code, `response ${index} is not the current document`).toBe(disk?.code);
    }
  }
  expect(disk?.versionHistory.length, "one accepted save must append one history entry").toBe(1);
  for (const worker of ["a", "b"] as const) {
    const read = await hit(api, worker, "GET", `/api/diagrams/${source.id}`);
    expect(((await read.json()) as { code: string }).code, `worker ${worker} read`).toBe(
      disk?.code,
    );
  }
  expect(
    (await auditRowsFor(source.id)).filter((row) => row.action === "diagram.update").length,
    "one accepted save must write one update audit",
  ).toBe(1);
  await api.dispose();
});

test("a tombstone wins both scheduled update orders", async ({ playwright }) => {
  const { api } = await seed(playwright);

  const deleteFirst = await createOn(api, "a", `concurrency-delete-first-${Date.now()}`);
  const deleted = await hit(api, "a", "DELETE", `/api/diagrams/${deleteFirst.id}`);
  expect(deleted.status()).toBe(204);
  const late = await hit(api, "b", "PUT", `/api/diagrams/${deleteFirst.id}`, {
    code: "flowchart TD\n  LATE --> PUT",
  });
  expect(late.status(), "update after delete").toBe(404);
  expect(readDiagramFixture<{ deletedAt: string | null }>(deleteFirst.id)?.deletedAt).toBeTruthy();
  expect((await hit(api, "b", "GET", `/api/diagrams/${deleteFirst.id}`)).status()).toBe(404);
  expect(
    (await auditRowsFor(deleteFirst.id)).filter((row) => row.action === "diagram.update"),
    "a rejected update wrote an update audit",
  ).toEqual([]);

  const updateFirst = await createOn(api, "b", `concurrency-update-first-${Date.now()}`);
  const update = await hit(api, "a", "PUT", `/api/diagrams/${updateFirst.id}`, {
    code: "flowchart TD\n  EARLY --> PUT",
  });
  expect(update.status()).toBe(200);
  const removal = await hit(api, "b", "DELETE", `/api/diagrams/${updateFirst.id}`);
  expect(removal.status()).toBe(204);
  expect(readDiagramFixture<{ deletedAt: string | null }>(updateFirst.id)?.deletedAt).toBeTruthy();
  expect((await hit(api, "a", "GET", `/api/diagrams/${updateFirst.id}`)).status()).toBe(404);
  await api.dispose();
});

test("a mutation queued behind the real lock rechecks revoked authority", async ({
  playwright,
}) => {
  const { seeded, api } = await seed(playwright);
  const source = await createOn(api, "a", `concurrency-revocation-${Date.now()}`);
  const before = readDiagramFixture(source.id);
  const auditsBefore = (await auditRowsFor(source.id)).length;

  // A real store lock held by this process; the server request below must queue on the same
  // on-disk lock, then revalidate the session after acquiring it.
  let markAcquired!: () => void;
  const acquired = new Promise<void>((resolve) => (markAcquired = resolve));
  let releaseHolder!: () => void;
  const release = new Promise<void>((resolve) => (releaseHolder = resolve));
  const holding = withFsStoreLock(dataDir(), async () => {
    markAcquired();
    await release;
  });
  await acquired;

  const pending = hit(api, "b", "PUT", `/api/diagrams/${source.id}`, {
    code: "flowchart TD\n  REVOKED --> MUST NOT LAND",
  });
  // Complete a real revocation while the mutation waits for admission.
  await setUserActive(seeded.userId, false);
  releaseHolder();
  await holding;

  const rejected = await pending;
  expect(rejected.status(), `revoked queued mutation: ${await rejected.text()}`).toBe(401);
  expect(readDiagramFixture(source.id), "revoked mutation changed the record").toEqual(before);
  expect((await auditRowsFor(source.id)).length, "revoked mutation wrote an audit").toBe(
    auditsBefore,
  );

  // Fresh authorized control for the same user/workspace succeeds afterwards.
  await setUserActive(seeded.userId, true);
  const controlApi = await signedApiAt(playwright, seeded);
  const accepted = await hit(controlApi, "a", "PUT", `/api/diagrams/${source.id}`, {
    code: "flowchart TD\n  CONTROL --> OK",
  });
  expect(accepted.status(), `authorized control: ${await accepted.text()}`).toBe(200);
  expect(readDiagramFixture<{ code: string }>(source.id)?.code).toContain("CONTROL");
  await controlApi.dispose();
  await api.dispose();
});

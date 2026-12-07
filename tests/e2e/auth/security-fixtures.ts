// Shared fixtures for the authorized auth/API security run (private planning issue #227).
//
// Every helper talks to the real test server, the real disposable MongoDB database
// (`*_e2e_auth`) and the real throwaway filesystem data root. Nothing here mocks a route,
// authorization check or database call: a security case must fail against the real seam.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MongoClient, ObjectId, type Db, type Document, type Filter } from "mongodb";
import type { APIRequestContext, Cookie } from "@playwright/test";
import { authBaseUrl } from "./auth-helpers";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";

export {
  authBaseUrl,
  authSecret,
  createDiagram,
  seedWorkspace,
  signInAs,
  signSessionToken,
  signedApi,
  type SeededWorkspace,
} from "./auth-helpers";

const SESSION_BASE = process.env.PLAYWRIGHT_AUTH_BASE_URL ?? process.env.BASE_URL;
export const SESSION_COOKIE = getCookiePolicy(SESSION_BASE).sessionName;
const E2E_DB_SUFFIX = "_e2e_auth";

type Playwright = typeof import("playwright-core");

export const uniqueName = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

/** Throwaway data root owned by this run's auth global setup. */
export function dataDir(): string {
  const dir = process.env.LIVEMAID_DATA_DIR;
  if (!dir) {
    throw new Error("LIVEMAID_DATA_DIR must be set (it comes from the auth-mode global setup)");
  }
  return dir;
}

function diagramPath(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid fixture diagram id: ${id}`);
  return path.join(dataDir(), `${id}.json`);
}

function folderPath(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid fixture folder id: ${id}`);
  return path.join(dataDir(), "folders", `${id}.json`);
}

export function writeDiagramFixture(doc: Record<string, unknown> & { id: string }): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(diagramPath(doc.id), JSON.stringify(doc, null, 2), "utf-8");
}

export function readDiagramFixture<T = Record<string, unknown>>(id: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(diagramPath(id), "utf-8")) as T;
  } catch {
    return null;
  }
}

export function deleteDiagramFixture(id: string): void {
  fs.rmSync(diagramPath(id), { force: true });
}

export function writeFolderFixture(doc: Record<string, unknown> & { id: string }): void {
  fs.mkdirSync(path.join(dataDir(), "folders"), { recursive: true });
  fs.writeFileSync(folderPath(doc.id), JSON.stringify(doc, null, 2), "utf-8");
}

export function readFolderFixture<T = Record<string, unknown>>(id: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(folderPath(id), "utf-8")) as T;
  } catch {
    return null;
  }
}

export function deleteFolderFixture(id: string): void {
  fs.rmSync(folderPath(id), { force: true });
}

/** Every `.json` file name in the diagram root (folders live in a subdirectory). */
export function listDiagramFixtureIds(): string[] {
  try {
    return fs
      .readdirSync(dataDir())
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length));
  } catch {
    return [];
  }
}

/**
 * Record written in standalone mode or before accounts existed: no `createdBy`.
 * An admin may see it under D1; a member must not.
 */
export function seedCreatorlessDiagram(options: {
  name: string;
  workspaceId?: string;
  code?: string;
  folderId?: string | null;
}): Record<string, unknown> & { id: string } {
  const id = `legacy-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const doc = {
    id,
    name: options.name,
    code: options.code ?? "flowchart TD\n  A --> B",
    type: "flowchart",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    folderId: options.folderId ?? null,
    workspaceId: options.workspaceId,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  };
  writeDiagramFixture(doc);
  return doc;
}

export function seedCreatorlessFolder(options: {
  name: string;
  parentId?: string | null;
  workspaceId?: string;
}): Record<string, unknown> & { id: string } {
  const id = `legacy-folder-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const doc = {
    id,
    name: options.name,
    parentId: options.parentId ?? null,
    workspaceId: options.workspaceId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    starred: false,
    starredAt: null,
  };
  writeFolderFixture(doc);
  return doc;
}

/** Run `fn` against the disposable test database; refuses any other database name. */
export async function withTestDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI must be set (it comes from the auth-mode global setup)");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(E2E_DB_SUFFIX)) {
      throw new Error(`Refusing to touch database "${db.databaseName}"`);
    }
    return await fn(db);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function addMembership(
  userId: string,
  workspaceId: string,
  role: "admin" | "member",
): Promise<string> {
  const id = new ObjectId();
  await withTestDb((db) =>
    db.collection("memberships").insertOne({
      _id: id,
      userId: new ObjectId(userId),
      workspaceId: new ObjectId(workspaceId),
      role,
      invitedEmail: null,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
  return id.toHexString();
}

export async function addWorkspace(name: string, createdBy: string): Promise<string> {
  const id = new ObjectId();
  await withTestDb((db) =>
    db.collection("workspaces").insertOne({
      _id: id,
      name,
      createdBy: new ObjectId(createdBy),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
  return id.toHexString();
}

export async function seedPendingInvite(
  workspaceId: string,
  email: string,
  role: "admin" | "member" = "member",
): Promise<string> {
  const id = new ObjectId();
  await withTestDb((db) =>
    db.collection("memberships").insertOne({
      _id: id,
      userId: null,
      workspaceId: new ObjectId(workspaceId),
      role,
      invitedEmail: email.toLowerCase().trim(),
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
  return id.toHexString();
}

export async function setUserActive(userId: string, active: boolean): Promise<void> {
  await withTestDb((db) =>
    db
      .collection("users")
      .updateOne({ _id: new ObjectId(userId) }, { $set: { active, updatedAt: new Date() } }),
  );
}

export async function setMembershipRole(
  membershipId: string,
  role: "admin" | "member",
): Promise<void> {
  await withTestDb((db) =>
    db
      .collection("memberships")
      .updateOne({ _id: new ObjectId(membershipId) }, { $set: { role, updatedAt: new Date() } }),
  );
}

export async function findMembership(
  userId: string,
  workspaceId: string,
): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("memberships").findOne({
        userId: new ObjectId(userId),
        workspaceId: new ObjectId(workspaceId),
        status: "active",
      })) as Record<string, unknown> | null,
  );
}

export async function dbCount(collection: string, filter: Filter<Document> = {}): Promise<number> {
  return withTestDb((db) => db.collection(collection).countDocuments(filter));
}

export async function findUser(userId: string): Promise<Record<string, unknown> | null> {
  return withTestDb(
    async (db) =>
      (await db.collection("users").findOne({ _id: new ObjectId(userId) })) as Record<
        string,
        unknown
      > | null,
  );
}

/** Audit rows for one target, newest first. */
export async function auditRowsFor(targetId: string): Promise<Record<string, unknown>[]> {
  return withTestDb(
    async (db) =>
      (await db
        .collection("auditLogs")
        .find({ targetId })
        .sort({ createdAt: -1 })
        .toArray()) as unknown as Record<string, unknown>[],
  );
}

export async function auditRowsIn(workspaceId: string): Promise<Record<string, unknown>[]> {
  return withTestDb(
    async (db) =>
      (await db
        .collection("auditLogs")
        .find({ workspaceId })
        .sort({ createdAt: -1 })
        .toArray()) as unknown as Record<string, unknown>[],
  );
}

export async function countAuditRows(): Promise<number> {
  return dbCount("auditLogs");
}

export async function healthConfigFlags(): Promise<Record<string, unknown>> {
  const res = await fetch(`${authBaseUrl()}/health`);
  return (await res.json()) as Record<string, unknown>;
}

export function anonymousApi(playwright: Playwright): Promise<APIRequestContext> {
  return playwright.request.newContext({
    baseURL: authBaseUrl(),
    // Preserve auth 401 coverage: the origin guard runs before session checks.
    extraHTTPHeaders: { Origin: new URL(authBaseUrl()).origin },
    storageState: { cookies: [], origins: [] },
  });
}

/** Request context carrying exactly the cookies given — no browser, no surprises. */
export function apiWithCookies(
  playwright: Playwright,
  cookies: Array<Pick<Cookie, "name" | "value">>,
  extraHeaders?: Record<string, string>,
): Promise<APIRequestContext> {
  return playwright.request.newContext({
    baseURL: authBaseUrl(),
    ...(extraHeaders ? { extraHTTPHeaders: extraHeaders } : {}),
    storageState: {
      cookies: cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: new URL(authBaseUrl()).hostname,
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax" as const,
      })),
      origins: [],
    },
  });
}

export async function createFolder(
  api: APIRequestContext,
  name: string,
  parentId?: string,
): Promise<Record<string, unknown> & { id: string }> {
  const res = await api.post("/api/folders", { data: { name, parentId } });
  if (!res.ok()) {
    throw new Error(`POST /api/folders failed (${res.status()}): ${await res.text()}`);
  }
  return (await res.json()) as Record<string, unknown> & { id: string };
}

/** Minimal same-origin-less attacker origin: serves one HTML page over plain HTTP. */
export async function startAttackerServer(
  html: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("attacker server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

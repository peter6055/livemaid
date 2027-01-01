vi.mock("@/lib/security/rateLimitRequest", () => ({
  // Route-authorization suites do not exercise the rate limiter; isolate them from its backend.
  assertActorRateLimit: vi.fn(async () => {}),
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
}));

import { describe, it, expect, vi, beforeEach, afterAll, type Mock } from "vitest";
import type { Session } from "@/lib/auth";
import type { DiagramDocument, Folder, VisibilityScope } from "@/lib/api/storage";
import { RouteAuthError } from "@/lib/auth/routeAuth";

vi.mock("@/lib/env", () => ({
  isDemoMode: vi.fn(() => false),
}));

// The routes fail closed with a 503 when a real auth config is absent; these specs exercise the
// authorized paths with a mocked session, so report the configuration as complete.
vi.mock("@/lib/api/storageJournal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/storageJournal")>();
  return { ...actual, readFsRecord: vi.fn(async () => ({ _mutation: { revision: 0 } })) };
});
// Telemetry durability is exercised by the real security-event suite; route/proxy suites must
// not create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));

vi.mock("@/lib/auth/appConfig", () => ({
  isAuthConfigurationComplete: vi.fn(() => true),
  // The mutation-origin guard only consults auth mode for its production-HTTPS rule.
  isAuthEnabled: vi.fn(() => false),
}));

const auditSpy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
  isAuthEnabled: vi.fn(() => Promise.resolve(true)),
  requireMember: vi.fn(),
  requireMemberRole: vi.fn(),
  requireAdmin: vi.fn(),
  writeAuditLog: auditSpy,
  reconcileOrThrow: vi.fn(async () => {}),
  prepareAuditedMutation: vi.fn(async () => {}),
  applyPreparedMutation: vi.fn(async () => ({})),
  runAuditedMutation: vi.fn(async (_intent: unknown, op: (id: string) => Promise<unknown>) =>
    op("test-operation"),
  ),
  getWorkspaceMembers: vi.fn(),
  getWorkspaceMembersPage: vi.fn(),
  inviteMember: vi.fn(),
  mutateMembership: vi.fn(),
  AuthorizationError: class AuthorizationError extends Error {
    code = "FORBIDDEN" as const;
    constructor(message = "Forbidden") {
      super(message);
      this.name = "AuthorizationError";
    }
  },
  InviteConflictError: class InviteConflictError extends Error {
    constructor(
      message: string,
      public status: 400 | 404 | 409 | 503 = 409,
    ) {
      super(message);
      this.name = "InviteConflictError";
    }
  },
}));

vi.mock("@/lib/db/collections", () => ({
  getMembershipsCollection: vi.fn(async () => ({
    findOne: vi.fn(async () => null),
  })),
}));

vi.mock("@/lib/api/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/storage")>();
  const getDiagrams = vi.fn();
  const getDiagram = vi.fn();
  const getFolders = vi.fn();
  const getFolder = vi.fn();
  const saveDiagram = vi.fn();
  const saveFolder = vi.fn();
  const deleteFolderCascade = vi.fn();
  let scannedDiagrams: DiagramDocument[] = [];
  let scannedFolders: Folder[] = [];
  const store = {
    operationId: "test-operation",
    markWriteStarted: vi.fn(async () => {}),
    getDiagrams,
    async getDiagram(id: string) {
      const explicit = await getDiagram(id);
      return explicit ?? scannedDiagrams.find((entry) => entry.id === id) ?? null;
    },
    getFolders,
    async getFolder(id: string) {
      const explicit = await getFolder(id);
      return explicit ?? scannedFolders.find((entry) => entry.id === id) ?? null;
    },
    async scanDiagrams(visitor: (document: DiagramDocument) => void) {
      scannedDiagrams = (await getDiagrams()) ?? [];
      for (const document of scannedDiagrams) visitor(document);
    },
    async scanFolders(visitor: (folder: Folder) => void) {
      scannedFolders = (await getFolders()) ?? [];
      for (const folder of scannedFolders) visitor(folder);
    },
    async createDiagram(document: DiagramDocument, audit?: { action?: string }) {
      await saveDiagram(document);
      if (audit) await auditSpy(audit);
    },
    async createFolder(folder: Folder, audit?: { action?: string }) {
      await saveFolder(folder);
      if (audit) await auditSpy(audit);
    },
    async mutateDiagram(
      id: string,
      mutate: (current: DiagramDocument) => { document: DiagramDocument; result: unknown },
      audit?: { action?: string },
    ) {
      const current = await getDiagram(id);
      if (!current || current.deletedAt) throw new actual.StorageMutationError("not_found");
      const { document, result } = mutate(current);
      await saveDiagram(document);
      if (audit) await auditSpy(audit);
      return result;
    },
    async mutateFolder(
      id: string,
      mutate: (current: Folder) => { document: Folder; result: unknown },
      audit?: { action?: string },
    ) {
      const current = await getFolder(id);
      if (!current || current.deletedAt) throw new actual.StorageMutationError("not_found");
      const { document, result } = mutate(current);
      await saveFolder(document);
      if (audit) await auditSpy(audit);
      return result;
    },
    async deleteFolderCascade(
      id: string,
      scope: VisibilityScope | null,
      audit?: { action?: string },
    ) {
      const removed = await deleteFolderCascade(id, scope);
      if (removed && audit) await auditSpy(audit);
      return removed;
    },
  };
  return {
    ...actual,
    getDiagrams,
    getDiagram,
    getFolders,
    getFolder,
    saveDiagram,
    saveFolder,
    deleteFolderCascade,
    withStoreMutation: vi.fn(async (operation: (handle: typeof store) => Promise<unknown>) =>
      operation(store),
    ),
    __store: store,
  };
});

import * as auth from "@/lib/auth";
import * as storage from "@/lib/api/storage";
import * as env from "@/lib/env";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { ownerKey } from "@/lib/clientIdentity";

import { GET as getDiagrams, POST as postDiagram } from "@/app/api/diagrams/route";
import {
  GET as getDiagram,
  PUT as putDiagram,
  DELETE as deleteDiagramById,
} from "@/app/api/diagrams/[id]/route";
import {
  GET as getComments,
  POST as postComment,
  PATCH as patchComment,
} from "@/app/api/diagrams/[id]/comments/route";
import { GET as getFolders, POST as postFolder } from "@/app/api/folders/route";
import {
  GET as getFolder,
  PUT as putFolder,
  DELETE as deleteFolderById,
} from "@/app/api/folders/[id]/route";
import {
  GET as getMembers,
  POST as inviteMemberRoute,
} from "@/app/api/workspace/[id]/members/route";
import {
  PATCH as patchMember,
  DELETE as deleteMember,
} from "@/app/api/workspace/[id]/members/[memberId]/route";

const mockedAuth = {
  auth: auth.auth as unknown as Mock<() => Promise<Session | null>>,
  isAuthEnabled: auth.isAuthEnabled as unknown as Mock<() => Promise<boolean>>,
  requireMember: auth.requireMember as unknown as Mock<
    (userId: string, workspaceId: string) => Promise<void>
  >,
  requireMemberRole: auth.requireMemberRole as unknown as Mock<
    (userId: string, workspaceId: string) => Promise<"owner" | "admin" | "member">
  >,
  requireAdmin: auth.requireAdmin as unknown as Mock<
    (userId: string, workspaceId: string) => Promise<void>
  >,
  writeAuditLog: auth.writeAuditLog as unknown as Mock,
  prepareAuditedMutation: (auth as Record<string, unknown>).prepareAuditedMutation as Mock,
  applyPreparedMutation: (auth as Record<string, unknown>).applyPreparedMutation as Mock,
  runAuditedMutation: (auth as Record<string, unknown>).runAuditedMutation as Mock,
  getWorkspaceMembers: auth.getWorkspaceMembers as unknown as Mock<
    (workspaceId: string) => Promise<unknown[]>
  >,
  getWorkspaceMembersPage: (auth as Record<string, unknown>).getWorkspaceMembersPage as Mock,
  inviteMember: auth.inviteMember as unknown as Mock,
  mutateMembership: auth.mutateMembership as unknown as Mock,
};
const mockedStorage = storage as unknown as {
  getDiagrams: Mock;
  getDiagram: Mock;
  getFolders: Mock;
  getFolder: Mock;
  saveDiagram: Mock;
  saveFolder: Mock;
  deleteFolderCascade: Mock;
};
const mockedEnv = vi.mocked(env);

// Session workspaces are canonical 24-hex ids (as #228 mints them). Unit fixtures use the same
// shape so the scope builder's validation is exercised rather than bypassed.
const WS1 = "6b0035ed9681f63044d91917";
const WS2 = "6af948aebc57a59c868280b9";

function makeSession(
  workspaceId: string,
  userId = "user-1",
  role: "owner" | "admin" | "member" = "member",
): Session {
  return {
    user: { id: userId, email: "test@example.com", name: "Test User", workspaceId, role },
    expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  } as Session;
}

// Fixed timestamps keep list ordering deterministic (the route sorts by updatedAt then id); these
// unit fixtures assert content/scope, never real-time ordering.
const FIXTURE_TIME = "2024-01-01T00:00:00.000Z";

function makeDiagram(
  workspaceId: string,
  overrides: Partial<DiagramDocument> = {},
): DiagramDocument {
  const now = FIXTURE_TIME;
  return {
    id: "diagram-1",
    name: "Test Diagram",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    code: "flowchart TD\nA-->B",
    type: "flowchart",
    folderId: null,
    workspaceId,
    createdBy: "user-1",
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
    ...overrides,
  };
}

function makeFolder(workspaceId: string, overrides: Partial<Folder> = {}): Folder {
  const now = FIXTURE_TIME;
  return {
    id: "folder-1",
    name: "Test Folder",
    parentId: null,
    workspaceId,
    createdBy: "user-1",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    starred: false,
    starredAt: null,
    ...overrides,
  };
}

const TEST_ORIGIN = "http://localhost";

// Track the session each test resolves so the mutation request can carry the exact captured
// owner precondition the real client sends.
let currentSession: Session | null = null;
let currentAuthMode: boolean | null = null;
const resolveSession = mockedAuth.auth.mockResolvedValue.bind(mockedAuth.auth);
mockedAuth.auth.mockResolvedValue = ((session: Session | null) => {
  currentSession = session;
  return resolveSession(session);
}) as typeof mockedAuth.auth.mockResolvedValue;
const resolveAuthMode = mockedAuth.isAuthEnabled.mockResolvedValue.bind(mockedAuth.isAuthEnabled);
mockedAuth.isAuthEnabled.mockResolvedValue = ((enabled: boolean) => {
  currentAuthMode = enabled;
  return resolveAuthMode(enabled);
}) as typeof mockedAuth.isAuthEnabled.mockResolvedValue;

function ownerHeader(): Record<string, string> {
  const userId = currentSession?.user?.id;
  const workspaceId = currentSession?.user?.workspaceId;
  const standalone = currentAuthMode === false;
  if (!standalone && (!userId || !workspaceId)) return {};
  try {
    return {
      "x-livemaid-owner": ownerKey({
        deploymentId: getDeploymentId(),
        userId: standalone ? "local" : userId!,
        workspaceId: standalone ? null : workspaceId!,
      }),
    };
  } catch {
    // Origin/configuration failure is asserted before the owner precondition.
    return {};
  }
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json", origin: TEST_ORIGIN, ...ownerHeader() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function deleteRequest(url: string): Request {
  return new Request(url, { method: "DELETE", headers: { origin: TEST_ORIGIN, ...ownerHeader() } });
}

describe("API route protection and workspace scoping", () => {
  beforeEach(() => {
    vi.stubEnv("BASE_URL", TEST_ORIGIN);
    vi.clearAllMocks();
    currentSession = null;
    currentAuthMode = null;
    mockedEnv.isDemoMode.mockReturnValue(false);
    mockedAuth.isAuthEnabled.mockResolvedValue(true);
    mockedAuth.requireMemberRole.mockResolvedValue("member");
  });

  describe("diagram list", () => {
    it("lists every diagram in standalone mode", async () => {
      mockedAuth.isAuthEnabled.mockResolvedValue(false);
      mockedStorage.getDiagrams.mockResolvedValue([
        makeDiagram("workspace-a", { id: "workspace" }),
        makeDiagram("", { id: "standalone" }),
      ]);

      const res = await getDiagrams(new Request("http://localhost/api/diagrams"));
      const json = await res.json();

      expect(json.items.map((item: DiagramDocument) => item.id)).toEqual([
        "standalone",
        "workspace",
      ]);
    });

    it("shows a member only the diagrams they created", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagrams.mockResolvedValue([
        makeDiagram(WS1, { id: "d1", name: "Mine", createdBy: "user-1" }),
        makeDiagram(WS1, { id: "d2", name: "Other member", createdBy: "user-2" }),
      ]);

      const res = await getDiagrams(new Request("http://localhost/api/diagrams"));
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.items).toHaveLength(1);
      expect(json.items[0].id).toBe("d1");
    });

    it("shows an admin their own, same-workspace creator-less, and workspace-less legacy/standalone diagrams, but not other members' or foreign workspace records", async () => {
      const scopedLegacy = makeDiagram(WS1, { id: "scoped-legacy" });
      delete scopedLegacy.createdBy;
      const foreignLegacy = makeDiagram(WS2, { id: "foreign-legacy" });
      delete foreignLegacy.createdBy;
      const standalone = makeDiagram("", { id: "standalone" });
      delete standalone.workspaceId;
      delete standalone.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getDiagrams.mockResolvedValue([
        makeDiagram(WS1, { id: "admin-own", createdBy: "admin-1" }),
        scopedLegacy,
        foreignLegacy,
        standalone,
        makeDiagram(WS1, { id: "member-diagram", createdBy: "user-2" }),
      ]);

      const res = await getDiagrams(new Request("http://localhost/api/diagrams"));
      const json = await res.json();

      expect(json.items.map((item: DiagramDocument) => item.id)).toEqual([
        "admin-own",
        "scoped-legacy",
        "standalone",
      ]);
    });

    it("does not show a member another member's diagrams, standalone diagrams, or legacy records", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      const legacy = makeDiagram("6b0035ed9681f63044d91917", { id: "legacy-workspace" });
      delete legacy.createdBy;
      const standalone = makeDiagram("", { id: "standalone" });
      delete standalone.createdBy;
      mockedStorage.getDiagrams.mockResolvedValue([
        makeDiagram(WS1, { id: "mine", createdBy: "user-1" }),
        legacy,
        standalone,
        makeDiagram(WS1, { id: "their-diagram", createdBy: "user-2" }),
        makeDiagram(WS2, { id: "other-workspace", createdBy: "user-3" }),
      ]);

      const res = await getDiagrams(new Request("http://localhost/api/diagrams"));
      const json = await res.json();

      expect(json.items.map((item: DiagramDocument) => item.id)).toEqual(["mine"]);
    });

    it("returns 401 when there is no session", async () => {
      mockedAuth.auth.mockResolvedValue(null);

      const res = await getDiagrams(new Request("http://localhost/api/diagrams"));

      expect(res.status).toBe(401);
    });
  });

  describe("diagram CRUD", () => {
    it("updates workspace-scoped diagrams in standalone mode without changing ownership", async () => {
      mockedAuth.isAuthEnabled.mockResolvedValue(false);
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram("workspace-a"));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Standalone edit" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(200);
      expect(mockedStorage.saveDiagram).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Standalone edit", workspaceId: "workspace-a" }),
      );
    });

    it("creates a diagram in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await postDiagram(
        jsonRequest("http://localhost/api/diagrams", "POST", { name: "New", type: "flowchart" }),
      );
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.workspaceId).toBe(WS1);
      expect(json.createdBy).toBe("user-1");
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "diagram.create", workspaceId: WS1 }),
      );
    });

    it("ignores a client-supplied workspaceId when creating", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await postDiagram(
        jsonRequest("http://localhost/api/diagrams", "POST", {
          name: "Spoofed",
          type: "flowchart",
          workspaceId: WS2,
        }),
      );
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.workspaceId).toBe(WS1);
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "diagram.create", workspaceId: WS1 }),
      );
    });

    it("returns a diagram in the user's workspace", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1));

      const res = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.id).toBe("diagram-1");
    });

    it("returns 404 when the diagram was created by another member", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1, { createdBy: "user-2" }));

      const res = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });

      expect(res.status).toBe(404);
    });

    it("denies an admin a creator-less diagram from another workspace", async () => {
      const foreignLegacy = makeDiagram(WS2);
      delete foreignLegacy.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getDiagram.mockResolvedValue(foreignLegacy);
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const read = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });
      expect(read.status).toBe(404);

      const res = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      expect(res.status).toBe(404);
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    });

    it("lets admins read and update creator-less diagrams in their own workspace without changing ownership", async () => {
      const scopedLegacy = makeDiagram(WS1);
      delete scopedLegacy.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getDiagram.mockResolvedValue(scopedLegacy);
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const read = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });
      expect(read.status).toBe(200);

      const res = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(200);
      expect(mockedStorage.saveDiagram).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Renamed", workspaceId: WS1 }),
      );
    });

    it("lets admins read, update, and delete workspace-less legacy/standalone diagrams without rewriting ownership", async () => {
      const standalone = makeDiagram(WS1, { id: "diagram-1" });
      delete standalone.workspaceId;
      delete standalone.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getDiagram.mockResolvedValue(standalone);
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const read = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });
      expect(read.status).toBe(200);

      const update = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      expect(update.status).toBe(200);
      const saved = mockedStorage.saveDiagram.mock.calls.at(-1)?.[0];
      expect(saved?.name).toBe("Renamed");
      expect(saved?.workspaceId).toBeUndefined();
      expect(saved?.createdBy).toBeUndefined();

      const remove = await deleteDiagramById(
        deleteRequest("http://localhost/api/diagrams/diagram-1"),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      expect(remove.status).toBe(204);
    });

    it("lets owners read and update workspace-less legacy/standalone diagrams without rewriting ownership", async () => {
      const standalone = makeDiagram(WS1, { id: "diagram-1" });
      delete standalone.workspaceId;
      delete standalone.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "owner-1", "owner"));
      mockedAuth.requireMemberRole.mockResolvedValue("owner");
      mockedStorage.getDiagram.mockResolvedValue(standalone);
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const read = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });
      expect(read.status).toBe(200);

      const update = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Owner rename" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      expect(update.status).toBe(200);
      const saved = mockedStorage.saveDiagram.mock.calls.at(-1)?.[0];
      expect(saved?.name).toBe("Owner rename");
      expect(saved?.workspaceId).toBeUndefined();
      expect(saved?.createdBy).toBeUndefined();
      mockedStorage.getDiagram.mockResolvedValue(undefined);
    });

    it("returns 404 when an admin opens a diagram another member created", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1, { createdBy: "user-2" }));

      const res = await getDiagram(new Request("http://localhost/api/diagrams/diagram-1"), {
        params: Promise.resolve({ id: "diagram-1" }),
      });

      expect(res.status).toBe(404);
    });

    it("ignores attempts to rewrite createdBy or workspaceId on update", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(
        makeDiagram(WS1, { createdBy: "user-1", id: "diagram-1" }),
      );
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", {
          name: "Mine",
          createdBy: "user-2",
          workspaceId: WS2,
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(200);
      expect(mockedStorage.saveDiagram).toHaveBeenCalledWith(
        expect.objectContaining({ createdBy: "user-1", workspaceId: WS1 }),
      );
    });

    it("updates a diagram in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await putDiagram(
        jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.name).toBe("Renamed");
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "diagram.update", workspaceId: WS1 }),
      );
    });

    it("deletes a diagram in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await deleteDiagramById(
        deleteRequest("http://localhost/api/diagrams/diagram-1"),
        {
          params: Promise.resolve({ id: "diagram-1" }),
        },
      );

      expect(res.status).toBe(204);
      expect(mockedStorage.saveDiagram).toHaveBeenCalledWith(
        expect.objectContaining({ id: "diagram-1", deletedAt: expect.any(String) }),
      );
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "diagram.delete", workspaceId: WS1 }),
      );
    });
  });

  describe("comments", () => {
    it("uses session.user.id and display name as author for new comments", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "user-session"));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1, { createdBy: "user-session" }));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await postComment(
        jsonRequest("http://localhost/api/diagrams/diagram-1/comments", "POST", {
          content: "Hello",
          authorId: "malicious-user",
          authorName: "Mallory",
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.messages[0].authorId).toBe("user-session");
      expect(json.messages[0].authorName).toBe("Test User");
    });

    it("uses session.user.id and display name as author for comment replies", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "user-session"));
      mockedStorage.getDiagram.mockResolvedValue(
        makeDiagram(WS1, {
          createdBy: "user-session",
          comments: [
            {
              id: "comment-1",
              anchor: { type: "canvas", position: { x: 0.5, y: 0.5 } },
              messages: [],
              resolved: false,
              starred: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        }),
      );
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await patchComment(
        jsonRequest("http://localhost/api/diagrams/diagram-1/comments", "PATCH", {
          commentId: "comment-1",
          content: "Reply",
          authorId: "malicious-user",
          authorName: "Mallory",
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.messages[json.messages.length - 1].authorId).toBe("user-session");
      expect(json.messages[json.messages.length - 1].authorName).toBe("Test User");
    });

    it("returns 404 for a missing comment thread without a mutation or success audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "user-session"));
      mockedStorage.getDiagram.mockResolvedValue(
        makeDiagram(WS1, {
          createdBy: "user-session",
          comments: [
            {
              id: "comment-1",
              anchor: { type: "canvas", position: { x: 0.5, y: 0.5 } },
              messages: [],
              resolved: false,
              starred: false,
              createdAt: FIXTURE_TIME,
              updatedAt: FIXTURE_TIME,
            },
          ],
        }),
      );
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await patchComment(
        jsonRequest("http://localhost/api/diagrams/diagram-1/comments", "PATCH", {
          commentId: "missing-thread",
          content: "reply",
          resolved: true,
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Comment not found" });
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "comment.update" as const }),
      );
    });

    it("returns 404 when fetching comments for another member's diagram", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1, { createdBy: "user-2" }));

      const res = await getComments(
        new Request("http://localhost/api/diagrams/diagram-1/comments"),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(404);
    });

    it("re-checks membership at store-lock entry before creating a comment", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "user-session"));
      mockedStorage.getDiagram.mockResolvedValue(makeDiagram(WS1, { createdBy: "user-session" }));
      const original = vi.mocked(storage.withStoreMutation).getMockImplementation()!;
      vi.mocked(storage.withStoreMutation).mockImplementationOnce(async (op) => {
        mockedAuth.requireMemberRole.mockRejectedValueOnce(new auth.AuthorizationError());
        return original(op);
      });

      const res = await postComment(
        jsonRequest("http://localhost/api/diagrams/diagram-1/comments", "POST", {
          content: "after revocation",
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(403);
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "comment.create" as const }),
      );
    });

    it("re-checks membership at store-lock entry before updating a comment", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "user-session"));
      mockedStorage.getDiagram.mockResolvedValue(
        makeDiagram(WS1, {
          createdBy: "user-session",
          comments: [
            {
              id: "comment-1",
              anchor: { type: "canvas", position: { x: 0.5, y: 0.5 } },
              messages: [],
              resolved: false,
              starred: false,
              createdAt: FIXTURE_TIME,
              updatedAt: FIXTURE_TIME,
            },
          ],
        }),
      );
      const original = vi.mocked(storage.withStoreMutation).getMockImplementation()!;
      vi.mocked(storage.withStoreMutation).mockImplementationOnce(async (op) => {
        mockedAuth.requireMemberRole.mockRejectedValueOnce(new auth.AuthorizationError());
        return original(op);
      });

      const res = await patchComment(
        jsonRequest("http://localhost/api/diagrams/diagram-1/comments", "PATCH", {
          commentId: "comment-1",
          content: "after revocation",
        }),
        { params: Promise.resolve({ id: "diagram-1" }) },
      );

      expect(res.status).toBe(403);
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "comment.update" as const }),
      );
    });
  });

  describe("folder CRUD", () => {
    it("shows an admin their own, same-workspace creator-less, and workspace-less legacy/standalone folders, but not other members' or foreign workspace records", async () => {
      const scopedLegacy = makeFolder(WS1, { id: "scoped-legacy" });
      delete scopedLegacy.createdBy;
      const foreignLegacy = makeFolder(WS2, { id: "foreign-legacy" });
      delete foreignLegacy.createdBy;
      const standalone = makeFolder("", { id: "standalone" });
      delete standalone.workspaceId;
      delete standalone.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getFolders.mockResolvedValue([
        makeFolder(WS1, { id: "admin-own", createdBy: "admin-1" }),
        scopedLegacy,
        foreignLegacy,
        standalone,
        makeFolder(WS1, { id: "member-folder", createdBy: "user-2" }),
      ]);

      const res = await getFolders(new Request("http://localhost/api/folders"));
      const json = await res.json();

      expect(json.map((item: Folder) => item.id)).toEqual([
        "admin-own",
        "scoped-legacy",
        "standalone",
      ]);
    });

    it("lets admins read and update workspace-less legacy/standalone folders without rewriting ownership", async () => {
      const standalone = makeFolder(WS1, { id: "folder-1" });
      delete standalone.workspaceId;
      delete standalone.createdBy;
      mockedAuth.auth.mockResolvedValue(makeSession(WS1, "admin-1", "admin"));
      mockedAuth.requireMemberRole.mockResolvedValue("admin");
      mockedStorage.getFolder.mockResolvedValue(standalone);
      mockedStorage.getFolders.mockResolvedValue([]);
      mockedStorage.saveFolder.mockResolvedValue(undefined);

      const read = await getFolder(new Request("http://localhost/api/folders/folder-1"), {
        params: Promise.resolve({ id: "folder-1" }),
      });
      expect(read.status).toBe(200);

      const update = await putFolder(
        jsonRequest("http://localhost/api/folders/folder-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "folder-1" }) },
      );
      expect(update.status).toBe(200);
      const saved = mockedStorage.saveFolder.mock.calls.at(-1)?.[0];
      expect(saved?.name).toBe("Renamed");
      expect(saved?.workspaceId).toBeUndefined();
      expect(saved?.createdBy).toBeUndefined();
      mockedStorage.getFolder.mockResolvedValue(undefined);
    });

    it("shows a member only the folders they created", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getFolders.mockResolvedValue([
        makeFolder(WS1, { id: "f1", createdBy: "user-1" }),
        makeFolder(WS1, { id: "f2", createdBy: "user-2" }),
      ]);

      const res = await getFolders(new Request("http://localhost/api/folders"));
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json).toHaveLength(1);
      expect(json[0].id).toBe("f1");
    });

    it("returns 404 when the folder was created by another member", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getFolder.mockResolvedValue(makeFolder(WS1, { createdBy: "user-2" }));

      const res = await getFolder(new Request("http://localhost/api/folders/folder-1"), {
        params: Promise.resolve({ id: "folder-1" }),
      });

      expect(res.status).toBe(404);
    });

    it("creates a folder in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.saveFolder.mockResolvedValue(undefined);

      const res = await postFolder(
        jsonRequest("http://localhost/api/folders", "POST", { name: "New Folder" }),
      );
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.workspaceId).toBe(WS1);
      expect(json.createdBy).toBe("user-1");
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "folder.create" as const, workspaceId: WS1 }),
      );
    });

    it("updates a folder in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getFolder.mockResolvedValue(makeFolder(WS1));
      mockedStorage.getFolders.mockResolvedValue([]);
      mockedStorage.saveFolder.mockResolvedValue(undefined);

      const res = await putFolder(
        jsonRequest("http://localhost/api/folders/folder-1", "PUT", { name: "Renamed" }),
        { params: Promise.resolve({ id: "folder-1" }) },
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.name).toBe("Renamed");
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "folder.update" as const, workspaceId: WS1 }),
      );
    });

    it("deletes a folder in the user's workspace and writes an audit log", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.getFolder.mockResolvedValue(makeFolder(WS1));
      mockedStorage.deleteFolderCascade.mockResolvedValue(true);

      const res = await deleteFolderById(deleteRequest("http://localhost/api/folders/folder-1"), {
        params: Promise.resolve({ id: "folder-1" }),
      });

      expect(res.status).toBe(204);
      expect(mockedStorage.deleteFolderCascade).toHaveBeenCalledWith("folder-1", {
        userId: "user-1",
        workspaceId: WS1,
        role: "member",
      } satisfies VisibilityScope);
      expect(mockedAuth.writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "folder.delete" as const, workspaceId: WS1 }),
      );
    });

    it("conceals a missing/inaccessible folder as 404 without a success audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.deleteFolderCascade.mockResolvedValue(false);

      const res = await deleteFolderById(deleteRequest("http://localhost/api/folders/folder-1"), {
        params: Promise.resolve({ id: "folder-1" }),
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Folder not found" });
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "folder.delete" as const }),
      );
    });

    it("returns the generic 409 for a forbidden child or destination without a success audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.deleteFolderCascade.mockRejectedValue(
        new RouteAuthError("Folder cannot be deleted", 409),
      );

      const res = await deleteFolderById(deleteRequest("http://localhost/api/folders/folder-1"), {
        params: Promise.resolve({ id: "folder-1" }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "Folder cannot be deleted" });
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "folder.delete" as const }),
      );
    });
  });

  describe("workspace admin endpoints", () => {
    it("allows members to list workspace members", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireMember.mockResolvedValue(undefined);
      mockedAuth.getWorkspaceMembersPage.mockResolvedValue({
        members: [],
        total: 0,
        anchorMissing: false,
      });

      const res = await getMembers(new Request("http://localhost/api/workspace/ws-1/members"), {
        params: Promise.resolve({ id: "ws-1" }),
      });

      expect(res.status).toBe(200);
      expect(mockedAuth.requireMember).toHaveBeenCalledWith("user-1", "ws-1");
      expect(mockedAuth.getWorkspaceMembersPage).toHaveBeenCalledWith("ws-1", 100, 0, undefined);
    });

    it("blocks members from inviting users", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockRejectedValue(
        new auth.AuthorizationError("Admin access required"),
      );

      const res = await inviteMemberRoute(
        jsonRequest("http://localhost/api/workspace/ws-1/members", "POST", {
          email: "new@example.com",
        }),
        { params: Promise.resolve({ id: "ws-1" }) },
      );

      expect(res.status).toBe(403);
    });

    it("allows admins to invite members through the audited service", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);
      mockedAuth.inviteMember.mockResolvedValue({
        _id: { toString: () => "membership-1" } as unknown as import("mongodb").ObjectId,
        workspaceId: { toString: () => "ws-1" } as unknown as import("mongodb").ObjectId,
        userId: null,
        role: "member",
        invitedEmail: "new@example.com",
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const req = jsonRequest("http://localhost/api/workspace/ws-1/members", "POST", {
        email: "new@example.com",
      });
      const res = await inviteMemberRoute(req, { params: Promise.resolve({ id: "ws-1" }) });

      expect(res.status).toBe(201);
      expect(mockedAuth.inviteMember).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: "user-1",
          workspaceId: "ws-1",
          invitedEmail: "new@example.com",
          role: "member",
          request: req,
        }),
      );
      // The service owns the single success audit; the route must not write a duplicate.
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("rejects an invalid invite body with 400 before any service call or audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);

      for (const body of [
        { email: "new@example.com", role: "owner" },
        { email: "new@example.com", role: null },
        { email: "new@example.com", injected: true },
      ]) {
        const res = await inviteMemberRoute(
          jsonRequest("http://localhost/api/workspace/ws-1/members", "POST", body),
          { params: Promise.resolve({ id: "ws-1" }) },
        );
        expect(res.status).toBe(400);
      }
      expect(mockedAuth.inviteMember).not.toHaveBeenCalled();
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("passes a valid invite role through unchanged and returns 201", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);
      mockedAuth.inviteMember.mockResolvedValue({
        _id: { toString: () => "membership-1" } as unknown as import("mongodb").ObjectId,
        workspaceId: { toString: () => "ws-1" } as unknown as import("mongodb").ObjectId,
        userId: null,
        role: "admin",
        invitedEmail: "new@example.com",
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await inviteMemberRoute(
        jsonRequest("http://localhost/api/workspace/ws-1/members", "POST", {
          email: "new@example.com",
          role: "admin",
        }),
        { params: Promise.resolve({ id: "ws-1" }) },
      );

      expect(res.status).toBe(201);
      expect(mockedAuth.inviteMember).toHaveBeenCalledWith(
        expect.objectContaining({ role: "admin" }),
      );
    });

    it("rejects malformed JSON with a 400 instead of a 500", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);

      const res = await inviteMemberRoute(
        new Request("http://localhost/api/workspace/ws-1/members", {
          method: "POST",
          headers: { "content-type": "application/json", origin: TEST_ORIGIN },
          body: "{not json",
        }),
        { params: Promise.resolve({ id: "ws-1" }) },
      );

      expect(res.status).toBe(400);
      expect(mockedAuth.inviteMember).not.toHaveBeenCalled();
    });

    it("rejects a JSON null body with a 400 instead of a 500", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);

      const res = await inviteMemberRoute(
        new Request("http://localhost/api/workspace/ws-1/members", {
          method: "POST",
          headers: { "content-type": "application/json", origin: TEST_ORIGIN },
          body: "null",
        }),
        { params: Promise.resolve({ id: "ws-1" }) },
      );

      expect(res.status).toBe(400);
      expect(mockedAuth.inviteMember).not.toHaveBeenCalled();
    });

    it("allows admins to change roles through the audited service", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);
      mockedAuth.mutateMembership.mockResolvedValue({
        changed: true,
        membershipId: "6b0035ed9681f63044d91999",
      });

      const req = jsonRequest(
        "http://localhost/api/workspace/ws-1/members/6b0035ed9681f63044d91999",
        "PATCH",
        {
          role: "admin",
        },
      );
      const res = await patchMember(req, {
        params: Promise.resolve({ id: "ws-1", memberId: "6b0035ed9681f63044d91999" }),
      });

      expect(res.status).toBe(204);
      expect(mockedAuth.mutateMembership).toHaveBeenCalledWith({
        actorId: "user-1",
        workspaceId: "ws-1",
        membershipId: "6b0035ed9681f63044d91999",
        command: { kind: "role", role: "admin" },
        request: req,
      });
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("allows admins to remove members through the audited service", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);
      mockedAuth.mutateMembership.mockResolvedValue({
        changed: true,
        membershipId: "6b0035ed9681f63044d91999",
      });

      const req = deleteRequest(
        "http://localhost/api/workspace/ws-1/members/6b0035ed9681f63044d91999",
      );
      const res = await deleteMember(req, {
        params: Promise.resolve({ id: "ws-1", memberId: "6b0035ed9681f63044d91999" }),
      });

      expect(res.status).toBe(204);
      expect(mockedAuth.mutateMembership).toHaveBeenCalledWith({
        actorId: "user-1",
        workspaceId: "ws-1",
        membershipId: "6b0035ed9681f63044d91999",
        command: { kind: "remove" },
        request: req,
      });
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("rejects a malformed target id after URL authority without calling the service", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);

      const res = await patchMember(
        jsonRequest("http://localhost/api/workspace/ws-1/members/not-an-id", "PATCH", {
          role: "admin",
        }),
        { params: Promise.resolve({ id: "ws-1", memberId: "not-an-id" }) },
      );

      expect(res.status).toBe(400);
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedAuth.mutateMembership).not.toHaveBeenCalled();
    });

    it("denies an unsupported global activation without a workspace-denied header", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);

      const res = await patchMember(
        jsonRequest(
          "http://localhost/api/workspace/ws-1/members/6b0035ed9681f63044d91999",
          "PATCH",
          { active: false },
        ),
        { params: Promise.resolve({ id: "ws-1", memberId: "6b0035ed9681f63044d91999" }) },
      );

      expect(res.status).toBe(403);
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedAuth.mutateMembership).not.toHaveBeenCalled();
    });

    it("reports a lock-scoped admission error without writing an audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireAdmin.mockResolvedValue(undefined);
      mockedAuth.mutateMembership.mockRejectedValue(
        new auth.InviteConflictError("Membership not found", 404),
      );

      const res = await deleteMember(
        deleteRequest("http://localhost/api/workspace/ws-1/members/6b0035ed9681f63044d91999"),
        { params: Promise.resolve({ id: "ws-1", memberId: "6b0035ed9681f63044d91999" }) },
      );

      expect(res.status).toBe(404);
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });
  });

  describe("mutation origin enforcement", () => {
    it("denies a missing Origin before parsing, auth, storage or success audit", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedStorage.saveDiagram.mockResolvedValue(undefined);

      const res = await postDiagram(
        new Request("http://localhost/api/diagrams", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "CSRF", type: "flowchart" }),
        }),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Untrusted mutation origin" });
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedAuth.auth).not.toHaveBeenCalled();
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("denies an untrusted Origin even with a valid workspace session", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));

      const res = await postDiagram(
        new Request("http://localhost/api/diagrams", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://evil.example",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ name: "CSRF", type: "flowchart" }),
        }),
      );

      expect(res.status).toBe(403);
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    });

    it("fails closed with 503 when BASE_URL is unavailable", async () => {
      vi.stubEnv("BASE_URL", "");
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));

      const res = await postDiagram(
        jsonRequest("http://localhost/api/diagrams", "POST", {
          name: "No config",
          type: "flowchart",
        }),
      );

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "Mutation origin configuration unavailable" });
      expect(res.headers.get("x-livemaid-workspace-denied")).toBeNull();
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
      expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
    });

    it("still marks a genuine workspace denial with the workspace-denied header", async () => {
      mockedAuth.auth.mockResolvedValue(makeSession(WS1));
      mockedAuth.requireMemberRole.mockRejectedValue(
        new auth.AuthorizationError("Workspace is not available"),
      );

      const res = await postDiagram(
        jsonRequest("http://localhost/api/diagrams", "POST", {
          name: "Denied",
          type: "flowchart",
        }),
      );

      expect(res.status).toBe(403);
      expect(res.headers.get("x-livemaid-workspace-denied")).toBe("1");
      expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    });
  });
});

describe("bounded request bodies and pagination (#238)", () => {
  beforeEach(() => {
    vi.stubEnv("BASE_URL", TEST_ORIGIN);
    vi.clearAllMocks();
    currentSession = null;
    currentAuthMode = false;
    mockedEnv.isDemoMode.mockReturnValue(false);
    mockedAuth.isAuthEnabled.mockResolvedValue(false);
    mockedAuth.requireMemberRole.mockResolvedValue("member");
  });

  it("rejects malformed, array, null and primitive bodies before any write", async () => {
    mockedStorage.getDiagram.mockResolvedValue(makeDiagram("", { id: "diagram-1" }));
    for (const raw of ['{"name":', "null", "[]", '"x"', "42"]) {
      const request = new Request("http://localhost/api/diagrams/diagram-1", {
        method: "PUT",
        headers: { "content-type": "application/json", origin: TEST_ORIGIN, ...ownerHeader() },
        body: raw,
      });
      const res = await putDiagram(request, { params: Promise.resolve({ id: "diagram-1" }) });
      const body = await res.text();
      expect(res.status, `${raw} -> ${body}`).toBe(400);
    }
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects unsupported media types and encodings with 415 before any write", async () => {
    mockedStorage.getDiagram.mockResolvedValue(makeDiagram("", { id: "diagram-1" }));
    for (const headers of [
      { "content-type": "text/plain" },
      { "content-type": "application/json; charset=latin1" },
      { "content-type": "application/json", "content-encoding": "gzip" },
    ] as Array<Record<string, string>>) {
      const request = new Request("http://localhost/api/diagrams/diagram-1", {
        method: "PUT",
        headers: { origin: TEST_ORIGIN, ...headers, ...ownerHeader() },
        body: '{"name":"x"}',
      });
      const res = await putDiagram(request, { params: Promise.resolve({ id: "diagram-1" }) });
      expect(res.status, JSON.stringify(headers)).toBe(415);
    }
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
  });

  it("rejects an oversized body with 413 before any write", async () => {
    mockedStorage.getDiagram.mockResolvedValue(makeDiagram("", { id: "diagram-1" }));
    const res = await putDiagram(
      jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", {
        code: "x".repeat(3 * 1024 * 1024),
      }),
      { params: Promise.resolve({ id: "diagram-1" }) },
    );
    expect(res.status).toBe(413);
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
  });

  it("rejects an under-body but oversized code field with 400", async () => {
    mockedStorage.getDiagram.mockResolvedValue(makeDiagram("", { id: "diagram-1" }));
    const res = await putDiagram(
      jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", {
        code: "x".repeat(524_289),
      }),
      { params: Promise.resolve({ id: "diagram-1" }) },
    );
    expect(res.status).toBe(400);
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
  });

  it("reports a final record over 4 MiB as 413 without publishing", async () => {
    const huge = makeDiagram("", { id: "diagram-1" });
    huge.comments = [
      {
        id: "c1",
        anchor: { type: "canvas", position: { x: 0, y: 0 } },
        messages: [
          {
            id: "m1",
            content: "x".repeat(4_200_000),
            authorId: "user-1",
            timestamp: FIXTURE_TIME,
          },
        ],
        resolved: false,
        starred: false,
        createdAt: FIXTURE_TIME,
        updatedAt: FIXTURE_TIME,
      },
    ];
    mockedStorage.getDiagram.mockResolvedValue(huge);

    const res = await putDiagram(
      jsonRequest("http://localhost/api/diagrams/diagram-1", "PUT", { name: "overflow" }),
      { params: Promise.resolve({ id: "diagram-1" }) },
    );
    expect(res.status).toBe(413);
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();
    expect(mockedAuth.writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a nonempty DELETE body but still allows a bodyless delete", async () => {
    mockedStorage.getDiagram.mockResolvedValue(makeDiagram("", { id: "diagram-1" }));

    const withBody = await deleteDiagramById(
      new Request("http://localhost/api/diagrams/diagram-1", {
        method: "DELETE",
        headers: { "content-type": "application/json", origin: TEST_ORIGIN, ...ownerHeader() },
        body: '{"reason":"x"}',
      }),
      { params: Promise.resolve({ id: "diagram-1" }) },
    );
    expect(withBody.status).toBe(400);
    expect(mockedStorage.saveDiagram).not.toHaveBeenCalled();

    const bodyless = await deleteDiagramById(
      deleteRequest("http://localhost/api/diagrams/diagram-1"),
      {
        params: Promise.resolve({ id: "diagram-1" }),
      },
    );
    expect(bodyless.status).toBe(204);
    expect(mockedStorage.saveDiagram).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid pagination with 400 and emits a next-offset header", async () => {
    mockedStorage.getDiagrams.mockResolvedValue([
      makeDiagram("", { id: "a" }),
      makeDiagram("", { id: "b" }),
    ]);

    for (const query of [
      "limit=0&offset=0",
      "limit=1",
      "limit=101&offset=0",
      "limit=1e2&offset=0",
    ]) {
      const res = await getDiagrams(new Request(`http://localhost/api/diagrams?${query}`));
      expect(res.status, query).toBe(400);
    }

    const res = await getDiagrams(new Request("http://localhost/api/diagrams?limit=1&offset=0"));
    const json = (await res.json()) as { items: unknown[]; total: number };
    expect(res.status).toBe(200);
    expect(json.total).toBe(2);
    expect(json.items).toHaveLength(1);
    expect(res.headers.get("x-livemaid-next-offset")).toBe("1");
  });
});

afterAll(() => {
  vi.unstubAllEnvs();
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageMutationError, type DiagramDocument, type Folder } from "@/lib/api/storageTypes";
import { StoredHistoryError, validateStoredHistory } from "@/lib/api/diagramHistory";

const state = vi.hoisted(() => ({
  diagrams: [] as DiagramDocument[],
  folders: [] as Folder[],
  authEnabled: false,
  session: { user: { id: "alice", workspaceId: "6b0035ed9681f63044d91917" } },
  role: "member" as "member" | "admin",
  budget: 4_259_840,
  loaded: [] as string[],
  scans: 0,
  failScan: false,
}));

vi.mock("@/lib/api/limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/limits")>();
  return {
    ...actual,
    get MAX_LIST_RESPONSE_BYTES() {
      return state.budget;
    },
  };
});
vi.mock("@/lib/env", () => ({ isDemoMode: () => false }));
vi.mock("@/lib/auth", () => ({
  auth: async () => state.session,
  isAuthEnabled: async () => state.authEnabled,
  requireMemberRole: async () => state.role,
  reconcileOrThrow: async () => {},
  AuthorizationError: class AuthorizationError extends Error {},
}));
vi.mock("@/lib/auth/appConfig", () => ({
  isAuthConfigurationComplete: () => true,
  isAuthEnabled: () => false,
}));
vi.mock("@/lib/security/rateLimitRequest", () => ({
  assertActorRateLimit: async () => {},
  rateLimitResponseFor: () => null,
}));
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: async () => {},
}));
vi.mock("@/lib/api/storage", () => {
  const historyValid = (document: DiagramDocument): boolean => {
    const raw = document as unknown as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(raw, "versionHistory") &&
      !Array.isArray(raw.versionHistory)
    )
      return false;
    try {
      validateStoredHistory(document.versionHistory);
      return true;
    } catch (error) {
      if (error instanceof StoredHistoryError) return false;
      throw new StorageMutationError("unavailable");
    }
  };
  return {
    withStoreMutation: async (operation: (store: unknown) => Promise<unknown>) =>
      operation({
        scanDiagrams: async (visit: (document: DiagramDocument) => void) => {
          state.scans += 1;
          try {
            for (const document of state.diagrams) {
              if (state.failScan) throw new StorageMutationError("unavailable");
              visit(document);
            }
          } catch (error) {
            // Match scanRecords: only storage errors survive the filesystem scan boundary.
            if (error instanceof StorageMutationError) throw error;
            throw new StorageMutationError("unavailable");
          }
        },
        scanDiagramListing: async (
          visit: (document: DiagramDocument, historyValid: boolean) => void,
        ) => {
          state.scans += 1;
          if (state.failScan) throw new StorageMutationError("unavailable");
          try {
            for (const document of state.diagrams) visit(document, historyValid(document));
          } catch (error) {
            if (error instanceof StorageMutationError) throw error;
            throw new StorageMutationError("unavailable");
          }
        },
        getDiagram: async (id: string) => {
          state.loaded.push(id);
          return state.diagrams.find((document) => document.id === id) ?? null;
        },
        getFolder: async (id: string) => state.folders.find((folder) => folder.id === id) ?? null,
      }),
  };
});

import { GET } from "@/app/api/diagrams/route";
import { NEXT_AFTER_HEADER, NEXT_OFFSET_HEADER } from "@/lib/api/limits";

const timestamp = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
function diagram(id: string, overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id,
    name: id,
    createdAt: timestamp(1),
    updatedAt: timestamp(1),
    deletedAt: null,
    code: "flowchart TD\nA-->B",
    type: "flowchart",
    folderId: null,
    subPages: [],
    comments: [],
    versionHistory: [],
    ...overrides,
  };
}
const duplicateHistory = () => [
  { id: "same", code: "graph TD", timestamp: timestamp(1) },
  { id: "same", code: "graph TD", timestamp: timestamp(1) },
];
const noncanonicalHistory = () => [
  { id: "v1", code: "graph TD", timestamp: "2026-01-01T00:00:00Z" },
];
function request(query = "") {
  return GET(new Request(`http://localhost/api/diagrams?${query}`));
}
function dashboard(query = "") {
  return request(`dashboard=1&limit=12&offset=0&${query}`);
}
function folder(id: string, overrides: Partial<Folder> = {}): Folder {
  return {
    id,
    name: id,
    parentId: null,
    createdAt: timestamp(1),
    updatedAt: timestamp(1),
    deletedAt: null,
    ...overrides,
  };
}
async function ids(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  return body.items.map((item: DiagramDocument) => item.id);
}

beforeEach(() => {
  vi.stubEnv("BASE_URL", "http://localhost");
  state.diagrams = [];
  state.folders = [];
  state.authEnabled = false;
  state.role = "member";
  state.budget = 4_259_840;
  state.loaded = [];
  state.scans = 0;
  state.failScan = false;
});

afterEach(() => vi.unstubAllEnvs());

describe("dashboard diagram pages", () => {
  it.each(["root", "starred", "folder", "recent", "all"])(
    "selects %s offset pages and complete summaries in one scan",
    async (view) => {
      state.folders = [folder("filed")];
      state.diagrams = Array.from({ length: 25 }, (_, index) =>
        diagram(`d${String(index).padStart(2, "0")}`, {
          folderId: view === "folder" ? "filed" : null,
          starred: true,
          updatedAt: timestamp(index + 1),
        }),
      );
      for (const offset of [0, 1]) {
        state.scans = 0;
        const response = await request(
          `dashboard=1&view=${view}${view === "folder" ? "&folderId=filed" : ""}&limit=1&offset=${offset}`,
        );
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.items.map((item: DiagramDocument) => item.id)).toEqual([
          offset === 0 ? "d24" : "d23",
        ]);
        expect(body.total).toBe(view === "recent" ? 20 : 25);
        expect(body.workspaceTotal).toBe(25);
        expect(body.folderCounts).toEqual(view === "folder" ? { filed: 25 } : {});
        expect(body.recent[0].id).toBe("d24");
        expect(response.headers.get(NEXT_OFFSET_HEADER)).toBe(String(offset + 1));
        expect(state.scans).toBe(1);
      }
    },
  );

  it.each(["root", "starred", "folder", "recent", "all"])(
    "bounds %s cursor scans while preserving continuation and total",
    async (view) => {
      state.folders = [folder("filed")];
      state.diagrams = [diagram("c"), diagram("a"), diagram("b")].map((document) => ({
        ...document,
        starred: true,
        folderId: view === "folder" ? "filed" : null,
      }));
      const response = await request(
        `dashboard=1&view=${view}${view === "folder" ? "&folderId=filed" : ""}&limit=1&offset=0&after=a`,
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.items.map((item: DiagramDocument) => item.id)).toEqual(["b"]);
      expect(body.total).toBe(3);
      expect(response.headers.get(NEXT_AFTER_HEADER)).toBe("b");
      expect(response.headers.get(NEXT_OFFSET_HEADER)).toBeNull();
      expect(state.scans).toBe(view === "recent" ? 1 : 2);
    },
  );

  it.each([
    ["edited", "d09", "d08"],
    ["name", "d06", "d07"],
    ["created", "d06", "d09"],
  ])("pages the searched recent twenty by %s without rescanning", async (sort, anchor, next) => {
    state.diagrams = Array.from({ length: 25 }, (_, index) =>
      diagram(`d${String(index + 1).padStart(2, "0")}`, {
        name: `Name ${String(index + 1).padStart(2, "0")}`,
        updatedAt: timestamp(index + 1),
      }),
    );
    state.diagrams[5].createdAt = timestamp(30);
    const response = await request(
      `dashboard=1&view=recent&sort=${sort}&search=Name%200&limit=1&offset=0&after=${anchor}`,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items.map((item: DiagramDocument) => item.id)).toEqual([next]);
    expect(body.total).toBe(4);
    expect(body.workspaceTotal).toBe(25);
    expect(body.recent[0].id).toBe("d25");
    expect(response.headers.get(NEXT_AFTER_HEADER)).toBe(next);
    expect(state.scans).toBe(1);
  });

  it.each(["outside", "filtered", "missing"])(
    "rejects a recent cursor %s the current searched twenty in one scan",
    async (kind) => {
      state.diagrams = Array.from({ length: 25 }, (_, index) =>
        diagram(`d${String(index + 1).padStart(2, "0")}`, {
          name: index === 24 ? "Excluded" : "Match",
          updatedAt: timestamp(index + 1),
        }),
      );
      const anchor = kind === "outside" ? "d01" : kind === "filtered" ? "d25" : "missing";
      const response = await request(
        `dashboard=1&view=recent&search=match&limit=1&offset=0&after=${anchor}`,
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "list_changed" });
      expect(state.loaded).toEqual([]);
      expect(state.scans).toBe(1);
    },
  );

  it("returns empty workspace summaries with no continuation for an empty workspace", async () => {
    const response = await dashboard();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [],
      total: 0,
      recent: [],
      folderCounts: {},
      workspaceTotal: 0,
      historyIssueCount: 0,
    });
    expect(response.headers.get(NEXT_OFFSET_HEADER)).toBeNull();
    expect(response.headers.get(NEXT_AFTER_HEADER)).toBeNull();
  });

  it("pages root diagrams while returning workspace-wide lightweight summaries", async () => {
    state.diagrams = [
      diagram("root-old"),
      diagram("filed", { folderId: "folder-a", updatedAt: timestamp(3) }),
      diagram("root-new", { updatedAt: timestamp(2) }),
      diagram("deleted", { deletedAt: timestamp(4), updatedAt: timestamp(4) }),
    ];
    const response = await request("dashboard=1&view=root&sort=edited&limit=1&offset=0");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [state.diagrams[2]],
      total: 2,
      recent: [
        { id: "filed", name: "filed", updatedAt: timestamp(3) },
        { id: "root-new", name: "root-new", updatedAt: timestamp(2) },
        { id: "root-old", name: "root-old", updatedAt: timestamp(1) },
      ],
      folderCounts: { "folder-a": 1 },
      workspaceTotal: 3,
      historyIssueCount: 0,
    });
    expect(response.headers.get(NEXT_OFFSET_HEADER)).toBe("1");
    expect(state.loaded).toEqual(["root-new"]);
  });

  it.each([
    ["edited", ["c", "b", "a"]],
    ["created", ["a", "c", "b"]],
    ["name", ["b", "a", "c"]],
  ])("orders the whole scope by %s with stable continuation anchors", async (sort, expected) => {
    state.diagrams = [
      diagram("a", { name: "Beta", createdAt: timestamp(3) }),
      diagram("b", { name: "Alpha", updatedAt: timestamp(2) }),
      diagram("c", { name: "Gamma", createdAt: timestamp(2), updatedAt: timestamp(3) }),
    ];
    const first = await request(`dashboard=1&view=all&sort=${sort}&limit=1&offset=0`);
    expect(await ids(first)).toEqual([expected[0]]);
    expect(first.headers.get(NEXT_OFFSET_HEADER)).toBe("1");
    const second = await request(`dashboard=1&view=all&sort=${sort}&limit=1&offset=1`);
    expect(await ids(second)).toEqual([expected[1]]);
    const last = await request(
      `dashboard=1&view=all&sort=${sort}&limit=1&offset=0&after=${expected[1]}`,
    );
    expect(await ids(last)).toEqual([expected[2]]);
    expect(last.headers.get(NEXT_AFTER_HEADER)).toBeNull();
    expect(last.headers.get(NEXT_OFFSET_HEADER)).toBeNull();
  });

  it("breaks identical sort keys deterministically across cursor pages", async () => {
    state.diagrams = [diagram("c"), diagram("a"), diagram("b")].map((document) => ({
      ...document,
      name: "Same",
    }));
    for (const sort of ["name", "created", "edited"]) {
      expect(await ids(await dashboard(`view=all&sort=${sort}`))).toEqual(["a", "b", "c"]);
      expect(
        await ids(await request(`dashboard=1&view=all&sort=${sort}&limit=1&offset=0&after=a`)),
      ).toEqual(["b"]);
    }
  });

  it("searches the full selected scope, not just its first page", async () => {
    state.folders = [folder("parent"), folder("child", { parentId: "parent" })];
    state.diagrams = [
      ...Array.from({ length: 15 }, (_, index) =>
        diagram(`ordinary-${index}`, { updatedAt: timestamp(4) }),
      ),
      diagram("root-match", { name: "Needle Root" }),
      diagram("direct-match", { name: "NEEDLE Direct", folderId: "parent", starred: true }),
      diagram("nested-match", { name: "Needle Nested", folderId: "child" }),
      diagram("deleted-match", { name: "Needle Deleted", deletedAt: timestamp(3) }),
    ];
    for (const [view, expected] of [
      ["root", ["root-match"]],
      ["folder&folderId=parent", ["direct-match"]],
      ["all", ["direct-match", "nested-match", "root-match"]],
      ["starred", ["direct-match"]],
    ] as const) {
      const response = await dashboard(`view=${view}&sort=name&search=%20needle%20`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.items.map((item: DiagramDocument) => item.id)).toEqual(expected);
      expect(body.total).toBe(expected.length);
      expect(body.workspaceTotal).toBe(18);
      expect(body.folderCounts).toEqual({ parent: 1, child: 1 });
    }
    expect(await ids(await dashboard("view=root&search=ordinary-1"))).toEqual([
      "ordinary-1",
      "ordinary-10",
      "ordinary-11",
      "ordinary-12",
      "ordinary-13",
      "ordinary-14",
    ]);
  });

  it("selects the twenty most recently edited before search, then applies the requested order", async () => {
    state.diagrams = Array.from({ length: 25 }, (_, index) =>
      diagram(`d${String(index + 1).padStart(2, "0")}`, {
        name: `Name ${String(index + 1).padStart(2, "0")}`,
        updatedAt: timestamp(index + 1),
      }),
    );
    const response = await request("dashboard=1&view=recent&sort=name&limit=100&offset=0");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.total).toBe(20);
    expect(body.items[0].id).toBe("d06");
    expect(body.items.at(-1).id).toBe("d25");
    expect(body.recent.map((item: { id: string }) => item.id)).toEqual([
      "d25",
      "d24",
      "d23",
      "d22",
      "d21",
    ]);
    const outside = await dashboard("view=recent&search=Name%2001");
    expect(await outside.json()).toMatchObject({
      items: [],
      total: 0,
      workspaceTotal: 25,
      recent: body.recent,
    });
    const inside = await dashboard("view=recent&search=Name%2006");
    expect(await ids(inside)).toEqual(["d06"]);
    state.diagrams[5].createdAt = timestamp(30);
    const reordered = await dashboard("view=recent&sort=created");
    expect(await ids(reordered)).toEqual([
      "d06",
      "d25",
      "d24",
      "d23",
      "d22",
      "d21",
      "d20",
      "d19",
      "d18",
      "d17",
      "d16",
      "d15",
    ]);
  });

  it("counts special resource identifiers as own JSON properties without prototype mutation", async () => {
    state.diagrams = [
      diagram("a", { folderId: "__proto__" }),
      diagram("b", { folderId: "__proto__" }),
      diagram("c", { folderId: "constructor" }),
      diagram("d", { folderId: "toString" }),
    ];
    const response = await dashboard("view=all");
    expect(response.status).toBe(200);
    const { folderCounts } = await response.json();
    expect(Object.keys(folderCounts).sort()).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.hasOwn(folderCounts, "__proto__")).toBe(true);
    expect(folderCounts.__proto__).toBe(2);
    expect(folderCounts.constructor).toBe(1);
    expect(folderCounts.toString).toBe(1);
  });

  it("includes workspace summaries in the byte budget and continues without skipping large items", async () => {
    state.budget = 1600;
    state.diagrams = ["a", "b", "c"].map((id) => diagram(id, { code: "é".repeat(400) }));
    const first = await request("dashboard=1&view=all&limit=12&offset=0");
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(state.budget);
    expect(JSON.parse(text).items.map((item: DiagramDocument) => item.id)).toEqual(["a"]);
    expect(first.headers.get(NEXT_OFFSET_HEADER)).toBe("1");
    const second = await request("dashboard=1&view=all&limit=12&offset=0&after=a");
    expect(await ids(second)).toEqual(["b"]);
    expect(second.headers.get(NEXT_AFTER_HEADER)).toBe("b");
    const third = await request("dashboard=1&view=all&limit=12&offset=0&after=b");
    expect(await ids(third)).toEqual(["c"]);
    expect(third.headers.get(NEXT_AFTER_HEADER)).toBeNull();
    expect(third.headers.get(NEXT_OFFSET_HEADER)).toBeNull();
  });

  it("enforces the exact serialized metadata budget even without any page items", async () => {
    state.diagrams = Array.from({ length: 100 }, (_, index) =>
      diagram(`d${index}`, { folderId: "__proto__" }),
    );
    const baseline = await dashboard("view=root");
    expect(baseline.status).toBe(200);
    const text = await baseline.text();
    expect(JSON.parse(text).folderCounts.__proto__).toBe(100);
    state.budget = Buffer.byteLength(text, "utf8");
    const exact = await dashboard("view=root");
    expect(exact.status).toBe(200);
    expect(await exact.text()).toBe(text);
    state.budget -= 1;
    const over = await dashboard("view=root");
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "Dashboard metadata too large" });
    expect(state.loaded).toEqual([]);
  });

  it("rejects an oversized first item rather than emitting an empty resumable page", async () => {
    state.budget = 500;
    state.diagrams = [diagram("huge", { code: "x".repeat(1000) })];
    const response = await dashboard();
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Diagram too large" });
  });

  it.each(["recent", "counts"])(
    "rejects oversized %s metadata even for an empty result",
    async (kind) => {
      state.budget = 700;
      state.diagrams =
        kind === "recent"
          ? [diagram("a", { name: "é".repeat(500), folderId: "filed" })]
          : Array.from({ length: 30 }, (_, index) =>
              diagram(`d${index}`, { folderId: `folder-${index}-${"x".repeat(50)}` }),
            );
      const response = await dashboard("view=root&search=absent");
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "Dashboard metadata too large" });
      expect(state.loaded).toEqual([]);
    },
  );

  it("stops metadata accumulation after folder counts exhaust the response budget", async () => {
    state.budget = 128;
    const readName = vi.fn(() => "unneeded metadata");
    const later = diagram("later");
    Object.defineProperty(later, "name", { get: readName });
    state.diagrams = [diagram("overflow", { folderId: "x".repeat(200) }), later];
    const response = await dashboard();
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Dashboard metadata too large" });
    expect(readName).not.toHaveBeenCalled();
    expect(state.loaded).toEqual([]);
  });

  it("lists healthy diagrams and counts malformed-history records without including or double-counting them", async () => {
    state.diagrams = [
      diagram("healthy", { folderId: "filed", updatedAt: timestamp(1) }),
      diagram("invalid-live", {
        folderId: "hidden",
        updatedAt: timestamp(9),
        versionHistory: duplicateHistory(),
      }),
      diagram("invalid-deleted", {
        deletedAt: timestamp(5),
        folderId: "hidden",
        versionHistory: noncanonicalHistory(),
      }),
    ];
    const response = await dashboard("view=all");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [state.diagrams[0]],
      total: 1,
      recent: [{ id: "healthy", name: "healthy", updatedAt: timestamp(1) }],
      folderCounts: { filed: 1 },
      workspaceTotal: 1,
      historyIssueCount: 1,
    });
    const cursor = await request("dashboard=1&view=all&limit=1&offset=0&after=healthy");
    expect(cursor.status).toBe(200);
    expect((await cursor.json()).historyIssueCount).toBe(1);
    expect(state.scans).toBe(3);
  });

  it("fails the dashboard listing when storage is unavailable", async () => {
    state.failScan = true;
    const response = await dashboard();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Storage is temporarily unavailable" });
  });

  it("does not count inaccessible or deleted malformed-history records", async () => {
    state.authEnabled = true;
    const workspaceId = state.session.user.workspaceId;
    state.diagrams = [
      diagram("own", { workspaceId, createdBy: "alice" }),
      diagram("own-invalid", {
        workspaceId,
        createdBy: "alice",
        versionHistory: duplicateHistory(),
      }),
      diagram("colleague-invalid", {
        workspaceId,
        createdBy: "bob",
        versionHistory: duplicateHistory(),
      }),
      diagram("foreign-invalid", {
        workspaceId: "6af948aebc57a59c868280b9",
        createdBy: "alice",
        versionHistory: duplicateHistory(),
      }),
      diagram("legacy-invalid", { workspaceId, versionHistory: duplicateHistory() }),
      diagram("deleted-invalid", {
        workspaceId,
        createdBy: "alice",
        deletedAt: timestamp(2),
        versionHistory: duplicateHistory(),
      }),
    ];
    const response = await dashboard("view=all");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [state.diagrams[0]],
      total: 1,
      workspaceTotal: 1,
      recent: [{ id: "own", name: "own", updatedAt: timestamp(1) }],
      folderCounts: {},
      historyIssueCount: 1,
    });
  });

  it("excludes foreign workspace, foreign creator and deleted data from every summary and page", async () => {
    state.authEnabled = true;
    const workspaceId = state.session.user.workspaceId;
    state.diagrams = [
      diagram("own", { workspaceId, createdBy: "alice", folderId: "own-folder" }),
      diagram("colleague", {
        workspaceId,
        createdBy: "bob",
        folderId: "private-folder",
        updatedAt: timestamp(5),
      }),
      diagram("other-workspace", {
        workspaceId: "6af948aebc57a59c868280b9",
        createdBy: "alice",
        updatedAt: timestamp(5),
      }),
      diagram("legacy", { workspaceId }),
      diagram("deleted", { workspaceId, createdBy: "alice", deletedAt: timestamp(2) }),
    ];
    const response = await dashboard("view=all");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [state.diagrams[0]],
      total: 1,
      workspaceTotal: 1,
      recent: [{ id: "own", name: "own", updatedAt: timestamp(1) }],
      folderCounts: { "own-folder": 1 },
      historyIssueCount: 0,
    });
    state.role = "admin";
    expect(await ids(await dashboard("view=all"))).toEqual(["legacy", "own"]);
    const denied = await dashboard("view=all&workspaceId=6af948aebc57a59c868280b9");
    expect(denied.status).toBe(403);
  });

  it("conceals missing, deleted and inaccessible folders identically", async () => {
    state.authEnabled = true;
    state.folders = [
      folder("private", { workspaceId: state.session.user.workspaceId, createdBy: "bob" }),
      folder("deleted", {
        workspaceId: state.session.user.workspaceId,
        createdBy: "alice",
        deletedAt: timestamp(2),
      }),
    ];
    for (const folderId of ["missing", "private", "deleted"]) {
      const response = await dashboard(`view=folder&folderId=${folderId}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Folder not found" });
    }
  });

  it.each(["missing", "foreign", "filtered", "deleted"])(
    "rejects a %s continuation anchor with list_changed",
    async (kind) => {
      state.authEnabled = true;
      state.diagrams = [
        diagram("anchor", {
          workspaceId: state.session.user.workspaceId,
          createdBy: kind === "foreign" ? "bob" : "alice",
          folderId: kind === "filtered" ? "elsewhere" : null,
          deletedAt: kind === "deleted" ? timestamp(1) : null,
        }),
      ];
      const response = await request(
        `dashboard=1&view=root&limit=12&offset=0&after=${kind === "missing" ? "missing" : "anchor"}`,
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "list_changed" });
    },
  );

  it.each([
    "view=unknown",
    "sort=unknown",
    "view=root&folderId=a",
    "view=folder",
    "view=folder&folderId=",
    "view=folder&folderId=../a",
    `view=folder&folderId=${"x".repeat(251)}`,
    "view=root&view=all",
    "sort=name&sort=edited",
    "dashboard=1",
    "search=a&search=b",
    "view=folder&folderId=a&folderId=b",
    "workspaceId=a&workspaceId=b",
    `search=${"a".repeat(257)}`,
  ])("rejects malformed or ambiguous dashboard query %s", async (query) => {
    const response = await dashboard(query);
    expect(response.status).toBe(400);
    expect(state.loaded).toEqual([]);
  });

  it("keeps generic lists in edited order with their original envelope and search semantics", async () => {
    state.diagrams = [
      diagram("old", { name: "Alpha", folderId: "filed" }),
      diagram("new", { name: "Beta", updatedAt: timestamp(2) }),
    ];
    const response = await request("view=root&sort=name&limit=12&offset=0");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [state.diagrams[1], state.diagrams[0]],
      total: 2,
    });
    expect(await ids(await request("search=%20Alpha%20"))).toEqual([]);
    expect(await ids(await request("search=ALPHA"))).toEqual(["old"]);
  });
});

import { describe, it, expect } from "vitest";
import {
  INVALID_WORKSPACE_ID,
  normalizeDiagramDocument,
  normalizeFolder,
  type DiagramDocument,
  type Folder,
} from "@/lib/api/storageTypes";
import { canAccessResource, type VisibilityScope } from "@/lib/auth/visibility";

// #231: parsing must never turn malformed ownership into the creator-less legacy shape. These tests
// exercise the behavior through the two public normalizers; the helper itself stays private.

const NONSTRING_INVALID: unknown[] = [false, true, 0, 1, -1, 3.14, [], ["user-1"], {}, { id: "u" }];

const INVALID_STRINGS = [
  "",
  " ",
  "   ",
  "\t",
  "\n",
  " user-1",
  "user-1 ",
  " user-1 ",
  "\tuser-1\n",
  "USER-1",
  "not-a-user-id",
  "user-1\u0000suffix",
];

function diagramRaw(createdBy: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    id: "d1",
    name: "D1",
    code: "",
    type: "flowchart",
    folderId: null,
    workspaceId: "6b0035ed9681f63044d91917",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    deletedAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  };
  if (createdBy !== undefined) raw.createdBy = createdBy;
  return raw;
}

function folderRaw(createdBy: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    id: "f1",
    name: "F1",
    parentId: null,
    workspaceId: "6b0035ed9681f63044d91917",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  if (createdBy !== undefined) raw.createdBy = createdBy;
  return raw;
}

function snapshot(raw: Record<string, unknown>): string {
  return JSON.stringify(raw);
}

describe("createdBy normalization (diagram)", () => {
  it("retains invalid non-null nonstring creators as the exact empty marker", () => {
    for (const createdBy of NONSTRING_INVALID) {
      const normalized = normalizeDiagramDocument(diagramRaw(createdBy));
      expect(normalized.createdBy, `${snapshot({ createdBy })} must become ""`).toBe("");
      expect(normalized.createdBy, "invalid marker must not be nullish").not.toBeUndefined();
      expect(normalized.createdBy, "invalid marker must not be null").not.toBeNull();
    }
  });

  it("keeps invalid strings byte-for-byte instead of trimming or rewriting them", () => {
    for (const createdBy of INVALID_STRINGS) {
      const normalized = normalizeDiagramDocument(diagramRaw(createdBy));
      expect(normalized.createdBy, `string ownership changed: ${JSON.stringify(createdBy)}`).toBe(
        createdBy,
      );
    }
  });

  it("preserves nullish creators and exact owner identifiers", () => {
    expect(normalizeDiagramDocument(diagramRaw(undefined)).createdBy).toBeUndefined();
    expect(normalizeDiagramDocument(diagramRaw(null)).createdBy).toBeUndefined();
    for (const owner of ["user-1", "6b0035ed9681f63044d91917", "admin@example.com"]) {
      expect(normalizeDiagramDocument(diagramRaw(owner)).createdBy).toBe(owner);
    }
  });

  it("is idempotent and never mutates the raw input", () => {
    for (const createdBy of [...NONSTRING_INVALID, ...INVALID_STRINGS, undefined, null]) {
      const raw = diagramRaw(createdBy);
      const before = snapshot(raw);
      const once = normalizeDiagramDocument(raw);
      const twice = normalizeDiagramDocument(once);
      expect(twice.createdBy, "invalid marker did not survive re-normalization").toBe(
        once.createdBy,
      );
      expect(twice, "second normalization changed the document").toEqual(once);
      expect(snapshot(raw), "normalization mutated the raw input").toBe(before);
      expect(typeof once.createdBy === "string" || once.createdBy === undefined).toBe(true);
    }
  });
});

describe("createdBy normalization (folder)", () => {
  it("retains invalid non-null nonstring creators as the exact empty marker", () => {
    for (const createdBy of NONSTRING_INVALID) {
      const normalized = normalizeFolder(folderRaw(createdBy));
      expect(normalized.createdBy, `${snapshot({ createdBy })} must become ""`).toBe("");
      expect(normalized.createdBy, "invalid marker must not be nullish").not.toBeUndefined();
      expect(normalized.createdBy, "invalid marker must not be null").not.toBeNull();
    }
  });

  it("keeps invalid strings byte-for-byte instead of trimming or rewriting them", () => {
    for (const createdBy of INVALID_STRINGS) {
      const normalized = normalizeFolder(folderRaw(createdBy));
      expect(normalized.createdBy, `string ownership changed: ${JSON.stringify(createdBy)}`).toBe(
        createdBy,
      );
    }
  });

  it("preserves nullish creators and exact owner identifiers", () => {
    expect(normalizeFolder(folderRaw(undefined)).createdBy).toBeUndefined();
    expect(normalizeFolder(folderRaw(null)).createdBy).toBeUndefined();
    for (const owner of ["user-1", "6b0035ed9681f63044d91917", "admin@example.com"]) {
      expect(normalizeFolder(folderRaw(owner)).createdBy).toBe(owner);
    }
  });

  it("is idempotent and never mutates the raw input", () => {
    for (const createdBy of [...NONSTRING_INVALID, ...INVALID_STRINGS, undefined, null]) {
      const raw = folderRaw(createdBy);
      const before = snapshot(raw);
      const once = normalizeFolder(raw);
      const twice = normalizeFolder(once);
      expect(twice.createdBy, "invalid marker did not survive re-normalization").toBe(
        once.createdBy,
      );
      expect(twice, "second normalization changed the folder").toEqual(once);
      expect(snapshot(raw), "normalization mutated the raw input").toBe(before);
      expect(typeof once.createdBy === "string" || once.createdBy === undefined).toBe(true);
    }
  });
});

const WORKSPACE = "6b0035ed9681f63044d91917";
const SCOPES: VisibilityScope[] = [
  { userId: "user-1", workspaceId: WORKSPACE, role: "member" },
  { userId: "user-1", workspaceId: WORKSPACE, role: "admin" },
  { userId: "user-1", workspaceId: WORKSPACE, role: "owner" },
  { userId: "other-user", workspaceId: "6af948aebc57a59c868280b9", role: "admin" },
];
const MALFORMED_WORKSPACE_IDS: unknown[] = [
  42,
  0,
  -1,
  3.14,
  false,
  true,
  {},
  [],
  { id: WORKSPACE },
];

function withWorkspaceId(
  raw: Record<string, unknown>,
  workspaceId: unknown,
): Record<string, unknown> {
  const copy = { ...raw };
  if (workspaceId === undefined) delete copy.workspaceId;
  else copy.workspaceId = workspaceId;
  return copy;
}

describe("workspaceId normalization (diagram)", () => {
  it("maps missing or nullish workspace ids to undefined and preserves strings", () => {
    for (const workspaceId of [undefined, null]) {
      const normalized = normalizeDiagramDocument(
        withWorkspaceId(diagramRaw("user-1"), workspaceId),
      );
      expect(normalized.workspaceId).toBeUndefined();
    }
    for (const workspaceId of ["", WORKSPACE, "not-a-hex-workspace", INVALID_WORKSPACE_ID]) {
      const normalized = normalizeDiagramDocument(
        withWorkspaceId(diagramRaw("user-1"), workspaceId),
      );
      expect(normalized.workspaceId).toBe(workspaceId);
    }
  });

  it("preserves malformed non-string workspace ids as a non-matching sentinel", () => {
    for (const workspaceId of MALFORMED_WORKSPACE_IDS) {
      for (const createdBy of ["user-1", undefined]) {
        const normalized = normalizeDiagramDocument(
          withWorkspaceId(diagramRaw(createdBy), workspaceId),
        );
        expect(normalized.workspaceId).toBe(INVALID_WORKSPACE_ID);
        expect(normalized.workspaceId).not.toBeUndefined();
        for (const scope of SCOPES) {
          expect(
            canAccessResource(scope, normalized),
            `${JSON.stringify({ workspaceId, createdBy, role: scope.role })}`,
          ).toBe(false);
        }
        expect(normalizeDiagramDocument(normalized).workspaceId).toBe(INVALID_WORKSPACE_ID);
      }
    }
  });
});

describe("workspaceId normalization (folder)", () => {
  it("maps missing or nullish workspace ids to undefined and preserves strings", () => {
    for (const workspaceId of [undefined, null]) {
      const normalized = normalizeFolder(withWorkspaceId(folderRaw("user-1"), workspaceId));
      expect(normalized.workspaceId).toBeUndefined();
    }
    for (const workspaceId of ["", WORKSPACE, "not-a-hex-workspace", INVALID_WORKSPACE_ID]) {
      const normalized = normalizeFolder(withWorkspaceId(folderRaw("user-1"), workspaceId));
      expect(normalized.workspaceId).toBe(workspaceId);
    }
  });

  it("preserves malformed non-string workspace ids as a non-matching sentinel", () => {
    for (const workspaceId of MALFORMED_WORKSPACE_IDS) {
      for (const createdBy of ["user-1", undefined]) {
        const normalized = normalizeFolder(withWorkspaceId(folderRaw(createdBy), workspaceId));
        expect(normalized.workspaceId).toBe(INVALID_WORKSPACE_ID);
        expect(normalized.workspaceId).not.toBeUndefined();
        for (const scope of SCOPES) {
          expect(
            canAccessResource(scope, normalized),
            `${JSON.stringify({ workspaceId, createdBy, role: scope.role })}`,
          ).toBe(false);
        }
        expect(normalizeFolder(normalized).workspaceId).toBe(INVALID_WORKSPACE_ID);
      }
    }
  });
});

describe("hydrated domain types", () => {
  it("keeps the hydrated createdBy type string-or-undefined", () => {
    const diagram: DiagramDocument = normalizeDiagramDocument(diagramRaw(false));
    const folder: Folder = normalizeFolder(folderRaw({ id: "u" }));
    expect(diagram.createdBy).toBe("");
    expect(folder.createdBy).toBe("");
  });
});

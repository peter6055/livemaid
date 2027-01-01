import { describe, it, expect } from "vitest";
import {
  MAX_CODE_BYTES,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  applyHistoryPatch,
  assertPublishableHistory,
  historyBytes,
  parseHistoryPatch,
  resolveStarTransition,
  retainHistoryPrefix,
  validateStoredHistory,
  HistoryRequestError,
  StoredHistoryError,
} from "@/lib/api/diagramHistory";
import type { DiagramDocument, VersionHistoryEntry } from "@/lib/api/storageTypes";
import { StorageMutationError } from "@/lib/api/storageTypes";

function entry(index: number, overrides: Partial<VersionHistoryEntry> = {}): VersionHistoryEntry {
  return {
    id: `h${index}`,
    code: `code-${index}`,
    timestamp: "2020-01-01T00:00:00.000Z",
    label: `H${index}`,
    starred: false,
    ...overrides,
  };
}

function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to throw");
}

function makeDiagram(overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id: "diagram-1",
    name: "Alpha",
    createdAt: "2026-07-08T10:00:00.000Z",
    updatedAt: "2026-07-08T12:00:00.000Z",
    deletedAt: null,
    code: "flowchart TD\n  A --> B",
    type: "flowchart",
    folderId: null,
    subPages: [],
    comments: [],
    versionHistory: [],
    ...overrides,
  };
}

describe("stored history validation", () => {
  it("bounds history without inventing provenance", () => {
    const history = [
      entry(0, { code: "x".repeat(MAX_CODE_BYTES) }),
      ...Array.from({ length: MAX_HISTORY_ENTRIES - 1 }, (_, index) => entry(index + 1)),
    ];
    const snapshot = structuredClone(history);

    validateStoredHistory(history);
    expect(history).toEqual(snapshot);
    expect(retainHistoryPrefix(history)).toHaveLength(MAX_HISTORY_ENTRIES);
  });

  it("rejects a snapshot code one byte over the decoded limit", () => {
    expect(() =>
      validateStoredHistory([entry(0, { code: "x".repeat(MAX_CODE_BYTES + 1) })]),
    ).toThrow(StoredHistoryError);
  });

  it("rejects malformed stored snapshots before trimming", () => {
    const history = [entry(0), entry(1), { id: "h2", code: "x", timestamp: "not-a-date" } as never];
    expect(() => validateStoredHistory(history)).toThrow(StoredHistoryError);
    expect(history[2]).toMatchObject({ id: "h2", timestamp: "not-a-date" });
  });

  it("rejects non-arrays, duplicates, extra fields and out-of-contract values", () => {
    const invalid: unknown[] = [
      null,
      {},
      "history",
      [entry(0), entry(0)],
      [{ ...entry(0), authorId: "victim" }],
      [{ ...entry(0), id: "bad/id" }],
      [{ ...entry(0), timestamp: "2020-01-01T00:00:00Z" }],
      [{ ...entry(0), label: 7 }],
      [{ ...entry(0), starred: "true" }],
    ];
    for (const value of invalid) {
      expect(() => validateStoredHistory(value)).toThrow(StoredHistoryError);
    }
  });

  it("accepts an existing long stored snapshot label unchanged", () => {
    const label = "x".repeat(257);
    const history = [entry(0, { label })];
    const snapshot = structuredClone(history);

    validateStoredHistory(history);
    expect(history).toEqual(snapshot);
    expect(history[0].label).toBe(label);
  });

  it("rejects a stored snapshot label that is not a string", () => {
    expect(() => validateStoredHistory([entry(0, { label: 7 as never })])).toThrow(
      StoredHistoryError,
    );
  });

  it("rejects a non-array publication and an oversized legacy array", () => {
    const base = makeDiagram();
    expect(() =>
      assertPublishableHistory(
        { ...base, versionHistory: null as unknown as VersionHistoryEntry[] },
        false,
      ),
    ).toThrow(StoredHistoryError);
    expect(() =>
      assertPublishableHistory(
        {
          ...base,
          versionHistory: Array.from({ length: MAX_HISTORY_ENTRIES + 1 }, (_, i) => entry(i)),
        },
        false,
      ),
    ).toThrow(StoredHistoryError);
    expect(() => assertPublishableHistory({ ...base, versionHistory: [entry(0)] }, true)).toThrow(
      StoredHistoryError,
    );
  });

  it("keeps the newest entries that fit the serialized byte budget", () => {
    const history = Array.from({ length: 100 }, (_, index) =>
      entry(index, { code: "😀".repeat(6000) }),
    );
    const retained = retainHistoryPrefix([entry(-1, { code: "newest" }), ...history]);
    expect(retained[0].id).toBe("h-1");
    expect(retained.length).toBeLessThan(100);
    expect(historyBytes(retained)).toBeLessThanOrEqual(MAX_HISTORY_BYTES);
    // Retained tuples are returned unchanged.
    expect(retained[1]).toEqual(history[0]);
  });
});

describe("history metadata command", () => {
  it("parses only the allowed metadata fields", () => {
    expect(parseHistoryPatch({ historyPatch: { id: "h0", label: "  name  " } })).toEqual({
      id: "h0",
      label: "name",
    });
    expect(parseHistoryPatch({ historyPatch: { id: "h0", label: null } })).toEqual({
      id: "h0",
      label: null,
    });
    expect(parseHistoryPatch({ historyPatch: { id: "h0", starred: false } })).toEqual({
      id: "h0",
      starred: false,
    });
    expect(parseHistoryPatch({})).toBeNull();
  });

  it("rejects provenance fields, empty/unknown shapes and bad types", () => {
    const invalid = [
      { historyPatch: { id: "h0" } },
      { historyPatch: { id: "h0", code: "forged" } },
      { historyPatch: { id: "h0", timestamp: "1999-01-01T00:00:00.000Z" } },
      { historyPatch: { id: "h0", label: 1 } },
      { historyPatch: { id: "h0", starred: 1 } },
      { historyPatch: { id: "" } },
      { historyPatch: [] },
      { historyPatch: "x" },
      { historyPatch: { id: "h0", label: "x".repeat(257) } },
    ];
    for (const body of invalid) {
      expect(errorOf(() => parseHistoryPatch(body))).toMatchObject({
        name: "HistoryRequestError",
        status: 400,
      });
    }
  });

  it("rejects a new rename label longer than 256 characters", () => {
    expect(
      errorOf(() => parseHistoryPatch({ historyPatch: { id: "h0", label: "x".repeat(257) } })),
    ).toMatchObject({ name: "HistoryRequestError", status: 400 });
  });

  it("changes only supplied fields and keeps provenance", () => {
    const history = [entry(0), entry(1)];
    const patched = applyHistoryPatch(history, { id: "h1", label: "renamed" });
    expect(patched[1]).toEqual({ ...entry(1), label: "renamed" });
    expect(patched[1].code).toBe(history[1].code);
    expect(patched[1].timestamp).toBe(history[1].timestamp);
    expect(history[1].label).toBe("H1");
  });

  it("404s an unknown id", () => {
    try {
      applyHistoryPatch([entry(0)], { id: "missing", starred: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(HistoryRequestError);
      expect(error).toMatchObject({ status: 404, message: "History entry not found" });
    }
  });
});

describe("server star transition", () => {
  it("derives, keeps and clears server timestamps", () => {
    expect(resolveStarTransition(false, null, true, true).starredAt).toEqual(expect.any(String));
    expect(resolveStarTransition(true, "2026-07-01T09:00:00.000Z", true, true).starredAt).toBe(
      "2026-07-01T09:00:00.000Z",
    );
    expect(
      resolveStarTransition(true, "2026-07-01T09:00:00.000Z", true, false).starredAt,
    ).toBeNull();
    expect(resolveStarTransition(true, "2026-07-01T09:00:00.000Z", false, undefined)).toEqual({
      starred: true,
      starredAt: "2026-07-01T09:00:00.000Z",
    });
  });

  it("503s a repeat star with a missing/invalid stored timestamp", () => {
    expect(() => resolveStarTransition(true, null, true, true)).toThrow(StorageMutationError);
    expect(() => resolveStarTransition(true, "not-a-date", true, true)).toThrow(
      StorageMutationError,
    );
  });
});

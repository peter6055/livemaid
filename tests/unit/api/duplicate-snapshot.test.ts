// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  clearDuplicateSnapshot,
  isDuplicatePayload,
  readDuplicateSnapshot,
  saveDuplicateSnapshot,
} from "@/lib/api/duplicateSnapshot";
import { ownerKey, type ClientOwner } from "@/lib/clientIdentity";

const OWNER_A: ClientOwner = { deploymentId: "dep1", userId: "user-a", workspaceId: "ws-1" };
const OWNER_B: ClientOwner = { deploymentId: "dep1", userId: "user-b", workspaceId: "ws-1" };

const payload = {
  name: "Diagram (Copy)",
  code: "flowchart TD\nA-->B",
  type: "flowchart",
  folderId: null,
};

beforeEach(() => {
  window.localStorage.clear();
});

describe("duplicate snapshot v2", () => {
  it("round-trips a valid owner/source/token payload", () => {
    expect(saveDuplicateSnapshot(OWNER_A, "source-1", "t1", payload)).toBe(true);
    expect(readDuplicateSnapshot(OWNER_A, "source-1", "t1")).toEqual(payload);
  });

  it("rejects another owner's or another source's token", () => {
    saveDuplicateSnapshot(OWNER_A, "source-1", "t1", payload);

    expect(readDuplicateSnapshot(OWNER_B, "source-1", "t1")).toBeNull();
    expect(readDuplicateSnapshot(OWNER_A, "source-2", "t1")).toBeNull();
  });

  it("rejects missing or invalid fields", () => {
    expect(isDuplicatePayload({ ...payload, name: undefined })).toBe(false);
    expect(isDuplicatePayload({ ...payload, code: 42 })).toBe(false);
    expect(isDuplicatePayload({ ...payload, folderId: 7 })).toBe(false);
    expect(isDuplicatePayload(null)).toBe(false);
    expect(isDuplicatePayload("string")).toBe(false);
  });

  it("returns null for invalid JSON, missing tokens and mismatched envelopes", () => {
    saveDuplicateSnapshot(OWNER_A, "source-1", "bad", payload);
    const key = Object.keys(localStorage).find((k) => k.startsWith("livemaid:duplicate:v2:"))!;
    localStorage.setItem(key, "{not json");
    expect(readDuplicateSnapshot(OWNER_A, "source-1", "bad")).toBeNull();
    expect(readDuplicateSnapshot(OWNER_A, "source-1", null)).toBeNull();
    expect(readDuplicateSnapshot(OWNER_A, "source-1", undefined)).toBeNull();
  });

  it("does not adopt a legacy unowned snapshot and removes it", () => {
    window.localStorage.setItem("livemaid:duplicate:legacy", JSON.stringify(payload));

    expect(readDuplicateSnapshot(OWNER_A, "source-1", "legacy")).toBeNull();
    expect(window.localStorage.getItem("livemaid:duplicate:legacy")).toBeNull();
  });

  it("clears a stored snapshot for one owner", () => {
    saveDuplicateSnapshot(OWNER_A, "source-1", "t2", payload);
    saveDuplicateSnapshot(OWNER_B, "source-1", "t2", payload);

    clearDuplicateSnapshot(OWNER_A, "t2");

    expect(readDuplicateSnapshot(OWNER_A, "source-1", "t2")).toBeNull();
    expect(readDuplicateSnapshot(OWNER_B, "source-1", "t2")).toEqual(payload);
  });

  it("clears a captured user's snapshots across workspace tuples only", () => {
    const otherWorkspace: ClientOwner = { ...OWNER_A, workspaceId: "ws-2" };
    saveDuplicateSnapshot(OWNER_A, "source-1", "t3", payload);
    saveDuplicateSnapshot(otherWorkspace, "source-1", "t4", payload);
    saveDuplicateSnapshot(OWNER_B, "source-1", "t5", payload);

    clearDuplicateSnapshot(OWNER_A, null);

    expect(readDuplicateSnapshot(OWNER_A, "source-1", "t3")).toBeNull();
    expect(readDuplicateSnapshot(otherWorkspace, "source-1", "t4")).toBeNull();
    expect(readDuplicateSnapshot(OWNER_B, "source-1", "t5")).toEqual(payload);
  });

  it("stores the v2 owner key in the envelope", () => {
    saveDuplicateSnapshot(OWNER_A, "source-1", "t6", payload);
    const raw = Object.keys(localStorage)
      .filter((k) => k.startsWith("livemaid:duplicate:v2:"))
      .map((k) => JSON.parse(localStorage.getItem(k)!))[0];
    expect(raw.ownerKey).toBe(ownerKey(OWNER_A));
    expect(raw.sourceDiagramId).toBe("source-1");
  });
});

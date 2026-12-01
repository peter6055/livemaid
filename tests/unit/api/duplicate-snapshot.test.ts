// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  clearDuplicateSnapshot,
  isDuplicatePayload,
  readDuplicateSnapshot,
} from "@/lib/api/duplicateSnapshot";

const payload = {
  name: "Diagram (Copy)",
  code: "flowchart TD\nA-->B",
  type: "flowchart",
  folderId: null,
};

beforeEach(() => {
  window.localStorage.clear();
});

describe("duplicate snapshot", () => {
  it("round-trips a valid payload through localStorage", () => {
    window.localStorage.setItem("livemaid:duplicate:t1", JSON.stringify(payload));

    expect(readDuplicateSnapshot("t1")).toEqual(payload);
  });

  it("rejects missing or invalid fields", () => {
    expect(isDuplicatePayload({ ...payload, name: undefined })).toBe(false);
    expect(isDuplicatePayload({ ...payload, code: 42 })).toBe(false);
    expect(isDuplicatePayload({ ...payload, folderId: 7 })).toBe(false);
    expect(isDuplicatePayload(null)).toBe(false);
    expect(isDuplicatePayload("string")).toBe(false);
  });

  it("returns null for invalid JSON and a missing token", () => {
    window.localStorage.setItem("livemaid:duplicate:bad", "{not json");

    expect(readDuplicateSnapshot("bad")).toBeNull();
    expect(readDuplicateSnapshot(null)).toBeNull();
    expect(readDuplicateSnapshot(undefined)).toBeNull();
  });

  it("returns null for an unknown token", () => {
    expect(readDuplicateSnapshot("unknown")).toBeNull();
  });

  it("clears a stored snapshot", () => {
    window.localStorage.setItem("livemaid:duplicate:t2", JSON.stringify(payload));

    clearDuplicateSnapshot("t2");

    expect(window.localStorage.getItem("livemaid:duplicate:t2")).toBeNull();
    expect(readDuplicateSnapshot("t2")).toBeNull();
  });
});

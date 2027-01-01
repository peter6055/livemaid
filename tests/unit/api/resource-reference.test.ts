import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/routeAuth", () => ({
  RouteAuthError: class RouteAuthError extends Error {
    constructor(
      message: string,
      public status: number,
      public reason?: string,
    ) {
      super(message);
      this.name = "RouteAuthError";
    }
  },
}));

import { readResourceReference } from "@/lib/api/resourceReference";
import { MAX_FILE_ID_LENGTH } from "@/lib/api/limits";

const invalid = (value: unknown) => {
  try {
    return { threw: false as const, value: readResourceReference({ parentId: value }, "parentId") };
  } catch (error) {
    return {
      threw: true as const,
      error: error as { status?: number; message?: string },
    };
  }
};

describe("readResourceReference", () => {
  it("distinguishes omitted, root and file-safe references", () => {
    expect(readResourceReference({}, "folderId")).toBeUndefined();
    expect(readResourceReference({ name: "x" }, "folderId")).toBeUndefined();
    // Only an own key counts; an inherited value is not part of the JSON body.
    expect(readResourceReference(Object.create({ folderId: "inherited" }), "folderId")).toBe(
      undefined,
    );
    expect(readResourceReference({ folderId: null }, "folderId")).toBeNull();
    expect(readResourceReference({ parentId: null }, "parentId")).toBeNull();
    expect(readResourceReference({ folderId: "Abc_123-xyz" }, "folderId")).toBe("Abc_123-xyz");
    expect(readResourceReference({ parentId: "UPPER" }, "parentId")).toBe("UPPER");
    expect(readResourceReference({ folderId: "lower" }, "folderId")).toBe("lower");
    expect(readResourceReference({ folderId: "a".repeat(MAX_FILE_ID_LENGTH) }, "folderId")).toBe(
      "a".repeat(MAX_FILE_ID_LENGTH),
    );
  });

  it("rejects supplied malformed references without coercion", () => {
    for (const value of [
      "",
      " ",
      " padded",
      "padded ",
      "../escape",
      "a/b",
      "a b",
      "a.b",
      "é",
      "a".repeat(MAX_FILE_ID_LENGTH + 1),
      0,
      123,
      false,
      true,
      {},
      [],
      ["valid"],
      { id: "valid" },
    ]) {
      const result = invalid(value);
      expect(result.threw, `${JSON.stringify(value)} was coerced`).toBe(true);
      if (!result.threw) continue;
      expect(result.error.status).toBe(400);
      expect(result.error.message).toBe("Invalid parentId");
    }
  });
});

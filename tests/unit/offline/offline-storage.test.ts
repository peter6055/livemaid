// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  saveOfflineEdit,
  getOfflineEdit,
  clearOfflineEdit,
  clearOwnerOfflineEdits,
  type OfflineEdit,
} from "@/lib/offlineStorage";
import { ownerKey, type ClientOwner } from "@/lib/clientIdentity";

const OWNER_A: ClientOwner = { deploymentId: "dep1", userId: "user-a", workspaceId: "ws-1" };
const OWNER_B: ClientOwner = { deploymentId: "dep1", userId: "user-b", workspaceId: "ws-1" };
const OWNER_A_OTHER_WS: ClientOwner = {
  deploymentId: "dep1",
  userId: "user-a",
  workspaceId: "ws-2",
};

const edit = (overrides: Partial<OfflineEdit> = {}): OfflineEdit => ({
  ownerKey: ownerKey(OWNER_A),
  diagramId: "doc-1",
  baseCode: "graph TD\n  A --> B",
  pendingCode: "graph TD\n  A --> B\n  B --> C",
  updatedAt: 1700000000000,
  ...overrides,
});

describe("offlineStorage v2", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("round-trips an owner-scoped offline edit", () => {
    const value = edit();
    expect(saveOfflineEdit(OWNER_A, value)).toBe(true);
    expect(getOfflineEdit(OWNER_A, "doc-1")).toEqual(value);
  });

  it("overwrites a previous edit for the same owner/diagram", () => {
    saveOfflineEdit(OWNER_A, edit({ pendingCode: "v1" }));
    expect(saveOfflineEdit(OWNER_A, edit({ pendingCode: "v2", updatedAt: 2 }))).toBe(true);
    expect(getOfflineEdit(OWNER_A, "doc-1")?.pendingCode).toBe("v2");
  });

  it("keys edits per owner and per diagram id", () => {
    saveOfflineEdit(OWNER_A, edit());
    saveOfflineEdit(OWNER_A, edit({ diagramId: "doc-2", pendingCode: "other" }));
    saveOfflineEdit(OWNER_B, edit({ pendingCode: "secret" }));

    expect(getOfflineEdit(OWNER_A, "doc-1")?.pendingCode).not.toBe("other");
    expect(getOfflineEdit(OWNER_A, "doc-2")?.pendingCode).toBe("other");
    expect(getOfflineEdit(OWNER_B, "doc-1")?.pendingCode).toBe("secret");
  });

  it("never returns another owner's edit for the same diagram", () => {
    saveOfflineEdit(OWNER_B, edit({ pendingCode: "b-secret" }));
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
  });

  it("deletes legacy unowned keys without adopting them", () => {
    localStorage.setItem(
      "livemaid:offline-edit:doc-1",
      JSON.stringify({
        diagramId: "doc-1",
        baseCode: "old-base",
        pendingCode: "legacy-pending",
        updatedAt: 1,
      }),
    );

    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
    expect(localStorage.getItem("livemaid:offline-edit:doc-1")).toBeNull();
  });

  it("returns null for a mismatched ownerKey inside the envelope", () => {
    saveOfflineEdit(OWNER_A, edit());
    const key = Object.keys(localStorage).find((k) => k.startsWith("livemaid:offline-edit:v2:"))!;
    localStorage.setItem(key, JSON.stringify(edit({ ownerKey: ownerKey(OWNER_B) })));
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
  });

  it("returns null for non-finite updatedAt", () => {
    saveOfflineEdit(OWNER_A, edit());
    const key = Object.keys(localStorage).find((k) => k.startsWith("livemaid:offline-edit:v2:"))!;
    localStorage.setItem(key, JSON.stringify(edit({ updatedAt: Number.POSITIVE_INFINITY })));
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
  });

  it("returns null for corrupt JSON or an unexpected shape", () => {
    saveOfflineEdit(OWNER_A, edit());
    const key = Object.keys(localStorage).find((k) => k.startsWith("livemaid:offline-edit:v2:"))!;
    localStorage.setItem(key, "{not json");
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
    localStorage.setItem(key, JSON.stringify({ nope: 1 }));
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
  });

  it("returns null for a missing edit", () => {
    expect(getOfflineEdit(OWNER_A, "missing")).toBeNull();
  });

  it("returns false when localStorage is unavailable and stores nothing", () => {
    const original = window.localStorage;
    const throwingSet = vi.fn(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    const throwingStorage = new Proxy(original, {
      get: (target, prop, receiver) =>
        prop === "setItem" ? throwingSet : Reflect.get(target, prop, receiver),
    });
    Object.defineProperty(window, "localStorage", { value: throwingStorage, configurable: true });
    try {
      expect(saveOfflineEdit(OWNER_A, edit())).toBe(false);
      expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
    } finally {
      Object.defineProperty(window, "localStorage", { value: original, configurable: true });
    }
  });

  it("clears one owner's edit without touching another owner", () => {
    saveOfflineEdit(OWNER_A, edit());
    saveOfflineEdit(OWNER_B, edit({ pendingCode: "b" }));
    clearOfflineEdit(OWNER_A, "doc-1");
    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
    expect(getOfflineEdit(OWNER_B, "doc-1")?.pendingCode).toBe("b");
  });

  it("clear is a no-op when nothing is cached", () => {
    expect(() => clearOfflineEdit(OWNER_A, "doc-1")).not.toThrow();
  });

  it("clears one captured user across workspace tuples but not other users", () => {
    saveOfflineEdit(OWNER_A, edit());
    saveOfflineEdit(OWNER_A_OTHER_WS, edit({ pendingCode: "other-ws" }));
    saveOfflineEdit(OWNER_B, edit({ pendingCode: "b" }));

    clearOwnerOfflineEdits(OWNER_A);

    expect(getOfflineEdit(OWNER_A, "doc-1")).toBeNull();
    expect(getOfflineEdit(OWNER_A_OTHER_WS, "doc-1")).toBeNull();
    expect(getOfflineEdit(OWNER_B, "doc-1")?.pendingCode).toBe("b");
  });
});

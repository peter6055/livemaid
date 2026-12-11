// @vitest-environment node
import { describe, it, expect } from "vitest";
import { assertClientOwner, ClientOwnerError, CLIENT_OWNER_HEADER } from "@/lib/auth/clientOwner";
import { ownerKey, type ClientOwner } from "@/lib/clientIdentity";

const OWNER: ClientOwner = { deploymentId: "dep-1", userId: "user-a", workspaceId: "ws-1" };

function requestWith(headers: Record<string, string>): Request {
  return new Request("https://app.example/api/diagrams/1", { method: "PUT", headers });
}

describe("assertClientOwner", () => {
  it("accepts the exact server-derived owner key", () => {
    expect(() =>
      assertClientOwner(requestWith({ [CLIENT_OWNER_HEADER]: ownerKey(OWNER) }), OWNER, true),
    ).not.toThrow();
  });

  it("rejects a missing header on mutations with the dedicated 409 owner_changed", () => {
    try {
      assertClientOwner(requestWith({}), OWNER, true);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ClientOwnerError);
      expect((error as ClientOwnerError).status).toBe(409);
      expect((error as ClientOwnerError).code).toBe("owner_changed");
    }
  });

  it("rejects malformed, duplicate, wrong-deployment and wrong-workspace headers", () => {
    const cases = [
      "not-json",
      JSON.stringify([OWNER.deploymentId, OWNER.userId]),
      JSON.stringify({ deploymentId: OWNER.deploymentId, userId: OWNER.userId }),
      `${ownerKey(OWNER)},${ownerKey(OWNER)}`,
      ownerKey({ ...OWNER, deploymentId: "other-dep" }),
      ownerKey({ ...OWNER, workspaceId: "ws-2" }),
      ownerKey({ ...OWNER, workspaceId: null }),
    ];
    for (const value of cases) {
      expect(() =>
        assertClientOwner(requestWith({ [CLIENT_OWNER_HEADER]: value }), OWNER, true),
      ).toThrow(ClientOwnerError);
    }
  });

  it("allows ordinary headerless reads but rejects a mismatched read header", () => {
    expect(() => assertClientOwner(requestWith({}), OWNER, false)).not.toThrow();
    expect(() =>
      assertClientOwner(
        requestWith({ [CLIENT_OWNER_HEADER]: ownerKey({ ...OWNER, userId: "user-b" }) }),
        OWNER,
        false,
      ),
    ).toThrow(ClientOwnerError);
  });
});

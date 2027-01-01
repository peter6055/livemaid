// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  captureClientLifetime,
  finishClientLogout,
  beginClientLogout,
  handleClientIdentityHint,
  installClientIdentity,
  invalidateClientIdentity,
  isCurrentClientLifetime,
  isCurrentLogoutTransition,
  ownerKey,
  resumeClientIdentity,
  revalidateClientIdentity,
  setClientIdentityBroadcaster,
  type ClientOwner,
} from "@/lib/clientIdentity";
import { ClientIdentityProvider, useClientIdentity } from "@/lib/clientIdentityProvider";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A: ClientOwner = { deploymentId: "dep", userId: "user-a", workspaceId: "ws" };
const B: ClientOwner = { deploymentId: "dep", userId: "user-b", workspaceId: "ws" };

beforeEach(() => {
  vi.unstubAllGlobals();
  installClientIdentity(A, "workspace");
});

afterEach(() => {
  setClientIdentityBroadcaster(null);
  vi.unstubAllGlobals();
});

describe("client identity runtime", () => {
  it("invalidates generations across A → B → A so old lifetimes never revive", () => {
    const a1 = captureClientLifetime()!;
    expect(isCurrentClientLifetime(a1)).toBe(true);

    installClientIdentity(B, "workspace");
    const b = captureClientLifetime()!;
    expect(isCurrentClientLifetime(a1)).toBe(false);
    expect(isCurrentClientLifetime(b)).toBe(true);

    installClientIdentity(A, "workspace");
    const a2 = captureClientLifetime()!;
    expect(isCurrentClientLifetime(a1)).toBe(false);
    expect(isCurrentClientLifetime(b)).toBe(false);
    expect(isCurrentClientLifetime(a2)).toBe(true);
    expect(a2.generation).toBeGreaterThan(a1.generation);
    expect(ownerKey(a2.owner)).toBe(ownerKey(A));
  });

  it("aborts the previous lifetime signal and keeps generation memory-only", () => {
    const a1 = captureClientLifetime()!;
    invalidateClientIdentity("identity");
    expect(a1.signal.aborted).toBe(true);
    expect(captureClientLifetime()).toBeNull();

    installClientIdentity(A, "workspace");
    expect(captureClientLifetime()!.generation).toBeGreaterThan(a1.generation);
  });

  it("treats broadcast/storage hints as invalidation only, never as identity", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const a1 = captureClientLifetime()!;
    handleClientIdentityHint();

    // The hint invalidated the old generation but did not adopt any pushed owner.
    expect(isCurrentClientLifetime(a1)).toBe(false);
    expect(captureClientLifetime()).toBeNull();

    await act(async () => {
      resolveFetch(
        new Response(JSON.stringify({ owner: B }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only the server answer establishes B.
    expect(captureClientLifetime()?.owner.userId).toBe("user-b");
    expect(fetchMock).toHaveBeenCalledWith("/api/client-owner", {
      credentials: "same-origin",
      cache: "no-store",
    });
  });

  it("binds a logout transition to the invalidated generation and rejects it on identity change", () => {
    const transition = beginClientLogout()!;
    expect(isCurrentLogoutTransition(transition)).toBe(true);
    expect(captureClientLifetime()).toBeNull();

    installClientIdentity(B, "workspace");
    expect(isCurrentLogoutTransition(transition)).toBe(false);

    const second = beginClientLogout()!;
    finishClientLogout(second, "complete");
    expect(captureClientLifetime()).toBeNull();
    expect(isCurrentLogoutTransition(second)).toBe(false);
  });

  it("does not capture a retained owner during BFCache resume until the server confirms it", async () => {
    const before = captureClientLifetime()!;
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    resumeClientIdentity();
    expect(before.signal.aborted).toBe(true);
    expect(captureClientLifetime()).toBeNull();

    resolveFetch(
      new Response(JSON.stringify({ owner: A }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() => expect(captureClientLifetime()?.owner.userId).toBe("user-a"));
  });

  it("does not rebroadcast identity hints back to other tabs after external revalidation", async () => {
    const broadcast = vi.fn();
    setClientIdentityBroadcaster(broadcast);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ owner: A }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    handleClientIdentityHint();
    await vi.waitFor(() => expect(captureClientLifetime()?.owner.userId).toBe("user-a"));
    expect(broadcast).not.toHaveBeenCalled();

    await revalidateClientIdentity();
    expect(captureClientLifetime()?.owner.userId).toBe("user-a");
  });
});

describe("ClientIdentityProvider hydration gate", () => {
  it("does not expose a lifetime while identity is unvalidated", () => {
    const seen: Array<{ owner: string | null; status: string; lifetime: boolean }> = [];
    function Probe() {
      const identity = useClientIdentity();
      seen.push({
        owner: identity.owner ? ownerKey(identity.owner) : null,
        status: identity.status,
        lifetime: captureClientLifetime() !== null,
      });
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          ClientIdentityProvider,
          { initialOwner: null, mode: "workspace" },
          createElement(Probe),
        ),
      );
    });
    act(() => {
      root.unmount();
    });
    container.remove();

    const last = seen[seen.length - 1];
    expect(last.owner).toBeNull();
    expect(last.status).toBe("anonymous");
    expect(last.lifetime).toBe(false);
  });
});

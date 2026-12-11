// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    parse: vi.fn(async () => true),
    render: vi.fn(async () => ({ svg: "<svg/>" })),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/lib/api/storage", () => ({}));

import { toast } from "sonner";
import { useEditorState, type OfflineConflict } from "@/hooks/useEditorState";
import { saveOfflineEdit, getOfflineEdit } from "@/lib/offlineStorage";
import {
  getClientIdentitySnapshot,
  installClientIdentity,
  ownerKey,
  type ClientOwner,
} from "@/lib/clientIdentity";
import { ClientIdentityProvider } from "@/lib/clientIdentityProvider";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DIAGRAM_ID = "test-diagram";
const STORAGE_URL = `/api/diagrams/${DIAGRAM_ID}`;
const OWNER: ClientOwner = { deploymentId: "dep", userId: "user-a", workspaceId: "ws-1" };
const OTHER_OWNER: ClientOwner = { deploymentId: "dep", userId: "user-b", workspaceId: "ws-1" };

type Hook = ReturnType<typeof useEditorState>;

// ── Hand-rolled renderHook harness (no @testing-library/react) ───────────────

let unmountCurrent: (() => void) | null = null;

function renderHook(): { result: { current: Hook }; setDocumentId: (id: string) => void } {
  const result: { current: Hook | null } = { current: null };
  const Probe = ({ documentId }: { documentId: string }) => {
    result.current = useEditorState(documentId);
    return null;
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const setDocumentId = (documentId: string) => {
    act(() => {
      root.render(
        createElement(
          ClientIdentityProvider,
          { initialOwner: OWNER, mode: "standalone" },
          createElement(Probe, { documentId }),
        ),
      );
    });
  };
  setDocumentId(DIAGRAM_ID);
  unmountCurrent = () => {
    act(() => {
      root.unmount();
    });
    container.remove();
    unmountCurrent = null;
  };
  return { result: result as { current: Hook }, setDocumentId };
}

// ── fetch + connectivity harness ─────────────────────────────────────────────

const net = {
  // fetch-level network cut: requests throw while true (browser status may still say online)
  offline: false,
  // server-responded failure mode for PUT (non-ok status), distinct from a network throw
  failPutStatus: null as number | null,
  failGetStatus: null as number | null,
  getWorkspaceDenied: false,
  holdGet: false,
  gatedGets: [] as Array<() => void>,
  serverDoc: null as Record<string, unknown> | null,
  putBodies: [] as Array<{ code: string; expectedCode?: string }>,
  // When true, PUT responses are held until `releasePuts()` — models an older PUT completing
  // after a newer save has already failed and cached its code.
  holdPut: false,
  releasePutStatus: null as number | null,
  gatedPuts: [] as Array<() => void>,
};

function makeDoc(code: string): Record<string, unknown> {
  return {
    id: DIAGRAM_ID,
    name: "Test",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    deletedAt: null,
    code,
    type: "flowchart",
    folderId: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  };
}

function makeResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, headers: new Headers(), json: async () => body } as Response;
}

/** Releases every PUT the server is holding (see `net.holdPut`). */
function releasePuts(): void {
  const resolvers = net.gatedPuts.splice(0);
  resolvers.forEach((r) => r());
}

function installFetch(initialCode: string): void {
  net.serverDoc = makeDoc(initialCode);
  net.putBodies = [];
  net.failPutStatus = null;
  net.failGetStatus = null;
  net.getWorkspaceDenied = false;
  net.holdGet = false;
  net.gatedGets = [];
  net.holdPut = false;
  net.releasePutStatus = null;
  net.gatedPuts = [];
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (net.offline) throw new TypeError("Failed to fetch");
    if (![STORAGE_URL, "/api/diagrams/second-diagram"].includes(String(url))) {
      throw new Error(`unexpected url: ${String(url)}`);
    }
    const method = init?.method ?? "GET";
    if (method === "GET") {
      const response =
        net.failGetStatus !== null
          ? makeResponse({}, false, net.failGetStatus)
          : makeResponse(net.serverDoc);
      if (net.getWorkspaceDenied) response.headers.set("x-livemaid-workspace-denied", "1");
      if (net.holdGet) {
        return new Promise<Response>((resolve) => net.gatedGets.push(() => resolve(response)));
      }
      return response;
    }
    if (method === "PUT") {
      if (net.failPutStatus !== null) {
        return makeResponse({ error: "boom" }, false, net.failPutStatus);
      }
      const body = JSON.parse(String(init?.body)) as { code: string; expectedCode?: string };
      // Mirrors the real route's conditional update: a code write whose expectedCode no longer
      // matches the stored code is rejected with 409 + the current doc.
      const apply = (): Response => {
        const server = net.serverDoc as Record<string, unknown>;
        if (typeof body.expectedCode === "string" && body.expectedCode !== server.code) {
          return makeResponse(server, false, 409);
        }
        net.putBodies.push(body);
        net.serverDoc = { ...server, code: body.code };
        return makeResponse(net.serverDoc);
      };
      if (net.holdPut) {
        return new Promise<Response>((resolve) =>
          net.gatedPuts.push(() =>
            resolve(
              net.releasePutStatus === null
                ? apply()
                : makeResponse(
                    net.releasePutStatus === 409 ? { error: "owner_changed" } : {},
                    false,
                    net.releasePutStatus,
                  ),
            ),
          ),
        );
      }
      return apply();
    }
    throw new Error(`unexpected method: ${method}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

/** Flips the browser connectivity status (navigator.onLine + online/offline events). */
function setBrowserOnline(online: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { value: online, configurable: true });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

async function flush(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function loadDoc(): Promise<{ result: { current: Hook } }> {
  const h = renderHook();
  await flush(700); // initial GET + the artificial min-load delay in fetchDoc
  return h;
}

function seedCache(baseCode: string, pendingCode: string): void {
  saveOfflineEdit(OWNER, {
    ownerKey: ownerKey(OWNER),
    diagramId: DIAGRAM_ID,
    baseCode,
    pendingCode,
    updatedAt: Date.now(),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  net.offline = false;
  net.failPutStatus = null;
  net.serverDoc = null;
  net.putBodies = [];
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});

afterEach(() => {
  unmountCurrent?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // jsdom's navigator object is shared across tests in this file — drop the stubbed
  // onLine own-property so the next test mounts with the default (online) status.
  Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
  window.localStorage.clear();
});

describe("useEditorState offline editing + sync-on-reconnect", () => {
  it("caches an edit made offline after the debounce, without attempting a PUT", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    expect(result.current.code).toBe("SERVER_V1");

    act(() => {
      setBrowserOnline(false); // user goes offline during the debounce window
    });
    act(() => {
      result.current.handleCodeChange("OFFLINE_V1");
    });
    await flush(1600);

    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toEqual({
      ownerKey: ownerKey(OWNER),
      diagramId: DIAGRAM_ID,
      baseCode: "SERVER_V1",
      pendingCode: "OFFLINE_V1",
      updatedAt: expect.any(Number),
    });
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(net.putBodies).toHaveLength(0);
  });

  it("auto-saves via PUT when online and leaves no cache entry", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    act(() => {
      result.current.handleCodeChange("V2");
    });
    await flush(1600);

    expect(net.putBodies).toEqual([{ code: "V2", expectedCode: "SERVER_V1" }]);
    expect(result.current.doc?.code).toBe("V2");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
  });

  it("caches locally and stays dirty when the PUT request throws mid-flight", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    act(() => {
      net.offline = true; // browser still reports online; fetch will throw
    });
    act(() => {
      result.current.handleCodeChange("V3");
    });
    await flush(1600);

    expect(net.putBodies).toHaveLength(0);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toEqual({
      ownerKey: ownerKey(OWNER),
      diagramId: DIAGRAM_ID,
      baseCode: "SERVER_V1",
      pendingCode: "V3",
      updatedAt: expect.any(Number),
    });
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
      "Offline: changes saved locally and will sync when reconnected",
    );
  });

  it("restores a cached edit on load and replays it via PUT when back online with unchanged server", async () => {
    installFetch("BASE");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true; // fully offline reload — initial GET throws

    const { result } = await loadDoc();
    expect(result.current.code).toBe("PENDING");
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);

    net.offline = false; // connectivity returns
    act(() => {
      setBrowserOnline(true);
    });
    await flush(200);

    expect(net.putBodies).toEqual([{ code: "PENDING", expectedCode: "BASE" }]);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
    expect(result.current.code).toBe("PENDING");
    expect(result.current.doc?.code).toBe("PENDING");
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Back online — your changes are synced");
  });

  it("surfaces a conflict instead of a PUT when the server changed while offline", async () => {
    installFetch("CHANGED_ON_SERVER");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true;

    const { result } = await loadDoc();
    expect(result.current.code).toBe("PENDING");

    net.offline = false;
    act(() => {
      setBrowserOnline(true);
    });
    await flush(200);

    const conflict: OfflineConflict | null = result.current.conflict;
    expect(conflict).toEqual({
      baseCode: "BASE",
      pendingCode: "PENDING",
      serverCode: "CHANGED_ON_SERVER",
    });
    expect(net.putBodies).toHaveLength(0);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).not.toBeNull();
    expect(result.current.syncing).toBe(false);
  });

  it("resolveConflict('mine') pushes the pending code and clears the conflict", async () => {
    installFetch("CHANGED_ON_SERVER");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true;

    const { result } = await loadDoc();

    net.offline = false;
    act(() => {
      setBrowserOnline(true);
    });
    await flush(200);
    expect(result.current.conflict).not.toBeNull();

    act(() => {
      void result.current.resolveConflict("mine");
    });
    await flush(200);

    expect(net.putBodies).toEqual([{ code: "PENDING", expectedCode: "CHANGED_ON_SERVER" }]);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.conflict).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
    expect(result.current.doc?.code).toBe("PENDING");
  });

  it("restores the pending code when the initial fetch fails with a cache present", async () => {
    installFetch("SERVER_V1");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true; // initial GET throws

    const { result } = await loadDoc();

    expect(result.current.code).toBe("PENDING");
    expect(result.current.notFound).toBe(false);
    expect(result.current.offlinePending).toBe(true);
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });

  it("marks an open document unavailable on save while retaining its draft and stopping retries", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    net.failPutStatus = 404;

    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1600);

    expect(result.current.unavailable).toBe(true);
    expect(result.current.notFound).toBe(false);
    expect(result.current.code).toBe("DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(window.__livemaidHasUnsavedWork).toBe(true);
    const calls = vi.mocked(fetch).mock.calls.length;
    act(() => result.current.handleCodeChange("NEWER_DRAFT"));
    await act(async () => {
      expect(await result.current.rollbackToCode("NEWEST_DRAFT")).toBe("failed");
    });
    await flush(70000);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(calls);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("NEWEST_DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
  });

  it("stops reconnect attempts when an open document becomes unavailable", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    act(() => setBrowserOnline(false));
    act(() => result.current.handleCodeChange("OFFLINE_DRAFT"));
    await flush(1600);

    net.failPutStatus = 404;
    act(() => setBrowserOnline(true));
    await flush(200);

    expect(result.current.unavailable).toBe(true);
    expect(result.current.code).toBe("OFFLINE_DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("OFFLINE_DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    const putCalls = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT");
    const calls = putCalls().length;
    act(() => setBrowserOnline(false));
    act(() => setBrowserOnline(true));
    await flush(70000);
    expect(putCalls()).toHaveLength(calls);
  });

  it("dismisses a conflict and retains pending work when its resolution is unavailable", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    act(() => setBrowserOnline(false));
    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1600);
    net.serverDoc = makeDoc("SERVER_CHANGED");
    act(() => setBrowserOnline(true));
    await flush(200);
    expect(result.current.conflict).not.toBeNull();
    act(() => result.current.handleCodeChange("NEWER_DRAFT"));

    net.failPutStatus = 404;
    await act(async () => result.current.resolveConflict("mine"));
    expect(result.current.unavailable).toBe(true);
    expect(result.current.conflict).toBeNull();
    expect(result.current.code).toBe("NEWER_DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("NEWER_DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(vi.mocked(toast.error)).not.toHaveBeenCalledWith("Failed to sync — still offline");
    const putCalls = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT");
    const calls = putCalls().length;
    act(() => setBrowserOnline(false));
    act(() => setBrowserOnline(true));
    await flush(70000);
    expect(putCalls()).toHaveLength(calls);
  });

  it.each(["focus", "pageshow", "visibilitychange"])(
    "rechecks an open document when the editor receives %s",
    async (event) => {
      installFetch("SERVER_V1");
      const { result } = await loadDoc();
      expect(result.current.code).toBe("SERVER_V1");
      expect(result.current.notFound).toBe(false);

      net.failGetStatus = 404;
      act(() => (event === "visibilitychange" ? document : window).dispatchEvent(new Event(event)));
      await flush(700);

      expect(result.current.unavailable).toBe(true);
      expect(result.current.notFound).toBe(false);
      expect(result.current.code).toBe("SERVER_V1");
      expect(result.current.doc?.code).toBe("SERVER_V1");
    },
  );

  it("shows not found for an initially missing document without a draft", async () => {
    installFetch("SERVER_V1");
    net.failGetStatus = 404;
    const { result } = await loadDoc();
    expect(result.current.notFound).toBe(true);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.code).toBe("");
    expect(result.current.doc).toBeNull();
  });

  it("restores a cached draft as unavailable when the document is missing", async () => {
    installFetch("SERVER_V1");
    seedCache("BASE", "PRIVATE_DRAFT");
    net.failGetStatus = 404;
    const { result } = await loadDoc();
    expect(result.current.notFound).toBe(false);
    expect(result.current.unavailable).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.code).toBe("PRIVATE_DRAFT");
    expect(result.current.conflict).toBeNull();
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("PRIVATE_DRAFT");
    act(() => result.current.handleCodeChange("SHOULD_NOT_APPEAR"));
    expect(result.current.code).toBe("PRIVATE_DRAFT");
    act(() => setBrowserOnline(false));
    act(() => setBrowserOnline(true));
    await flush(70000);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(
      0,
    );
    unmountCurrent?.();
    const reloaded = await loadDoc();
    expect(reloaded.result.current.unavailable).toBe(true);
    expect(reloaded.result.current.notFound).toBe(false);
    expect(reloaded.result.current.code).toBe("PRIVATE_DRAFT");
  });

  it("marks a missing document unavailable and retains its draft when the editor regains focus", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    act(() => result.current.handleCodeChange("PRIVATE_DRAFT"));
    net.failGetStatus = 404;

    act(() => window.dispatchEvent(new Event("focus")));
    await flush(0);

    expect(result.current.notFound).toBe(false);
    expect(result.current.unavailable).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.statusChecking).toBe(false);
    expect(result.current.code).toBe("PRIVATE_DRAFT");
    expect(result.current.conflict).toBeNull();
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("PRIVATE_DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    await flush(2000);
    expect(net.putBodies).toHaveLength(0);
  });

  it("blocks edits and deduplicates entry checks while a request is pending", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    net.holdGet = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("pageshow"));
      document.dispatchEvent(new Event("visibilitychange"));
      result.current.handleCodeChange("BLOCKED");
    });
    expect(net.gatedGets).toHaveLength(1);
    expect(result.current.statusChecking).toBe(true);
    await act(async () => expect(await result.current.rollbackToCode("BLOCKED")).toBe("cancelled"));
    expect(result.current.code).toBe("SERVER_V1");
    act(() => net.gatedGets.splice(0).forEach((release) => release()));
    await flush(0);
    expect(result.current.statusChecking).toBe(false);
    act(() => result.current.handleCodeChange("ALLOWED"));
    expect(result.current.code).toBe("ALLOWED");
  });

  it.each(["server error", "network error"])(
    "keeps the editor unchanged on a %s",
    async (failure) => {
      installFetch("SERVER_V1");
      const { result } = await loadDoc();
      if (failure === "server error") net.failGetStatus = 503;
      else net.offline = true;
      act(() => window.dispatchEvent(new Event("focus")));
      await flush(0);
      expect(result.current.code).toBe("SERVER_V1");
      expect(result.current.doc?.code).toBe("SERVER_V1");
      expect(result.current.notFound).toBe(false);
      expect(result.current.statusChecking).toBe(false);
    },
  );

  it.each([401, 403])(
    "invalidates identity on entry status %s when access is denied",
    async (status) => {
      installFetch("SERVER_V1");
      const { result } = await loadDoc();
      net.failGetStatus = status;
      net.getWorkspaceDenied = status === 403;
      act(() => window.dispatchEvent(new Event("focus")));
      await flush(0);
      expect(getClientIdentitySnapshot().owner).toBeNull();
      expect(result.current.code).toBe("");
    },
  );

  it("keeps identity and reports an ordinary forbidden entry check", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    net.failGetStatus = 403;
    act(() => window.dispatchEvent(new Event("focus")));
    await flush(0);
    expect(getClientIdentitySnapshot().owner).toEqual(OWNER);
    expect(result.current.code).toBe("SERVER_V1");
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Failed to load diagram");
  });

  it("resumes a pending save delayed by an entry check", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    act(() => result.current.handleCodeChange("DRAFT"));
    net.holdGet = true;
    act(() => window.dispatchEvent(new Event("focus")));
    await flush(1600);
    expect(net.putBodies).toHaveLength(0);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
    act(() => net.gatedGets.splice(0).forEach((release) => release()));
    await flush(0);
    expect(net.putBodies).toEqual([{ code: "DRAFT", expectedCode: "BASE" }]);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
  });

  it("ignores an entry check for a previous document", async () => {
    installFetch("FIRST");
    const { result, setDocumentId } = renderHook();
    await flush(700);
    net.failGetStatus = 404;
    net.holdGet = true;
    act(() => window.dispatchEvent(new Event("focus")));
    expect(net.gatedGets).toHaveLength(1);
    net.holdGet = false;
    net.failGetStatus = null;
    net.serverDoc = makeDoc("SECOND");
    setDocumentId("second-diagram");
    await flush(700);
    act(() => net.gatedGets.splice(0).forEach((release) => release()));
    await flush(0);
    expect(result.current.notFound).toBe(false);
    expect(result.current.code).toBe("SECOND");
  });

  it("ignores a save that completes after an entry check finds a draft unavailable", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    net.holdPut = true;
    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1500);
    expect(net.gatedPuts).toHaveLength(1);
    net.failGetStatus = 404;
    act(() => window.dispatchEvent(new Event("focus")));
    await flush(0);
    act(() => releasePuts());
    await flush(0);
    expect(result.current.notFound).toBe(false);
    expect(result.current.unavailable).toBe(true);
    expect(result.current.doc?.code).toBe("BASE");
    expect(result.current.code).toBe("DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
  });

  it("ignores a late successful save after the document becomes unavailable", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    net.holdPut = true;
    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1500);
    expect(net.gatedPuts).toHaveLength(1);

    net.failPutStatus = 404;
    await act(async () => result.current.rollbackToCode("DRAFT"));
    expect(result.current.unavailable).toBe(true);
    act(() => releasePuts());
    await flush(200);

    expect(result.current.doc?.code).toBe("BASE");
    expect(result.current.code).toBe("DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
  });

  it("ignores a late successful reconnect after the document becomes unavailable", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    act(() => setBrowserOnline(false));
    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1600);
    net.holdPut = true;
    act(() => setBrowserOnline(true));
    await flush(200);
    expect(net.gatedPuts).toHaveLength(1);

    net.failPutStatus = 404;
    await act(async () => result.current.rollbackToCode("DRAFT"));
    expect(result.current.unavailable).toBe(true);
    act(() => releasePuts());
    await flush(200);
    expect(result.current.doc?.code).toBe("BASE");
    expect(result.current.code).toBe("DRAFT");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
  });

  it("keeps the dirty flag and shows the plain failure toast when the server responds non-ok", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    net.failPutStatus = 500;
    act(() => {
      result.current.handleCodeChange("V5");
    });
    await flush(1600);

    expect(result.current.unavailable).toBe(false);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("V5");
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Failed to auto-save");
  });

  it("syncs an offline edit via the in-memory fallback when localStorage persistence fails", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();

    // Break localStorage writes so the persistent cache can never be written; the hook must
    // retain the edit in memory and still replay it on reconnect.
    const original = window.localStorage;
    const throwing = new Proxy(original, {
      get: (t, p, r) =>
        p === "setItem"
          ? () => {
              throw new DOMException("QuotaExceededError", "QuotaExceededError");
            }
          : Reflect.get(t, p, r),
    });
    Object.defineProperty(window, "localStorage", { value: throwing, configurable: true });
    try {
      act(() => {
        setBrowserOnline(false); // browser offline — local cache path
      });
      act(() => {
        result.current.handleCodeChange("PENDING");
      });
      await flush(1600);

      expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull(); // persistence failed
      expect(result.current.offlinePending).toBe(true);

      act(() => {
        setBrowserOnline(true); // reconnect — triggers sync
      });
      await flush(200);

      expect(net.putBodies).toEqual([{ code: "PENDING", expectedCode: "BASE" }]);
      expect(result.current.hasUnsavedChangesRef.current).toBe(false);
    } finally {
      Object.defineProperty(window, "localStorage", { value: original, configurable: true });
    }
  });

  it("preserves a newer edit made during conflict resolution (dirty flag + cache kept)", async () => {
    installFetch("CHANGED_ON_SERVER");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true;

    const { result } = await loadDoc();

    net.offline = false;
    act(() => {
      setBrowserOnline(true);
    });
    await flush(200);
    expect(result.current.conflict).not.toBeNull();

    // User types a newer edit while the conflict is being resolved.
    act(() => {
      result.current.handleCodeChange("NEWER_EDIT");
    });
    act(() => {
      void result.current.resolveConflict("mine");
    });
    await flush(200);

    // PENDING was pushed to the server and the conflict dismissed...
    expect(net.putBodies).toEqual([{ code: "PENDING", expectedCode: "CHANGED_ON_SERVER" }]);
    expect(result.current.conflict).toBeNull();
    expect(result.current.doc?.code).toBe("PENDING");
    // ...but the newer local edit is preserved and still protected by the unload guard.
    expect(result.current.code).toBe("NEWER_EDIT");
    expect(result.current.offlinePending).toBe(true);
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
  });

  it("treats serverCode equal to pendingCode as an already-landed sync (no false conflict)", async () => {
    // The server already holds the pending edit — a prior PUT whose response was lost.
    installFetch("PENDING");
    seedCache("BASE", "PENDING");
    setBrowserOnline(false);
    net.offline = true;

    const { result } = await loadDoc();
    expect(result.current.code).toBe("PENDING");

    net.offline = false;
    act(() => {
      setBrowserOnline(true);
    });
    await flush(200);

    expect(result.current.conflict).toBeNull();
    expect(net.putBodies).toHaveLength(0); // no redundant PUT
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
  });

  it("auto-retries a cached edit after a network throw while still online (no reconnect event)", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    act(() => {
      net.offline = true; // fetch throws; navigator.onLine stays true
    });
    act(() => {
      result.current.handleCodeChange("V_THROW");
    });
    await flush(1600);

    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("V_THROW");
    expect(net.putBodies).toHaveLength(0);
    expect(result.current.offlinePending).toBe(true);

    // Server recovers WITHOUT any online/offline browser event — the bounded backoff
    // retry must replay the cached edit on its own.
    net.offline = false;
    await flush(2500); // first retry fires at 2s

    expect(net.putBodies).toEqual([{ code: "V_THROW", expectedCode: "SERVER_V1" }]);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Back online — your changes are synced");
  });

  it("surfaces a conflict when an offline edit reconnects within the debounce window (server changed during the outage)", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    act(() => {
      setBrowserOnline(false);
    });
    act(() => {
      result.current.handleCodeChange("OFFLINE_V1");
    });
    // Reconnect BEFORE the debounce fires — no cache entry exists yet, so the save goes out
    // as a normal (conditional) PUT, which the server must reject because it moved on.
    net.serverDoc = makeDoc("CHANGED_ON_SERVER");
    act(() => {
      setBrowserOnline(true);
    });
    await flush(1600);

    expect(result.current.conflict).toEqual({
      baseCode: "SERVER_V1",
      pendingCode: "OFFLINE_V1",
      serverCode: "CHANGED_ON_SERVER",
    });
    expect(net.putBodies).toHaveLength(0); // rejected 409 — never recorded as a save
    expect(net.serverDoc.code).toBe("CHANGED_ON_SERVER"); // server not clobbered
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(result.current.code).toBe("OFFLINE_V1");
  });

  it("preserves and rebases a newer cached edit when an older PUT completes late", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    // Save #1 ("V2") goes out but the server holds its response.
    net.holdPut = true;
    act(() => {
      result.current.handleCodeChange("V2");
    });
    await flush(1500);
    expect(net.gatedPuts).toHaveLength(1);

    // Save #2 ("V3") fires while #1 is in flight; the network throws so V3 is cached.
    act(() => {
      net.offline = true;
    });
    act(() => {
      result.current.handleCodeChange("V3");
    });
    await flush(1600);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toEqual({
      ownerKey: ownerKey(OWNER),
      diagramId: DIAGRAM_ID,
      baseCode: "SERVER_V1",
      pendingCode: "V3",
      updatedAt: expect.any(Number),
    });

    // The older PUT now completes — it must NOT wipe the newer cached edit.
    act(() => {
      net.offline = false;
      net.holdPut = false; // only save #1 was gated — later PUTs must go through
      releasePuts();
    });
    await flush(200);

    expect((net.serverDoc as Record<string, unknown>).code).toBe("V2"); // save #1 landed
    expect(result.current.code).toBe("V3"); // editor untouched
    expect(result.current.hasUnsavedChangesRef.current).toBe(true);
    expect(result.current.offlinePending).toBe(true);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toEqual({
      ownerKey: ownerKey(OWNER),
      diagramId: DIAGRAM_ID,
      baseCode: "V2", // rebased onto the newly confirmed server code
      pendingCode: "V3",
      updatedAt: expect.any(Number),
    });

    // The backoff retry then replays the rebased edit cleanly — no conflict.
    await flush(2500);
    expect(net.putBodies).toEqual([
      { code: "V2", expectedCode: "SERVER_V1" },
      { code: "V3", expectedCode: "V2" },
    ]);
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)).toBeNull();
    expect(result.current.offlinePending).toBe(false);
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
    expect(result.current.conflict).toBeNull();
  });
});

describe("useEditorState rollback acknowledgement", () => {
  it("reports success only after the conditional save lands", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.rollbackToCode("ROLLED_BACK");
    });

    expect(outcome).toBe("saved");
    expect(net.putBodies).toEqual([{ code: "ROLLED_BACK", expectedCode: "SERVER_V1" }]);
    expect(result.current.doc?.code).toBe("ROLLED_BACK");
    expect(result.current.hasUnsavedChangesRef.current).toBe(false);
  });

  it("reports a conflict on 409 without claiming success", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    net.serverDoc = makeDoc("MOVED");

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.rollbackToCode("ROLLED_BACK");
    });

    expect(outcome).toBe("conflict");
    expect(net.putBodies).toHaveLength(0);
    expect(result.current.conflict).not.toBeNull();
  });

  it("reports failure on a server error and on a network throw", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();
    net.failPutStatus = 503;

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.rollbackToCode("ROLLED_BACK");
    });
    expect(outcome).toBe("failed");

    net.failPutStatus = null;
    net.offline = true;
    await act(async () => {
      outcome = await result.current.rollbackToCode("ROLLED_BACK_AGAIN");
    });
    expect(outcome).toBe("offline");
  });
});

describe("useEditorState identity fencing", () => {
  it("still invalidates an owner-change response after a document becomes unavailable", async () => {
    installFetch("BASE");
    const { result } = await loadDoc();
    net.holdPut = true;
    act(() => result.current.handleCodeChange("DRAFT"));
    await flush(1500);
    net.failPutStatus = 404;
    await act(async () => result.current.rollbackToCode("DRAFT"));
    expect(result.current.unavailable).toBe(true);

    net.releasePutStatus = 409;
    act(() => releasePuts());
    await flush(200);
    expect(getClientIdentitySnapshot().owner).toBeNull();
    expect(result.current.code).toBe("");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("DRAFT");
  });

  it("resets availability for a new document and ignores a late 404 from the previous one", async () => {
    installFetch("FIRST");
    const { result, setDocumentId } = renderHook();
    await flush(700);
    net.holdPut = true;
    act(() => result.current.handleCodeChange("FIRST_DRAFT"));
    await flush(1500);
    expect(net.gatedPuts).toHaveLength(1);
    net.failPutStatus = 404;
    await act(async () => result.current.rollbackToCode("FIRST_DRAFT"));
    expect(result.current.unavailable).toBe(true);

    net.failPutStatus = null;
    net.serverDoc = makeDoc("SECOND");
    setDocumentId("second-diagram");
    await flush(700);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.code).toBe("SECOND");
    net.releasePutStatus = 404;
    act(() => releasePuts());
    await flush(200);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.code).toBe("SECOND");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("FIRST_DRAFT");
  });

  it("resets availability when the identity generation changes", async () => {
    installFetch("FIRST");
    const { result } = await loadDoc();
    net.failPutStatus = 404;
    act(() => result.current.handleCodeChange("FIRST_DRAFT"));
    await flush(1600);
    expect(result.current.unavailable).toBe(true);

    net.failPutStatus = null;
    net.serverDoc = makeDoc("OTHER_OWNER");
    act(() => installClientIdentity(OTHER_OWNER, "workspace"));
    await flush(700);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.code).toBe("OTHER_OWNER");
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("FIRST_DRAFT");
  });

  it("blanks the previous owner and never replays its draft for the new owner", async () => {
    installFetch("SERVER_V1");
    seedCache("BASE", "A_PENDING");
    setBrowserOnline(false);
    net.offline = true;

    const { result } = await loadDoc();
    expect(result.current.code).toBe("A_PENDING");

    // A validated B session replaces A: server now serves B's copy.
    net.offline = false;
    net.serverDoc = makeDoc("B_SERVER");
    act(() => {
      installClientIdentity(OTHER_OWNER, "workspace");
    });
    await flush(700);

    expect(result.current.code).toBe("B_SERVER");
    expect(getOfflineEdit(OTHER_OWNER, DIAGRAM_ID)).toBeNull();
    // A's retained draft is still A's, never relabelled B.
    expect(getOfflineEdit(OWNER, DIAGRAM_ID)?.pendingCode).toBe("A_PENDING");
  });

  it("fences a delayed PUT after an owner change (no stale Saved/toast/DOM)", async () => {
    installFetch("SERVER_V1");
    const { result } = await loadDoc();

    net.holdPut = true;
    act(() => {
      result.current.handleCodeChange("A_LATE");
    });
    await flush(1500);
    expect(net.gatedPuts).toHaveLength(1);

    net.serverDoc = makeDoc("B_SERVER");
    act(() => {
      installClientIdentity(OTHER_OWNER, "workspace");
    });
    await flush(700);
    expect(result.current.code).toBe("B_SERVER");

    // The old owner's PUT completes late; it must not touch B's DOM/toast/cache.
    act(() => {
      net.holdPut = false;
      releasePuts();
    });
    await flush(200);

    expect(result.current.code).toBe("B_SERVER");
    expect(getOfflineEdit(OTHER_OWNER, DIAGRAM_ID)).toBeNull();
    expect(vi.mocked(toast.success)).not.toHaveBeenCalledWith(
      "Back online — your changes are synced",
    );
  });
});

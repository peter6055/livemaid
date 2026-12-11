import { describe, it, expect, vi, afterEach } from "vitest";
import { apiFetch } from "@/lib/api/client";
import {
  captureClientLifetime,
  invalidateClientIdentity,
  installClientIdentity,
  type ClientLifetime,
} from "@/lib/clientIdentity";

const assign = vi.fn();

afterEach(() => {
  vi.unstubAllGlobals();
  assign.mockReset();
});

function stubBrowser(
  status: number,
  pathname = "/livemaid/dashboard",
  headers?: HeadersInit,
  search = "",
) {
  vi.stubGlobal("window", {
    __APP_BASE__: "/livemaid",
    location: { assign, pathname, search, href: `https://example.test${pathname}` },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status, headers })),
  );
}

describe("apiFetch", () => {
  it("redirects to the login page with a session-expired reason on 401", async () => {
    stubBrowser(401);

    const res = await apiFetch("http://localhost/api/diagrams");

    expect(res.status).toBe(401);
    expect(assign).toHaveBeenCalledWith("/livemaid/login?reason=expired&redirect=%2Fdashboard");
  });

  it("preserves the original query string in the redirect target", async () => {
    stubBrowser(401, "/livemaid/dashboard", undefined, "?tab=recent");

    await apiFetch("http://localhost/api/diagrams");

    expect(assign).toHaveBeenCalledWith(
      "/livemaid/login?reason=expired&redirect=%2Fdashboard%3Ftab%3Drecent",
    );
  });

  it("navigates once when several requests expire together", async () => {
    stubBrowser(401);

    await Promise.all([
      apiFetch("http://localhost/api/diagrams"),
      apiFetch("http://localhost/api/folders"),
    ]);

    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("does not reload the login page when one of its own requests returns 401", async () => {
    stubBrowser(401, "/livemaid/login");

    const res = await apiFetch("http://localhost/api/preferences");

    expect(res.status).toBe(401);
    expect(assign).not.toHaveBeenCalled();
  });

  it("redirects to the restricted page only when the API marks a workspace denial", async () => {
    stubBrowser(403, "/livemaid/dashboard", { "x-livemaid-workspace-denied": "1" });

    const res = await apiFetch("http://localhost/api/diagrams");

    expect(res.status).toBe(403);
    expect(assign).toHaveBeenCalledWith("/livemaid/restricted");
  });

  it("does not navigate on an ordinary 403 (demo read-only, validation)", async () => {
    stubBrowser(403);

    const res = await apiFetch("http://localhost/api/diagrams");

    expect(res.status).toBe(403);
    expect(assign).not.toHaveBeenCalled();
  });

  it("does not reload the restricted page on another denial", async () => {
    stubBrowser(403, "/livemaid/restricted", { "x-livemaid-workspace-denied": "1" });

    const res = await apiFetch("http://localhost/api/diagrams");

    expect(res.status).toBe(403);
    expect(assign).not.toHaveBeenCalled();
  });

  it("leaves other responses untouched and passes init through", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("window", {
      __APP_BASE__: "",
      location: { assign, pathname: "/", href: "https://example.test/" },
    });
    vi.stubGlobal("fetch", fetchMock);

    const init: RequestInit = { method: "POST", body: "{}" };
    const res = await apiFetch("http://localhost/api/diagrams", init);

    expect(res.status).toBe(200);
    expect(assign).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("http://localhost/api/diagrams", init);
  });

  it("fences a stale captured lifetime before any fetch", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    installClientIdentity({ deploymentId: "dep", userId: "a", workspaceId: "ws" }, "workspace");
    const stale = captureClientLifetime();
    invalidateClientIdentity("identity");

    await expect(
      apiFetch("http://localhost/api/diagrams/1", undefined, stale ?? undefined),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the captured owner header, never a newly-current owner", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("window", {
      __APP_BASE__: "/livemaid",
      location: {
        assign,
        pathname: "/dashboard",
        search: "",
        href: "https://example.test/dashboard",
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    installClientIdentity({ deploymentId: "dep", userId: "a", workspaceId: "ws" }, "workspace");
    const lifetime = captureClientLifetime() as ClientLifetime;

    await apiFetch("http://localhost/api/diagrams/1", undefined, lifetime);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get("x-livemaid-owner")).toBe(lifetime.ownerKey);
  });

  it("does not navigate the new owner on a stale 401", async () => {
    let release!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal("window", {
      __APP_BASE__: "/livemaid",
      location: {
        assign,
        pathname: "/dashboard",
        search: "",
        href: "https://example.test/dashboard",
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    installClientIdentity({ deploymentId: "dep", userId: "a", workspaceId: "ws" }, "workspace");
    const lifetime = captureClientLifetime() as ClientLifetime;

    const pending = apiFetch("http://localhost/api/diagrams/1", undefined, lifetime);
    invalidateClientIdentity("identity");
    release(new Response(null, { status: 401 }));

    const res = await pending;
    expect(res.status).toBe(401);
    expect(assign).not.toHaveBeenCalled();
  });
});

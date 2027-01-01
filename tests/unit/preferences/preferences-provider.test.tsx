// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesProvider, usePreferences } from "@/lib/preferences/provider";
import { PREFERENCE_DEFAULTS, type UserPreferences } from "@/lib/preferences/core";
import {
  captureClientLifetime,
  installClientIdentity,
  invalidateClientIdentity,
  type ClientOwner,
} from "@/lib/clientIdentity";

// A controllable stand-in for next-themes: `theme` is the live setting, `setTheme` records what
// the provider asks it to apply without feeding the value back (the provider must not rely on it).
const themeMock = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  setTheme: vi.fn<(value: string) => void>(),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: themeMock.theme, setTheme: themeMock.setTheme }),
}));

const LOCAL: ClientOwner = { deploymentId: "dep", userId: "local", workspaceId: null };
const A: ClientOwner = { deploymentId: "dep", userId: "user-a", workspaceId: "ws-a" };
const B: ClientOwner = { deploymentId: "dep", userId: "user-b", workspaceId: "ws-b" };

function projection(owner: ClientOwner): string {
  return JSON.stringify([owner.deploymentId, owner.userId, null]);
}
const cacheKey = (owner: ClientOwner) =>
  `livemaid:preferences:v2:${encodeURIComponent(projection(owner))}`;
const pendingKey = (owner: ClientOwner) =>
  `livemaid:preferences:pending:v2:${encodeURIComponent(projection(owner))}`;

function envelope(owner: ClientOwner, patch: Partial<UserPreferences>) {
  return JSON.stringify({ ownerKey: projection(owner), patch });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let preferences: ReturnType<typeof usePreferences>;
let root: ReturnType<typeof createRoot>;
let gets: ReturnType<typeof deferred<Response>>[];
let patches: {
  body: Partial<UserPreferences>;
  headers: Headers;
  response: ReturnType<typeof deferred<Response>>;
}[];

function Consumer() {
  const value = usePreferences();
  useEffect(() => {
    preferences = value;
  });
  return null;
}

function installOwner(owner: ClientOwner | null) {
  invalidateClientIdentity("identity");
  if (owner) installClientIdentity(owner, owner.workspaceId ? "workspace" : "standalone");
}

async function mount(owner: ClientOwner | null = LOCAL) {
  installOwner(owner);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <PreferencesProvider ownerId={owner?.userId ?? null}>
        <Consumer />
      </PreferencesProvider>,
    );
  });
}

/** Drive an identity change while the provider stays mounted (unit-level generation fencing). */
async function switchOwner(owner: ClientOwner) {
  await act(async () => installClientIdentity(owner, "workspace"));
}

async function hydrate(stored = true, prefs = PREFERENCE_DEFAULTS) {
  await act(async () => gets.at(-1)!.resolve(Response.json({ preferences: prefs, stored })));
}

async function tick() {
  await act(async () => vi.advanceTimersByTimeAsync(500));
}

async function acknowledge(index: number, status = 200) {
  await act(async () => patches[index].response.resolve(Response.json({}, { status })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  themeMock.theme = "system";
  themeMock.setTheme.mockClear();
  gets = [];
  patches = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") {
        const response = deferred<Response>();
        gets.push(response);
        return response.promise;
      }
      const response = deferred<Response>();
      patches.push({
        body: JSON.parse(init.body as string),
        headers: new Headers(init.headers),
        response,
      });
      return response.promise;
    }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  invalidateClientIdentity("identity");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("preference synchronization", () => {
  it("saves a consent revocation and another edit made while an older write is in flight", async () => {
    await mount();
    await hydrate();
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    expect(patches[0].body).toEqual({ usageAnalytics: true });
    // The queued write carries the captured user-projected owner, not the workspace tuple.
    expect(patches[0].headers.get("x-livemaid-owner")).toBe(projection(LOCAL));

    await act(async () => {
      preferences.update("usageAnalytics", false);
      preferences.update("viewMode", "list");
    });
    await acknowledge(0);
    await tick();
    expect(patches[1]?.body).toEqual({ usageAnalytics: false, viewMode: "list" });
    await acknowledge(1);
    expect(preferences.prefs).toMatchObject({ usageAnalytics: false, viewMode: "list" });
  });

  it("serializes A → B → A edits even when both debounce windows elapse during writes", async () => {
    await mount();
    await hydrate();
    await act(async () => preferences.update("theme", "dark"));
    await tick();
    await act(async () => preferences.update("theme", "light"));
    await tick();
    expect(patches.map((patch) => patch.body)).toEqual([{ theme: "dark" }]);
    await acknowledge(0);
    expect(patches[1].body).toEqual({ theme: "light" });
    await act(async () => preferences.update("theme", "dark"));
    await tick();
    expect(patches).toHaveLength(2);
    await acknowledge(1);
    expect(patches[2].body).toEqual({ theme: "dark" });
    await acknowledge(2);
    expect(preferences.prefs.theme).toBe("dark");
  });

  it("retries failed changes together with the next edit", async () => {
    await mount();
    await hydrate();
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    await acknowledge(0, 503);
    await act(async () => preferences.update("debugReporting", true));
    await tick();
    expect(patches[1].body).toEqual({ usageAnalytics: true, debugReporting: true });
    await acknowledge(1);
    await act(async () => root.unmount());
    gets = [];
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, usageAnalytics: true, debugReporting: true });
    expect(preferences.prefs).toMatchObject({ usageAnalytics: true, debugReporting: true });
    expect(patches).toHaveLength(2);
  });

  it("seeds a new account with this session's consent only, then saves an in-flight revocation", async () => {
    localStorage.setItem(
      cacheKey(LOCAL),
      envelope(LOCAL, { ...PREFERENCE_DEFAULTS, theme: "dark", debugReporting: true }),
    );
    // Obsolete ownerId-only keys are deleted on sight, never adopted.
    localStorage.setItem(
      "livemaid:preferences:pending:local",
      JSON.stringify({ debugReporting: true }),
    );
    await mount();
    expect(localStorage.getItem("livemaid:preferences:pending:local")).toBeNull();
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    expect(patches).toHaveLength(0);
    await hydrate(false);
    expect(patches[0].body).toMatchObject({ theme: "dark", usageAnalytics: true });
    expect(patches[0].body).not.toHaveProperty("debugReporting");

    await act(async () => preferences.update("usageAnalytics", false));
    await tick();
    expect(patches).toHaveLength(1);
    await acknowledge(0);
    expect(patches[1].body).toEqual({ usageAnalytics: false });
    await acknowledge(1);
    expect(preferences.prefs).toMatchObject({ usageAnalytics: false, debugReporting: false });
  });

  it("saves consent first chosen while the new-account seed is in flight", async () => {
    await mount();
    await hydrate(false);
    expect(patches[0].body).not.toHaveProperty("usageAnalytics");
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    expect(patches).toHaveLength(1);
    await acknowledge(0);
    expect(patches[1].body).toEqual({ usageAnalytics: true });
    await acknowledge(1);
    expect(preferences.prefs.usageAnalytics).toBe(true);
  });

  it("replays the latest queued consent after a failed write and a reload", async () => {
    await mount();
    await hydrate();
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    await act(async () => preferences.update("usageAnalytics", false));
    await acknowledge(0, 503);
    await act(async () => root.unmount());
    gets = [];
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, usageAnalytics: true });
    expect(patches[1].body).toEqual({ usageAnalytics: false });
    expect(preferences.prefs.usageAnalytics).toBe(false);
    await acknowledge(1);
  });

  it("keeps local editing and retry available when the initial GET fails", async () => {
    await mount();
    await act(async () => gets[0].resolve(Response.json({}, { status: 503 })));
    await act(async () => preferences.update("viewMode", "list"));
    await tick();
    expect(patches[0].body).toEqual({ viewMode: "list" });
    await acknowledge(0);
    expect(preferences.prefs.viewMode).toBe("list");
  });

  it("never carries one account's cache, consent, or outbox into the next account", async () => {
    localStorage.setItem(
      cacheKey(A),
      envelope(A, { ...PREFERENCE_DEFAULTS, debugReporting: true }),
    );
    localStorage.setItem(pendingKey(A), envelope(A, { debugReporting: true }));

    await mount(A);
    await hydrate(true);
    await tick();
    expect(patches[0].body).toEqual({ debugReporting: true });
    await acknowledge(0, 503);
    await act(async () => root.unmount());

    gets = [];
    await mount(B);
    expect(preferences.prefs.debugReporting).toBe(false);
    await hydrate(true, { ...PREFERENCE_DEFAULTS, debugReporting: false });
    await tick();

    expect(preferences.prefs.debugReporting).toBe(false);
    // user-a's failed consent patch is never replayed onto user-b.
    expect(patches).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(pendingKey(A)) ?? "null")).toEqual({
      ownerKey: projection(A),
      patch: { debugReporting: true },
    });
    expect(localStorage.getItem(pendingKey(B))).toBeNull();
    expect(localStorage.getItem("livemaid:preferences:pending")).toBeNull();
  });

  it("reads no preference key and issues no request without an owner", async () => {
    const consented = envelope(LOCAL, {
      ...PREFERENCE_DEFAULTS,
      usageAnalytics: true,
      debugReporting: true,
    });
    localStorage.setItem("livemaid:preferences", consented);
    localStorage.setItem(cacheKey(LOCAL), consented);

    await mount(null);

    expect(preferences.hydrated).toBe(true);
    expect(preferences.prefs).toEqual(PREFERENCE_DEFAULTS);
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem("livemaid:preferences:pending:null")).toBeNull();
    // No owner: nothing is read, so the other user's envelope survives untouched.
    expect(localStorage.getItem(cacheKey(LOCAL))).toBe(consented);
  });

  it("ignores stale GET, PATCH and finally across owner generations", async () => {
    await mount(A);
    const lifetimeA = captureClientLifetime()!;

    // A's GET is still in flight when the server identity becomes B.
    await switchOwner(B);
    await act(async () =>
      gets[0].resolve(
        Response.json({
          preferences: { ...PREFERENCE_DEFAULTS, usageAnalytics: true },
          stored: true,
        }),
      ),
    );
    expect(preferences.prefs).toEqual(PREFERENCE_DEFAULTS);
    await hydrate(true, { ...PREFERENCE_DEFAULTS, viewMode: "list" });
    expect(preferences.prefs.viewMode).toBe("list");
    expect(preferences.prefs.usageAnalytics).toBe(false);

    // A new A generation queues a PATCH; B arriving while it is in flight must not acknowledge it.
    await switchOwner(A);
    await hydrate(true, { ...PREFERENCE_DEFAULTS, viewMode: "list" });
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();
    const patchA = patches[0];
    expect(patchA.body).toEqual({ usageAnalytics: true });

    await switchOwner(B);
    expect(captureClientLifetime()!.owner.userId).toBe("user-b");
    await act(async () => patchA.response.resolve(Response.json({}, { status: 200 })));
    await tick();

    expect(preferences.prefs.usageAnalytics).toBe(false);
    expect(preferences.prefs.viewMode).toBe("list");
    expect(JSON.parse(localStorage.getItem(pendingKey(A)) ?? "null")).toEqual({
      ownerKey: projection(A),
      patch: { usageAnalytics: true },
    });
    expect(lifetimeA.generation).toBeLessThan(captureClientLifetime()!.generation);
  });

  it("does not read a mismatched or obsolete owner envelope", async () => {
    // A correctly-keyed envelope whose payload belongs to someone else is not adopted.
    localStorage.setItem(
      cacheKey(LOCAL),
      JSON.stringify({
        ownerKey: projection(A),
        patch: { ...PREFERENCE_DEFAULTS, usageAnalytics: true, debugReporting: true },
      }),
    );
    localStorage.setItem(
      pendingKey(LOCAL),
      JSON.stringify({ ownerKey: projection(A), patch: { usageAnalytics: true } }),
    );
    localStorage.setItem("livemaid:preferences:local", JSON.stringify({ usageAnalytics: true }));
    localStorage.setItem("livemaid:theme-chosen", "1");

    await mount(LOCAL);
    await hydrate(true);

    expect(preferences.prefs).toEqual(PREFERENCE_DEFAULTS);
    expect(localStorage.getItem("livemaid:preferences:local")).toBeNull();
    expect(localStorage.getItem("livemaid:theme-chosen")).toBe("1");
    // The stale outbox is neither sent nor adopted by this owner.
    await tick();
    expect(patches).toHaveLength(0);
  });

  it("merges another tab's pending outbox fields instead of overwriting them", async () => {
    await mount();
    await hydrate();
    // Another mounted tab queues a field after this provider read its initial outbox.
    localStorage.setItem(pendingKey(LOCAL), envelope(LOCAL, { debugReporting: true }));

    await act(async () => preferences.update("viewMode", "list"));
    await tick();
    expect(patches[0].body).toEqual({ debugReporting: true, viewMode: "list" });
    expect(JSON.parse(localStorage.getItem(pendingKey(LOCAL)) ?? "null")).toEqual({
      ownerKey: projection(LOCAL),
      patch: { debugReporting: true, viewMode: "list" },
    });

    await acknowledge(0);
    expect(localStorage.getItem(pendingKey(LOCAL))).toBeNull();
  });

  it("retains pending edits when localStorage fails", async () => {
    const storage = window.localStorage;
    const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      if (key.includes("pending")) throw new DOMException("QuotaExceededError");
      Storage.prototype.setItem.call(storage, key, value);
    });

    await mount();
    await hydrate();
    await act(async () => preferences.update("usageAnalytics", true));
    await tick();

    expect(patches[0].body).toEqual({ usageAnalytics: true });
    await acknowledge(0);
    expect(preferences.prefs.usageAnalytics).toBe(true);
    setItem.mockRestore();
  });
});

describe("theme restore", () => {
  it("restores the stored theme once and never re-applies it later", async () => {
    themeMock.theme = "light";
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, theme: "dark" });

    expect(themeMock.setTheme).toHaveBeenCalledTimes(1);
    expect(themeMock.setTheme).toHaveBeenCalledWith("dark");

    // A later external change to the live theme (e.g. another tab) must not be reversed...
    await act(async () => {
      themeMock.theme = "system";
      preferences.update("usageAnalytics", true);
    });
    await tick();
    expect(themeMock.setTheme).toHaveBeenCalledTimes(1);

    // ...and no later preference write may re-apply the theme either.
    await act(async () => preferences.update("viewMode", "list"));
    await tick();
    expect(themeMock.setTheme).toHaveBeenCalledTimes(1);
  });

  it("never overrides a theme chosen while the server read was in flight", async () => {
    await mount();
    await act(async () => preferences.update("theme", "light"));
    await hydrate(true, { ...PREFERENCE_DEFAULTS, theme: "dark" });

    expect(themeMock.setTheme).not.toHaveBeenCalled();
    expect(preferences.prefs.theme).toBe("light");
  });

  it("does not seed the account theme once the user has chosen one on this device", async () => {
    localStorage.setItem("livemaid:theme-chosen", "1");
    themeMock.theme = "light";
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, theme: "dark" });

    // The account snapshot says `dark`; the device's explicit choice (light) must win.
    expect(themeMock.setTheme).not.toHaveBeenCalled();
    expect(preferences.prefs.theme).toBe("dark");
  });

  it("records an explicit device choice so a reload keeps it", async () => {
    await mount();
    await act(async () => preferences.update("theme", "dark"));
    expect(localStorage.getItem("livemaid:theme-chosen")).toBe("1");
  });

  it("treats an existing device theme as an explicit choice", async () => {
    localStorage.setItem("theme", "light");
    themeMock.theme = "light";
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, theme: "dark" });

    expect(themeMock.setTheme).not.toHaveBeenCalled();
    expect(localStorage.getItem("livemaid:theme-chosen")).toBe("1");
  });

  it("never pushes the account's system default over the live theme", async () => {
    // Cached preference is dark, the live device theme is light, and the account says system.
    localStorage.setItem(
      cacheKey(LOCAL),
      envelope(LOCAL, { ...PREFERENCE_DEFAULTS, theme: "dark" }),
    );
    themeMock.theme = "light";
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, theme: "system" });

    // Seeding `system` can only replace a concrete light/dark choice, so it must be skipped.
    expect(themeMock.setTheme).not.toHaveBeenCalled();
    expect(preferences.prefs.theme).toBe("system");
  });
});

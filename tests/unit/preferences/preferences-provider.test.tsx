// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesProvider, usePreferences } from "@/lib/preferences/provider";
import { PREFERENCE_DEFAULTS, type UserPreferences } from "@/lib/preferences/core";

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", setTheme: () => {} }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let preferences: ReturnType<typeof usePreferences>;
let root: ReturnType<typeof createRoot>;
let get: ReturnType<typeof deferred<Response>>;
let patches: { body: Partial<UserPreferences>; response: ReturnType<typeof deferred<Response>> }[];

function Consumer() {
  const value = usePreferences();
  useEffect(() => {
    preferences = value;
  });
  return null;
}

async function mount(ownerId: string | null = "local") {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <PreferencesProvider ownerId={ownerId}>
        <Consumer />
      </PreferencesProvider>,
    );
  });
}

async function hydrate(stored = true, prefs = PREFERENCE_DEFAULTS) {
  await act(async () => get.resolve(Response.json({ preferences: prefs, stored })));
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
  get = deferred<Response>();
  patches = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") return get.promise;
      const response = deferred<Response>();
      patches.push({ body: JSON.parse(init.body as string), response });
      return response.promise;
    }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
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
    get = deferred<Response>();
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, usageAnalytics: true, debugReporting: true });
    expect(preferences.prefs).toMatchObject({ usageAnalytics: true, debugReporting: true });
    expect(patches).toHaveLength(2);
  });

  it("seeds a new account with this session's consent only, then saves an in-flight revocation", async () => {
    localStorage.setItem(
      "livemaid:preferences:local",
      JSON.stringify({
        ...PREFERENCE_DEFAULTS,
        theme: "dark",
        debugReporting: true,
      }),
    );
    localStorage.setItem(
      "livemaid:preferences:pending:local",
      JSON.stringify({ debugReporting: true }),
    );
    await mount();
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
    get = deferred<Response>();
    await mount();
    await hydrate(true, { ...PREFERENCE_DEFAULTS, usageAnalytics: true });
    expect(patches[1].body).toEqual({ usageAnalytics: false });
    expect(preferences.prefs.usageAnalytics).toBe(false);
    await acknowledge(1);
  });

  it("keeps local editing and retry available when the initial GET fails", async () => {
    await mount();
    await act(async () => get.resolve(Response.json({}, { status: 503 })));
    await act(async () => preferences.update("viewMode", "list"));
    await tick();
    expect(patches[0].body).toEqual({ viewMode: "list" });
    await acknowledge(0);
    expect(preferences.prefs.viewMode).toBe("list");
  });

  it("never carries one account's cache, consent, or outbox into the next account", async () => {
    localStorage.setItem(
      "livemaid:preferences:user-a",
      JSON.stringify({ ...PREFERENCE_DEFAULTS, debugReporting: true }),
    );
    localStorage.setItem(
      "livemaid:preferences:pending:user-a",
      JSON.stringify({ debugReporting: true }),
    );

    await mount("user-a");
    await hydrate(true);
    await tick();
    expect(patches[0].body).toEqual({ debugReporting: true });
    await acknowledge(0, 503);
    await act(async () => root.unmount());

    get = deferred<Response>();
    await mount("user-b");
    expect(preferences.prefs.debugReporting).toBe(false);
    await hydrate(true, { ...PREFERENCE_DEFAULTS, debugReporting: false });
    await tick();

    expect(preferences.prefs.debugReporting).toBe(false);
    // user-a's failed consent patch is never replayed onto user-b.
    expect(patches).toHaveLength(1);
    expect(
      JSON.parse(localStorage.getItem("livemaid:preferences:pending:user-a") ?? "null"),
    ).toEqual({ debugReporting: true });
    expect(localStorage.getItem("livemaid:preferences:pending:user-b")).toBeNull();
    expect(localStorage.getItem("livemaid:preferences:pending")).toBeNull();
  });

  it("reads no preference key and issues no request without an owner", async () => {
    const consented = JSON.stringify({
      ...PREFERENCE_DEFAULTS,
      usageAnalytics: true,
      debugReporting: true,
    });
    localStorage.setItem("livemaid:preferences", consented);
    localStorage.setItem("livemaid:preferences:local", consented);

    await mount(null);

    expect(preferences.hydrated).toBe(true);
    expect(preferences.prefs).toEqual(PREFERENCE_DEFAULTS);
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem("livemaid:preferences:pending:null")).toBeNull();
  });
});

"use client";

// Single owner of every user preference: dashboard layout, theme, and telemetry consent.
//
// The stored document (`/api/preferences`, MongoDB) is the source of truth across devices. The
// browser cache in localStorage is the instant value used before the request lands, when the
// database is unreachable, and as the outbox that replays a failed write on the next load.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTheme } from "next-themes";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import {
  mergePreferences,
  normalizePreferences,
  sanitizePreferences,
  PREFERENCE_DEFAULTS,
  type ThemePreference,
  type UserPreferences,
} from "./core";

const CACHE_KEY_PREFIX = "livemaid:preferences:";
// Every change is queued here before the debounced PATCH, so a write lost to offline/database-down
// is replayed on the next load instead of being overwritten by the stored value.
const PENDING_KEY_PREFIX = "livemaid:preferences:pending:";
const FLUSH_DELAY_MS = 500;
// Set the moment the user picks a colour mode on this device. It is device-wide on purpose:
// next-themes stores the theme under one shared `theme` key, so the account seed must never
// override a choice the user already made here (that caused the UI to snap back to `system`).
const THEME_CHOSEN_KEY = "livemaid:theme-chosen";

function readCache(key: string): UserPreferences {
  try {
    return normalizePreferences(JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return { ...PREFERENCE_DEFAULTS };
  }
}

function writeCache(key: string, prefs: UserPreferences): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Storage full or disabled: the in-memory state still works for this session.
  }
}

function readPending(key: string): Partial<UserPreferences> {
  try {
    return sanitizePreferences(JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return {};
  }
}

function writePending(key: string, patch: Partial<UserPreferences>): void {
  try {
    if (Object.keys(patch).length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(patch));
  } catch {
    // Ignore, same as the cache.
  }
}

function acknowledgePending(
  key: string,
  patch: Partial<UserPreferences>,
): Partial<UserPreferences> {
  const pending = readPending(key);
  for (const field of Object.keys(patch) as (keyof UserPreferences)[]) {
    if (pending[field] === patch[field]) delete pending[field];
  }
  writePending(key, pending);
  return pending;
}

// next-themes persists the chosen theme under its own `theme` key, before any account exists. On a
// fresh account that value is the user's real preference, not our default of `system`.
function readDeviceTheme(): ThemePreference | undefined {
  try {
    const stored = window.localStorage.getItem("theme");
    return stored === "light" || stored === "dark" || stored === "system" ? stored : undefined;
  } catch {
    return undefined;
  }
}

/** True once the user has explicitly picked a colour mode on this device. */
function hasChosenTheme(): boolean {
  try {
    return window.localStorage.getItem(THEME_CHOSEN_KEY) === "1";
  } catch {
    return false;
  }
}

async function sendPreferences(patch: Partial<UserPreferences>): Promise<boolean> {
  try {
    const response = await apiFetch(appUrl("/api/preferences"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return response.ok;
  } catch {
    return false;
  }
}

interface PreferencesContextValue {
  prefs: UserPreferences;
  /** True once the browser cache has been read; before that `prefs` is the defaults. */
  hydrated: boolean;
  update: <K extends keyof UserPreferences>(key: K, value: UserPreferences[K]) => void;
  reset: () => void;
}

const PreferencesContext = createContext<PreferencesContextValue>({
  prefs: PREFERENCE_DEFAULTS,
  hydrated: false,
  update: () => {},
  reset: () => {},
});

export function usePreferences(): PreferencesContextValue {
  return useContext(PreferencesContext);
}

export function PreferencesProvider({
  children,
  ownerId,
}: {
  children: ReactNode;
  /**
   * Account that owns the cached preferences and queued writes. `null` (workspace mode, no session)
   * means nothing is read, written or fetched, so one browser user's data never reaches another.
   */
  ownerId: string | null;
}) {
  const [prefs, setPrefs] = useState<UserPreferences>(PREFERENCE_DEFAULTS);
  const [hydrated, setHydrated] = useState(ownerId === null);
  const { theme, setTheme } = useTheme();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const serverLoadedRef = useRef(false);
  // Identify fresh accounts before replaying consent, and serialize seeding with every later write.
  const readyToFlushRef = useRef(false);
  const sendingRef = useRef(false);
  // Keys the user changed in this session. A slower in-flight GET must not roll them back.
  const touchedKeysRef = useRef(new Set<keyof UserPreferences>());

  // Cache and outbox are owner-scoped, so a shared browser never leaks preferences across accounts.
  const cacheKey = ownerId === null ? null : `${CACHE_KEY_PREFIX}${ownerId}`;
  const pendingKey = ownerId === null ? null : `${PENDING_KEY_PREFIX}${ownerId}`;

  const scheduleFlush = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pendingKey === null || !readyToFlushRef.current || sendingRef.current) return;
    sendingRef.current = true;
    try {
      let patch = readPending(pendingKey);
      while (Object.keys(patch).length > 0) {
        if (!(await sendPreferences(patch))) break;
        patch = acknowledgePending(pendingKey, patch);
      }
    } finally {
      sendingRef.current = false;
    }
  }, [pendingKey]);

  // Cache first: renders saved values immediately and keeps working without a database.
  useEffect(() => {
    if (cacheKey === null) return;
    // A persisted device theme is an explicit choice, including on installs that predate the
    // marker: record it so the account seed can never snap this device back to `system`.
    if (readDeviceTheme() !== undefined) {
      try {
        window.localStorage.setItem(THEME_CHOSEN_KEY, "1");
      } catch {
        // Storage disabled: the in-session touched-key guard still covers this session.
      }
    }
    setPrefs(readCache(cacheKey));
    setHydrated(true);
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [cacheKey]);

  // Mirror every change into the cache (after paint; the request is the durable copy).
  useEffect(() => {
    if (hydrated && cacheKey !== null) writeCache(cacheKey, prefs);
  }, [prefs, hydrated, cacheKey]);

  // Then the stored document, which wins over the cache except for this session's own changes.
  useEffect(() => {
    if (cacheKey === null || pendingKey === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch(appUrl("/api/preferences")).catch(() => null);
        // No database (503), demo mode, or offline: the cache stays authoritative for this session.
        if (!response?.ok || cancelled) return;
        const data = (await response.json()) as { preferences: UserPreferences; stored: boolean };
        if (cancelled) return;

        const server = normalizePreferences(data.preferences);
        const pending = readPending(pendingKey);
        // A fresh account adopts this browser's presentation values (including the theme, which
        // next-themes already persisted under its own key before this feature existed). Consent is
        // never inherited from a previous browser user; only this session's consent edits are seeded.
        const cached = mergePreferences(readCache(cacheKey), pending);
        const seed: Partial<UserPreferences> = data.stored
          ? pending
          : {
              viewMode: pending.viewMode ?? cached.viewMode,
              sortBy: pending.sortBy ?? cached.sortBy,
              currentFolderId: pending.currentFolderId ?? cached.currentFolderId,
              theme: pending.theme ?? readDeviceTheme() ?? cached.theme,
              ...(touchedKeysRef.current.has("usageAnalytics") && {
                usageAnalytics: pending.usageAnalytics,
              }),
              ...(touchedKeysRef.current.has("debugReporting") && {
                debugReporting: pending.debugReporting,
              }),
            };
        writePending(pendingKey, seed);

        // Only a stored account preference may override this device's theme.
        serverLoadedRef.current = data.stored;
        setPrefs((current) => {
          let next = mergePreferences(server, seed);
          for (const key of touchedKeysRef.current) next = { ...next, [key]: current[key] };
          return next;
        });
      } catch {
        // A malformed response leaves the browser cache and queued changes intact.
      } finally {
        if (!cancelled) {
          readyToFlushRef.current = true;
          void scheduleFlush();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scheduleFlush, cacheKey, pendingKey]);

  // Restore the account theme on a device that has none. Exactly once, from the first settled
  // server read: this is the only path that may apply a preference to next-themes. Mirroring
  // prefs.theme reactively would let a late/stale read (slow GET, remount, another tab's storage
  // event) re-apply an older theme and flip the UI back after the user has moved on.
  const themeSeededRef = useRef(false);
  useEffect(() => {
    if (themeSeededRef.current || !serverLoadedRef.current || typeof theme !== "string") return;
    themeSeededRef.current = true;
    // The user already chose in this session, or ever on this device: their choice wins over the
    // stored document. Without this the account's `system` keeps snapping the device back.
    if (touchedKeysRef.current.has("theme") || hasChosenTheme()) return;
    // Never push `system` from the account. A device with no theme already defaults to `system`,
    // so this seed can only ever override a light/dark choice the user just made.
    if (prefs.theme === "system") return;
    if (theme !== prefs.theme) setTheme(prefs.theme);
  }, [prefs.theme, theme, setTheme]);

  const update = useCallback(
    function update<K extends keyof UserPreferences>(key: K, value: UserPreferences[K]) {
      touchedKeysRef.current.add(key);
      if (key === "theme") {
        try {
          window.localStorage.setItem(THEME_CHOSEN_KEY, "1");
        } catch {
          // Storage disabled: the in-session touched-key guard still covers this session.
        }
      }
      setPrefs((previous) => ({ ...previous, [key]: value }));
      if (pendingKey === null) return;
      writePending(pendingKey, { ...readPending(pendingKey), [key]: value });
      if (timerRef.current === null) {
        timerRef.current = setTimeout(() => void scheduleFlush(), FLUSH_DELAY_MS);
      }
    },
    [scheduleFlush, pendingKey],
  );

  const reset = useCallback(() => {
    for (const key of Object.keys(PREFERENCE_DEFAULTS) as (keyof UserPreferences)[]) {
      touchedKeysRef.current.add(key);
    }
    setPrefs(PREFERENCE_DEFAULTS);
    if (pendingKey === null) return;
    writePending(pendingKey, PREFERENCE_DEFAULTS);
    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => void scheduleFlush(), FLUSH_DELAY_MS);
    }
  }, [scheduleFlush, pendingKey]);

  return (
    <PreferencesContext.Provider value={{ prefs, hydrated, update, reset }}>
      {children}
    </PreferencesContext.Provider>
  );
}

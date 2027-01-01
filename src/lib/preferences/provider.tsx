"use client";

// Single owner of every user preference: dashboard layout, theme, and telemetry consent.
//
// The stored document (`/api/preferences`, MongoDB) is the source of truth across devices. The
// browser cache in localStorage is the instant value used before the request lands, when the
// database is unreachable, and as the outbox that replays a failed write on the next load.
//
// Every read/write is bound to one #244 client lifetime (owner + generation). A captured lifetime
// outlives a cookie change: its owner header is sent verbatim, never replaced by the newly-current
// owner, and a stale response may touch no state.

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
import { appUrl, currentAppPath } from "@/lib/api/url";
import { loginPath } from "@/lib/auth/redirects";
import {
  captureClientLifetime,
  invalidateClientIdentity,
  isCurrentClientLifetime,
  revalidateClientIdentity,
  registerClientCleanup,
  type ClientLifetime,
  type ClientOwner,
} from "@/lib/clientIdentity";
import { useClientIdentity } from "@/lib/clientIdentityProvider";
import {
  mergePreferences,
  normalizePreferences,
  sanitizePreferences,
  PREFERENCE_DEFAULTS,
  type ThemePreference,
  type UserPreferences,
} from "./core";

const CACHE_KEY_PREFIX = "livemaid:preferences:v2:";
// Every change is queued here before the debounced PATCH, so a write lost to offline/database-down
// is replayed on the next load instead of being overwritten by the stored value.
const PENDING_KEY_PREFIX = "livemaid:preferences:pending:v2:";
// Obsolete unscoped/ownerId-only keys. They are deleted on sight, never adopted.
const LEGACY_CACHE_PREFIX = "livemaid:preferences:";
const LEGACY_PENDING_PREFIX = "livemaid:preferences:pending:";
const FLUSH_DELAY_MS = 500;
// Set the moment the user picks a colour mode on this device. It is device-wide on purpose:
// next-themes stores the theme under one shared `theme` key, so the account seed must never
// override a choice the user already made here (that caused the UI to snap back to `system`).
const THEME_CHOSEN_KEY = "livemaid:theme-chosen";

/**
 * The preference storage/header projection of a client owner: the server-established deployment and
 * user, with no workspace (preference documents are user-scoped). Equality only — never selection.
 */
function preferenceOwnerKey(owner: ClientOwner): string {
  return JSON.stringify([owner.deploymentId, owner.userId, null]);
}

function cacheKeyFor(owner: ClientOwner): string {
  return `${CACHE_KEY_PREFIX}${encodeURIComponent(preferenceOwnerKey(owner))}`;
}

function pendingKeyFor(owner: ClientOwner): string {
  return `${PENDING_KEY_PREFIX}${encodeURIComponent(preferenceOwnerKey(owner))}`;
}

interface StoredEnvelope {
  ownerKey: string;
  patch: unknown;
}

function readEnvelope(key: string | null): StoredEnvelope | null {
  if (key === null) return null;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as { ownerKey?: unknown; patch?: unknown };
    if (typeof candidate.ownerKey !== "string") return null;
    return { ownerKey: candidate.ownerKey, patch: candidate.patch };
  } catch {
    return null;
  }
}

function readCache(key: string, ownerKey: string): UserPreferences {
  const envelope = readEnvelope(key);
  if (!envelope || envelope.ownerKey !== ownerKey) return { ...PREFERENCE_DEFAULTS };
  return normalizePreferences(envelope.patch);
}

function readPending(key: string, ownerKey: string): Partial<UserPreferences> {
  const envelope = readEnvelope(key);
  if (!envelope || envelope.ownerKey !== ownerKey) return {};
  return sanitizePreferences(envelope.patch);
}

function writeCache(key: string, ownerKey: string, prefs: UserPreferences): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ ownerKey, patch: prefs }));
  } catch {
    // Storage full or disabled: the in-memory state still works for this session.
  }
}

function commitPending(key: string, ownerKey: string, patch: Partial<UserPreferences>): void {
  try {
    if (Object.keys(patch).length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify({ ownerKey, patch }));
  } catch {
    // The in-memory outbox still replays while this provider stays mounted.
  }
}

/** Merge this tab's patch into any outbox entries other same-user tabs already wrote. */
function writePending(
  key: string,
  ownerKey: string,
  patch: Partial<UserPreferences>,
): Partial<UserPreferences> {
  const merged = { ...readPending(key, ownerKey), ...patch };
  commitPending(key, ownerKey, merged);
  return merged;
}

/** Remove only acknowledged fields, keeping newer local or other-tab pending fields. */
function acknowledgePendingStorage(
  key: string,
  ownerKey: string,
  sent: Partial<UserPreferences>,
  localRemaining: Partial<UserPreferences>,
): Partial<UserPreferences> {
  const merged = { ...readPending(key, ownerKey), ...localRemaining };
  for (const field of Object.keys(sent) as (keyof UserPreferences)[]) {
    if (merged[field] === sent[field]) delete merged[field];
  }
  commitPending(key, ownerKey, merged);
  return merged;
}

/** Delete obsolete unscoped/ownerId-only keys without ever reading them as this user's data. */
function removeLegacyPreferenceKeys(): void {
  try {
    const doomed: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key) continue;
      const legacyCache =
        key.startsWith(LEGACY_CACHE_PREFIX) &&
        !key.startsWith(CACHE_KEY_PREFIX) &&
        !key.startsWith(LEGACY_PENDING_PREFIX);
      const legacyPending =
        key.startsWith(LEGACY_PENDING_PREFIX) && !key.startsWith(PENDING_KEY_PREFIX);
      if (legacyCache || legacyPending) doomed.push(key);
    }
    for (const key of doomed) window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing to migrate and nothing to leak.
  }
}

function clearOwnerPreferenceKeys(owner: ClientOwner): void {
  try {
    window.localStorage.removeItem(cacheKeyFor(owner));
    window.localStorage.removeItem(pendingKeyFor(owner));
  } catch {
    // Best effort; the in-memory state is reset regardless.
  }
}

/**
 * Durable preference cache/outbox removal for one owner. Called by the explicit-logout success path
 * (#235) after the server-confirmed revocation — never at local invalidation/expiry time.
 */
export function clearOwnerPreferences(owner: ClientOwner): void {
  clearOwnerPreferenceKeys(owner);
}

function redirectTo(path: string): void {
  if (typeof window === "undefined" || window.__appRedirecting) return;
  const target = appUrl(path);
  if (new URL(target, window.location.href).pathname === window.location.pathname) return;
  window.__appRedirecting = true;
  window.location.assign(target);
}

/**
 * The API client's identity policy without its owner-header projection: send the captured lifetime's
 * user-projected header, abort on invalidation, and fence BOTH sides of the redirect policy. A stale
 * response may never navigate the newly-current owner. (`apiFetch` would overwrite the header with
 * the full workspace key, which the user-scoped preference precondition rejects.)
 */
async function fencedPreferenceFetch(
  lifetime: ClientLifetime,
  init: RequestInit,
): Promise<Response> {
  if (!isCurrentClientLifetime(lifetime)) {
    throw new DOMException("Client identity changed", "AbortError");
  }
  const response = await fetch(appUrl("/api/preferences"), {
    ...init,
    signal: lifetime.signal,
  });
  if (!isCurrentClientLifetime(lifetime)) return response;
  if (response.status === 401) {
    redirectTo(loginPath(currentAppPath(), "expired"));
  } else if (
    response.status === 403 &&
    response.headers.get("x-livemaid-workspace-denied") === "1"
  ) {
    redirectTo("/restricted");
  }
  return response;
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

function markChosenTheme(): void {
  try {
    window.localStorage.setItem(THEME_CHOSEN_KEY, "1");
  } catch {
    // Storage disabled: the in-session touched-key guard still covers this session.
  }
}

/** PATCH through the fenced preference fetch with the captured user-projected owner header. */
async function sendPreferences(
  lifetime: ClientLifetime,
  patch: Partial<UserPreferences>,
): Promise<Response | null> {
  if (!isCurrentClientLifetime(lifetime)) return null;
  try {
    return await fencedPreferenceFetch(lifetime, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-LiveMaid-Owner": preferenceOwnerKey(lifetime.owner),
      },
      body: JSON.stringify(patch),
    });
  } catch {
    return null;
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
}: {
  children: ReactNode;
  /**
   * Kept for the RootLayout contract. The runtime snapshot below is authoritative: a cookie change
   * never rewrites this server-rendered prop, so only #244 may establish the current owner.
   */
  ownerId: string | null;
}) {
  const identity = useClientIdentity();
  const owner = identity.owner;
  const ownerKey = owner ? preferenceOwnerKey(owner) : null;
  const cacheKey = owner ? cacheKeyFor(owner) : null;
  const pendingKey = owner ? pendingKeyFor(owner) : null;

  const [prefs, setPrefs] = useState<UserPreferences>(PREFERENCE_DEFAULTS);
  const [hydrated, setHydrated] = useState(owner === null);
  const { theme, setTheme } = useTheme();
  const timerRef = useRef<{ id: ReturnType<typeof setTimeout>; lifetime: ClientLifetime } | null>(
    null,
  );
  const sendingRef = useRef<ClientLifetime | null>(null);
  const serverLoadedRef = useRef(false);
  // Identify fresh accounts before replaying consent, and serialize seeding with every later write.
  const readyToFlushRef = useRef(false);
  // Keys the user changed in this session. A slower in-flight GET must not roll them back.
  const touchedKeysRef = useRef(new Set<keyof UserPreferences>());
  // The outbox always has an in-memory copy; localStorage is the durable best-effort mirror.
  const pendingRef = useRef<Partial<UserPreferences>>({});
  // Applied once, from the first settled server read (see the theme effect below).
  const themeSeededRef = useRef(false);
  // Set by shared invalidation so a late mirror/effect cannot recreate cleared storage.
  const disabledRef = useRef(false);

  const acknowledgePending = useCallback(
    (sent: Partial<UserPreferences>) => {
      const pending = { ...pendingRef.current };
      for (const field of Object.keys(sent) as (keyof UserPreferences)[]) {
        if (pending[field] === sent[field]) delete pending[field];
      }
      pendingRef.current = pending;
      if (pendingKey !== null && ownerKey !== null) {
        pendingRef.current = acknowledgePendingStorage(pendingKey, ownerKey, sent, pending);
      }
    },
    [pendingKey, ownerKey],
  );

  const scheduleFlush = useCallback(
    async (lifetime: ClientLifetime) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current.id);
        timerRef.current = null;
      }
      if (pendingKey === null || ownerKey === null || !readyToFlushRef.current) return;
      // One sender per captured lifetime; the in-flight loop drains any newer edits.
      if (sendingRef.current !== null || !isCurrentClientLifetime(lifetime)) return;
      sendingRef.current = lifetime;
      try {
        while (isCurrentClientLifetime(lifetime)) {
          const patch = { ...pendingRef.current };
          if (Object.keys(patch).length === 0) break;
          const response = await sendPreferences(lifetime, patch);
          // A response from a dead lifetime may not acknowledge or schedule anything.
          if (!isCurrentClientLifetime(lifetime)) break;
          if (!response) break; // Network failure: keep the outbox for same-owner recovery.
          if (response.status === 200) {
            acknowledgePending(patch);
            continue;
          }
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            invalidateClientIdentity("denied");
            break;
          }
          if (response.status === 409) {
            // Stale captured owner (cookie changed without a remount): keep this owner's durable
            // outbox, stop replaying it into the new session, and re-establish the server owner.
            invalidateClientIdentity("identity");
            void revalidateClientIdentity();
            break;
          }
          break; // 4xx validation or 5xx dependency failure: keep the outbox queued.
        }
      } finally {
        // An older finally never releases a newer sender.
        if (sendingRef.current === lifetime) sendingRef.current = null;
      }
    },
    [acknowledgePending, ownerKey, pendingKey],
  );

  // Cache first: renders saved values immediately and keeps working without a database. This effect
  // also owns the per-owner reset and the shared invalidation cleanup.
  useEffect(() => {
    if (cacheKey === null || pendingKey === null || ownerKey === null || owner === null) {
      setPrefs(PREFERENCE_DEFAULTS);
      setHydrated(true);
      return;
    }

    if (timerRef.current !== null) clearTimeout(timerRef.current.id);
    timerRef.current = null;
    sendingRef.current = null;
    readyToFlushRef.current = false;
    serverLoadedRef.current = false;
    touchedKeysRef.current = new Set();
    disabledRef.current = false;
    pendingRef.current = readPending(pendingKey, ownerKey);
    removeLegacyPreferenceKeys();

    // A persisted device theme is an explicit choice, including on installs that predate the
    // marker: record it so the account seed can never snap this device back to `system`.
    if (readDeviceTheme() !== undefined) markChosenTheme();

    setPrefs(readCache(cacheKey, ownerKey));
    setHydrated(true);

    // #244 invalidation runs these synchronously: abort/blank before the subtree remounts. Nothing
    // durable is deleted here — an explicit logout's cache/outbox is cleared by the #235 success
    // path, so failure/401-expiry leaves the validated owner's queue intact.
    return registerClientCleanup(() => {
      disabledRef.current = true;
      if (timerRef.current !== null) clearTimeout(timerRef.current.id);
      timerRef.current = null;
      sendingRef.current = null;
      readyToFlushRef.current = false;
      serverLoadedRef.current = false;
      themeSeededRef.current = false;
      touchedKeysRef.current = new Set();
      pendingRef.current = {};
      setPrefs(PREFERENCE_DEFAULTS);
      setHydrated(true);
    });
  }, [cacheKey, pendingKey, ownerKey, owner]);

  // Mirror every change into the cache (after paint; the request is the durable copy).
  useEffect(() => {
    if (disabledRef.current) return;
    if (hydrated && cacheKey !== null && ownerKey !== null) {
      writeCache(cacheKey, ownerKey, prefs);
    }
  }, [prefs, hydrated, cacheKey, ownerKey]);

  // Then the stored document, which wins over the cache except for this session's own changes.
  useEffect(() => {
    if (cacheKey === null || pendingKey === null || ownerKey === null) return;
    const lifetime = captureClientLifetime();
    if (!lifetime || preferenceOwnerKey(lifetime.owner) !== ownerKey) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fencedPreferenceFetch(lifetime, {
          headers: { "X-LiveMaid-Owner": ownerKey },
        }).catch(() => null);
        // No database (503), demo mode, or offline: the cache stays authoritative for this session.
        if (!response || cancelled || !isCurrentClientLifetime(lifetime)) return;
        if (!response.ok) {
          if ([401, 403, 404, 409].includes(response.status)) {
            invalidateClientIdentity(response.status === 409 ? "identity" : "denied");
            if (response.status === 409) void revalidateClientIdentity();
          }
          return;
        }
        const data = (await response.json().catch(() => null)) as {
          preferences: UserPreferences;
          stored: boolean;
        } | null;
        if (!data || !isCurrentClientLifetime(lifetime)) return;

        const server = normalizePreferences(data.preferences);
        const pending = pendingRef.current;
        // A fresh account adopts this browser's presentation values (including the theme, which
        // next-themes already persisted under its own key before this feature existed). Cached
        // consent is never inherited, but an explicit queued edit for this owner replays.
        const cached = mergePreferences(readCache(cacheKey, ownerKey), pending);
        const seed: Partial<UserPreferences> = data.stored
          ? pending
          : {
              viewMode: pending.viewMode ?? cached.viewMode,
              sortBy: pending.sortBy ?? cached.sortBy,
              currentFolderId: pending.currentFolderId ?? cached.currentFolderId,
              theme: pending.theme ?? readDeviceTheme() ?? cached.theme,
              ...(pending.usageAnalytics !== undefined && {
                usageAnalytics: pending.usageAnalytics,
              }),
              ...(pending.debugReporting !== undefined && {
                debugReporting: pending.debugReporting,
              }),
            };
        pendingRef.current = writePending(pendingKey, ownerKey, seed);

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
        if (!cancelled && isCurrentClientLifetime(lifetime)) {
          readyToFlushRef.current = true;
          void scheduleFlush(lifetime);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheKey, pendingKey, ownerKey, scheduleFlush]);

  // Restore the account theme on a device that has none. Exactly once, from the first settled
  // server read: this is the only path that may apply a preference to next-themes. Mirroring
  // prefs.theme reactively would let a late/stale read (slow GET, remount, another tab's storage
  // event) re-apply an older theme and flip the UI back after the user has moved on.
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
      const lifetime = captureClientLifetime();
      if (!lifetime || preferenceOwnerKey(lifetime.owner) !== ownerKey) return;
      touchedKeysRef.current.add(key);
      if (key === "theme") markChosenTheme();
      setPrefs((previous) => ({ ...previous, [key]: value }));
      if (pendingKey === null || ownerKey === null) return;
      pendingRef.current = writePending(pendingKey, ownerKey, {
        ...pendingRef.current,
        [key]: value,
      });
      if (timerRef.current === null) {
        timerRef.current = {
          id: setTimeout(() => void scheduleFlush(lifetime), FLUSH_DELAY_MS),
          lifetime,
        };
      }
    },
    [scheduleFlush, pendingKey, ownerKey],
  );

  const reset = useCallback(() => {
    const lifetime = captureClientLifetime();
    if (!lifetime || preferenceOwnerKey(lifetime.owner) !== ownerKey) return;
    for (const key of Object.keys(PREFERENCE_DEFAULTS) as (keyof UserPreferences)[]) {
      touchedKeysRef.current.add(key);
    }
    setPrefs(PREFERENCE_DEFAULTS);
    if (pendingKey === null || ownerKey === null) return;
    pendingRef.current = writePending(pendingKey, ownerKey, PREFERENCE_DEFAULTS);
    if (timerRef.current === null) {
      timerRef.current = {
        id: setTimeout(() => void scheduleFlush(lifetime), FLUSH_DELAY_MS),
        lifetime,
      };
    }
  }, [scheduleFlush, pendingKey, ownerKey]);

  return (
    <PreferencesContext.Provider value={{ prefs, hydrated, update, reset }}>
      {children}
    </PreferencesContext.Provider>
  );
}

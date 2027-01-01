import { useState, useRef, useCallback, useEffect } from "react";
import { getTelemetry } from "@/lib/telemetry";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import { DiagramDocument } from "@/lib/api/storage";
import { toast } from "sonner";
import { nextMermaidRenderId, renderSafeMermaid, resetMermaidRenderer } from "@/lib/mermaid-client";
import { FONT_OPTIONS } from "@/lib/diagrams/constants";
import {
  saveOfflineEdit,
  getOfflineEdit,
  clearOfflineEdit,
  type OfflineEdit,
} from "@/lib/offlineStorage";
import {
  captureClientLifetime,
  invalidateClientIdentity,
  isCurrentClientLifetime,
  setClientUnsavedWork,
  type ClientLifetime,
} from "@/lib/clientIdentity";
import { useClientIdentity } from "@/lib/clientIdentityProvider";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";

const DEBOUNCE_MS = 1500;
const VALID_MERMAID_THEMES = new Set(["default", "forest", "dark", "neutral", "base", "redux"]);
// Bounded backoff for auto-retrying a cached edit: 2s, 4s, 8s, 16s, 32s — then stop.
const RETRY_MAX = 5;
const RETRY_BASE_MS = 2000;

// Server vs local divergence detected when replaying a cached offline edit on reconnect.
export interface OfflineConflict {
  baseCode: string;
  pendingCode: string;
  serverCode: string;
}

/** Result of an immediate save attempt, used by callers that gate a success message on it. */
export type SaveOutcome = "saved" | "conflict" | "failed" | "offline" | "cancelled";

// `isDemo` is passed in from the (runtime-rendered) editor page rather than read
// from a `NEXT_PUBLIC_*` env var, which would be baked into the client
// bundle at build time and could not be toggled by a runtime env var.
export function useEditorState(documentId: string, isDemo: boolean = false) {
  const identity = useClientIdentity();
  const generation = identity.generation;

  const [doc, setDoc] = useState<DiagramDocument | null>(null);
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const unavailableRef = useRef(false);
  const loadedRef = useRef(false);
  const statusCheckingRef = useRef(false);
  const statusCheckRef = useRef(false);
  const deferredSyncRef = useRef(false);
  const [statusChecking, setStatusChecking] = useState(false);
  const documentEpochRef = useRef(0);
  const [saving, setSaving] = useState(false);
  // A retry must never race an in-flight save of the previous snapshot (it would use a stale base).
  const savingRef = useRef(false);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // True from the moment the user edits until the debounced auto-save has been confirmed by the
  // server. The editor's `beforeunload` guard reads this ref to warn ONLY when there is unsaved
  // work still in the pipeline, so leaving the page after everything is saved is friction-free.
  const hasUnsavedChangesRef = useRef(false);
  // Last code confirmed by the server (initial load + every successful save). The offline
  // cache records it as `baseCode` so the reconnect sync can detect server-side divergence.
  const baseCodeRef = useRef("");

  const isOnline = useOnlineStatus();
  const isOffline = !isOnline;
  // Mirrored into a ref so `saveCode` reads connectivity at FIRE time — the user can go
  // offline during the debounce window after an edit was scheduled. Kept in a committed
  // effect (not render) so async save/sync callbacks only ever observe committed renders.
  const isOfflineRef = useRef(false);
  useEffect(() => {
    isOfflineRef.current = isOffline;
  }, [isOffline]);

  // Latest committed code, read by async sync callbacks to detect whether the snapshot being
  // replayed is still what's on screen (a newer edit mid-sync must not be clobbered).
  const codeRef = useRef("");
  useEffect(() => {
    codeRef.current = code;
  }, [code]);

  const [offlinePending, setOfflinePending] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [conflict, setConflict] = useState<OfflineConflict | null>(null);
  const syncingRef = useRef(false);
  // In-memory copy of the pending edit, retained even when localStorage persistence fails so the
  // edit is still replayed on reconnect within the current session. Wiped on a successful sync.
  const inMemoryPendingRef = useRef<OfflineEdit | null>(null);
  // Bounded backoff counter for auto-retrying a cached edit when a network throw happened while
  // `navigator.onLine` still reports online (so the isOnline-driven sync effect never re-fires).
  const retryAttemptRef = useRef(0);
  // Auto-retries pause while a conflict dialog is up (or was cancelled) so the backoff timer
  // doesn't silently re-open the dialog or burn the retry budget without a network failure.
  // Resumed on the next online transition (or an explicit conflict resolution, which clears
  // the cache entirely).
  const retryPausedRef = useRef(false);
  // Monotonic render sequence: an older Mermaid render must never overwrite a newer owner/edit.
  const renderSequenceRef = useRef(0);

  const cachedEditFor = useCallback(
    (lifetime: ClientLifetime | null): OfflineEdit | null => {
      if (!lifetime) return null;
      const persistent = getOfflineEdit(lifetime.owner, documentId);
      if (persistent) return persistent;
      const memory = inMemoryPendingRef.current;
      return memory && memory.ownerKey === lifetime.ownerKey && memory.diagramId === documentId
        ? memory
        : null;
    },
    [documentId],
  );

  // Settle a pending edit once the server is known to hold `pendingCode`. Clears the cache
  // (persistent + in-memory), updates the base, clears the pending/dirty flags, and resets the
  // retry budget so a fresh edit gets fresh attempts.
  const settlePending = useCallback(
    (pendingCode: string, lifetime: ClientLifetime | null) => {
      if (!lifetime) return;
      clearOfflineEdit(lifetime.owner, documentId);
      inMemoryPendingRef.current = null;
      baseCodeRef.current = pendingCode;
      setOfflinePending(false);
      hasUnsavedChangesRef.current = false;
      setClientUnsavedWork(false);
      retryAttemptRef.current = 0;
    },
    [documentId],
  );

  const [svgContent, setSvgContent] = useState<string>("");
  const [currentTheme, setCurrentTheme] = useState("default");
  const [currentFont, setCurrentFont] = useState("Default");
  const [parseError, setParseError] = useState<string | null>(null);

  const renderIdRef = useRef<string | null>(null);
  const renderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Owner switch / unmount aborts the private frame generation so a late reply
  // for the previous diagram cannot reach the next owner.
  useEffect(() => {
    return () => {
      if (renderTimerRef.current) {
        clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
      resetMermaidRenderer();
    };
  }, [documentId, generation]);

  const renderMermaid = useCallback(
    (mermaidCode: string, lifetime: ClientLifetime | null, onResetSelection?: () => void) => {
      const sequence = ++renderSequenceRef.current;
      const live = () =>
        sequence === renderSequenceRef.current && (!lifetime || isCurrentClientLifetime(lifetime));
      if (renderTimerRef.current) {
        clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
      if (mermaidCode.trim().length === 0) {
        setParseError(null);
        setSvgContent("");
        renderIdRef.current = null;
        if (onResetSelection) onResetSelection();
        return;
      }

      // Coalesce bursts of editor changes into one render so the serial render queue
      // cannot fill up and reject the latest source.
      renderTimerRef.current = setTimeout(() => {
        renderTimerRef.current = null;
        if (!live()) return;
        void (async () => {
          try {
            setParseError(null);
            const id = nextMermaidRenderId();
            const { svg } = await renderSafeMermaid(id, mermaidCode);
            if (!live()) return;
            renderIdRef.current = id;
            const interactiveSvg = addInteractionHelpersToSvg(svg);
            setSvgContent(interactiveSvg);

            // Try to extract theme
            const match = mermaidCode.match(/theme:\s*(?:'|")?([^'"\s\n]+)/);
            if (match) {
              const parsedTheme = match[1].trim();
              setCurrentTheme(VALID_MERMAID_THEMES.has(parsedTheme) ? parsedTheme : "default");
            } else {
              setCurrentTheme("default");
            }

            // Try to extract font. We parse the full value to support nested quotes like
            // fontFamily: '"Inter Variable", sans-serif'.
            const fontLineMatch = mermaidCode.match(/fontFamily:\s*([^\n\r]+)/);
            if (fontLineMatch) {
              let fontVal = fontLineMatch[1].trim();
              if (
                (fontVal.startsWith("'") && fontVal.endsWith("'")) ||
                (fontVal.startsWith('"') && fontVal.endsWith('"'))
              ) {
                fontVal = fontVal.slice(1, -1);
              }

              const normalizedFont = fontVal.replace(/["']/g, "").toLowerCase();
              const found = FONT_OPTIONS.find((f) => {
                const optionPrimary = f.value
                  .split(",")[0]
                  .replace(/["']/g, "")
                  .trim()
                  .toLowerCase();
                return normalizedFont.includes(optionPrimary);
              });

              setCurrentFont(found?.label || "Default");
            } else {
              setCurrentFont("Default");
            }

            if (onResetSelection) {
              onResetSelection();
            }
          } catch (e) {
            if (!live()) return;
            const errorMessage = e instanceof Error ? e.message : "Syntax Error";
            setParseError(errorMessage);
            getTelemetry()?.addBreadcrumb({
              category: "render",
              message: "Mermaid render failed",
              level: "error",
              data: { documentId },
            });
          }
        })();
      }, 120);
    },
    [documentId],
  );

  const markUnavailable = useCallback(() => {
    unavailableRef.current = true;
    setUnavailable(true);
    setConflict(null);
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
  }, []);

  // Blank all private state synchronously when the owner/generation changes, then load the new key.
  useEffect(() => {
    documentEpochRef.current += 1;
    renderSequenceRef.current += 1;
    if (renderTimerRef.current) {
      clearTimeout(renderTimerRef.current);
      renderTimerRef.current = null;
    }
    loadedRef.current = false;
    statusCheckingRef.current = false;
    statusCheckRef.current = false;
    deferredSyncRef.current = false;
    setStatusChecking(false);
    unavailableRef.current = false;
    setUnavailable(false);
    savingRef.current = false;
    syncingRef.current = false;
    setSaving(false);
    const lifetime = captureClientLifetime();
    if (!lifetime && !isDemo) {
      // No validated identity: never hydrate or restore a draft; leave the editor blank.
      setDoc(null);
      setCode("");
      setSvgContent("");
      setParseError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const live = () =>
      !cancelled && (isDemo || (lifetime !== null && isCurrentClientLifetime(lifetime)));

    setDoc(null);
    setCode("");
    setSvgContent("");
    setParseError(null);
    setNotFound(false);
    setConflict(null);
    setOfflinePending(false);
    setSyncing(false);
    setLoading(true);
    baseCodeRef.current = "";
    hasUnsavedChangesRef.current = false;
    inMemoryPendingRef.current = null;
    retryAttemptRef.current = 0;
    retryPausedRef.current = false;
    setClientUnsavedWork(false);

    const restoreCachedEdit = (edit: OfflineEdit, loaded = true) => {
      if (!live()) return;
      loadedRef.current = loaded;
      setCode(edit.pendingCode);
      void renderMermaid(edit.pendingCode, lifetime);
      baseCodeRef.current = edit.baseCode;
      hasUnsavedChangesRef.current = true;
      setClientUnsavedWork(true);
      setOfflinePending(true);
    };

    const fetchDoc = async () => {
      try {
        const startTime = Date.now();
        const res = await apiFetch(
          appUrl(`/api/diagrams/${documentId}`),
          undefined,
          lifetime ?? undefined,
        );
        if (!live()) return;
        if (res.ok) {
          const data = await res.json();
          if (!live()) return;
          loadedRef.current = true;
          setDoc(data);
          setCode(data.code);
          void renderMermaid(data.code, lifetime);
          baseCodeRef.current = data.code;
          getTelemetry()?.addBreadcrumb({
            category: "editor",
            message: "Diagram loaded",
            data: { documentId },
          });
          const cachedEdit = cachedEditFor(lifetime);
          if (cachedEdit) restoreCachedEdit(cachedEdit);
        } else if (res.status === 401) {
          invalidateClientIdentity("identity");
          return "cancelled";
        } else if (res.status === 404) {
          const cachedEdit = cachedEditFor(lifetime);
          if (cachedEdit) {
            restoreCachedEdit(cachedEdit, false);
            markUnavailable();
          } else {
            setNotFound(true);
          }
        } else if (res.status === 403) {
          if (res.headers.get("x-livemaid-workspace-denied") === "1") {
            invalidateClientIdentity("denied");
            return "cancelled";
          }
          if (!live()) return;
          toast.error("Failed to load diagram");
        } else {
          // Reachable server failure (503/5xx): a validated owner may restore its own draft.
          const cachedEdit = cachedEditFor(lifetime);
          if (cachedEdit) {
            restoreCachedEdit(cachedEdit);
          } else if (live()) {
            toast.error("Failed to load diagram");
          }
        }
        const elapsedTime = Date.now() - startTime;
        if (elapsedTime < 600) {
          await new Promise((resolve) => setTimeout(resolve, 600 - elapsedTime));
        }
      } catch {
        if (!live()) return;
        const cachedEdit = cachedEditFor(lifetime);
        if (cachedEdit) {
          restoreCachedEdit(cachedEdit);
        } else {
          toast.error("Failed to load diagram");
          getTelemetry()?.captureMessage("Failed to load diagram", "error", { documentId });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetchDoc();
    return () => {
      cancelled = true;
      documentEpochRef.current += 1;
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      resetMermaidRenderer();
    };
  }, [documentId, generation, isDemo, renderMermaid, cachedEditFor, markUnavailable]);

  useEffect(() => {
    if (isDemo || !isOnline || loading || notFound) return;

    const checkStatus = async () => {
      if (statusCheckRef.current || !loadedRef.current || unavailableRef.current) return;
      const lifetime = captureClientLifetime();
      if (!lifetime) return;
      const epoch = documentEpochRef.current;
      const live = () => epoch === documentEpochRef.current && isCurrentClientLifetime(lifetime);
      statusCheckRef.current = true;
      statusCheckingRef.current = true;
      setStatusChecking(true);
      try {
        const res = await apiFetch(appUrl(`/api/diagrams/${documentId}`), undefined, lifetime);
        if (!live()) return;
        if (res.status === 401) {
          invalidateClientIdentity("identity");
        } else if (res.status === 403) {
          if (res.headers.get("x-livemaid-workspace-denied") === "1") {
            invalidateClientIdentity("denied");
          } else {
            toast.error("Failed to load diagram");
          }
        } else if (res.status === 404 && !unavailableRef.current) {
          markUnavailable();
        }
      } catch {
        // A failed recheck leaves the current document and draft untouched.
      } finally {
        if (live()) {
          statusCheckRef.current = false;
          statusCheckingRef.current = false;
          setStatusChecking(false);
        }
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkStatus();
    };
    window.addEventListener("focus", checkStatus);
    window.addEventListener("pageshow", checkStatus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", checkStatus);
      window.removeEventListener("pageshow", checkStatus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [documentId, generation, isDemo, isOnline, loading, notFound, cachedEditFor, markUnavailable]);

  // Auto-Save Logic. Immediately cache unsaved code (online debounce included) so a crash/reload
  // cannot lose it; a successful ACK clears only the matching owner/id snapshot.
  const cacheOfflineEdit = useCallback(
    (newCode: string, lifetime: ClientLifetime | null) => {
      if (!lifetime) return;
      const edit: OfflineEdit = {
        ownerKey: lifetime.ownerKey,
        diagramId: documentId,
        baseCode: baseCodeRef.current,
        pendingCode: newCode,
        updatedAt: Date.now(),
      };
      // Always keep an in-memory copy so the edit survives even if localStorage is full/disabled;
      // the persistent write is best-effort on top of it.
      inMemoryPendingRef.current = edit;
      saveOfflineEdit(lifetime.owner, edit);
      retryAttemptRef.current = 0; // fresh edit → fresh retry budget
      setOfflinePending(true);
      hasUnsavedChangesRef.current = true;
      setClientUnsavedWork(true);
    },
    [documentId],
  );

  const saveCode = useCallback(
    async (newCode: string, capturedLifetime?: ClientLifetime | null): Promise<SaveOutcome> => {
      const lifetime = capturedLifetime ?? captureClientLifetime();
      const epoch = documentEpochRef.current;
      const live = () => epoch === documentEpochRef.current && isCurrentClientLifetime(lifetime);
      // Offline at fire time: cache locally instead of hitting the network; the
      // sync-on-reconnect effect replays the cached edit once connectivity returns.
      // `saving` is deliberately untouched — no request is in flight.
      if (statusCheckingRef.current) {
        deferredSyncRef.current = true;
        return "cancelled";
      }
      if (!loadedRef.current) return "cancelled";
      if (unavailableRef.current) return "failed";
      if (isOfflineRef.current) {
        cacheOfflineEdit(newCode, lifetime);
        return "offline";
      }
      if (!lifetime) return "cancelled";
      savingRef.current = true;
      setSaving(true);
      try {
        // Conditional update: `expectedCode` is the server state we last saw. A 409 means the
        // server moved on — e.g. the user edited offline and reconnected within the debounce
        // window, or another tab saved — so surface a conflict instead of silently clobbering
        // the concurrent change.
        const res = await apiFetch(
          appUrl(`/api/diagrams/${documentId}`),
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: newCode, expectedCode: baseCodeRef.current }),
          },
          lifetime,
        );
        if (!live()) return "cancelled";
        if (
          unavailableRef.current &&
          res.status !== 401 &&
          res.status !== 403 &&
          res.status !== 409
        )
          return "failed";
        if (res.status === 409) {
          const serverDoc = await res.json();
          if (!live()) return "cancelled";
          if (serverDoc?.error === "owner_changed") {
            invalidateClientIdentity("identity");
            return "cancelled";
          }
          if (unavailableRef.current) return "cancelled";
          cacheOfflineEdit(newCode, lifetime);
          retryPausedRef.current = true;
          setConflict({
            baseCode: baseCodeRef.current,
            pendingCode: newCode,
            serverCode: serverDoc.code,
          });
          return "conflict";
        }
        if (res.status === 401) {
          invalidateClientIdentity("identity");
          return "cancelled";
        }
        if (res.status === 403) {
          if (res.headers.get("x-livemaid-workspace-denied") === "1") {
            invalidateClientIdentity("denied");
            return "cancelled";
          }
          toast.error("Failed to auto-save");
          return "failed";
        }
        if (res.status === 404 && loadedRef.current) {
          markUnavailable();
          return "failed";
        }
        if (!res.ok) {
          // Server responded with an error — surface it, keep the dirty flag, do NOT
          // cache as an offline edit (the server is reachable; this is not an outage).
          toast.error("Failed to auto-save");
          getTelemetry()?.captureMessage("Auto-save failed", "error", { documentId });
          return "failed";
        }

        const updatedDoc = await res.json();
        if (!live() || unavailableRef.current) return "cancelled";
        setDoc(updatedDoc);
        baseCodeRef.current = newCode;
        retryAttemptRef.current = 0;
        if (codeRef.current === newCode) {
          // This PUT carried the latest editor snapshot — safe to settle.
          settlePending(newCode, lifetime);
        } else {
          // A newer edit exists (an older PUT completed late) — keep the pending state and
          // rebase the cached edit onto this newly confirmed server code so the pending sync
          // applies cleanly instead of surfacing a stale-base conflict.
          const cached = cachedEditFor(lifetime);
          if (cached) {
            const rebased: OfflineEdit = { ...cached, baseCode: newCode };
            inMemoryPendingRef.current = rebased;
            saveOfflineEdit(lifetime.owner, rebased);
          }
        }
        getTelemetry()?.addBreadcrumb({
          category: "editor",
          message: "Auto-save succeeded",
          data: { documentId },
        });
        return "saved";
      } catch {
        // An abort is cancellation, never an offline draft. Only a real network failure while
        // this lifetime is still current caches the edit.
        if (!live() || unavailableRef.current) return "cancelled";
        cacheOfflineEdit(newCode, lifetime);
        toast.error("Offline: changes saved locally and will sync when reconnected");
        return "offline";
        // Keep the dirty flag set so the unload guard still protects the unsaved edit.
      } finally {
        if (live()) {
          savingRef.current = false;
          setSaving(false);
        }
      }
    },
    [documentId, cacheOfflineEdit, settlePending, cachedEditFor, markUnavailable],
  );

  const handleCodeChange = useCallback(
    (value: string | undefined, onResetSelection?: () => void) => {
      if (statusCheckingRef.current || (!isDemo && !loadedRef.current)) return;
      const newCode = value || "";
      setCode(newCode);

      const lifetime = captureClientLifetime();
      void renderMermaid(newCode, lifetime, onResetSelection);

      if (isDemo) return;

      // Mark as dirty immediately on edit; cleared only once the debounced save succeeds. The
      // unload guard reads this ref so it warns ONLY while there is genuinely unsaved work in the
      // pipeline (debounce window + in-flight PUT), never when everything is already persisted.
      hasUnsavedChangesRef.current = true;
      setClientUnsavedWork(true);

      // Capture the owner at scheduling time; a changed cookie must not retarget this write.
      cacheOfflineEdit(newCode, lifetime);

      // Trigger auto-save
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      if (unavailableRef.current) return;
      const epoch = documentEpochRef.current;
      saveTimeoutRef.current = setTimeout(() => {
        if (
          epoch === documentEpochRef.current &&
          !unavailableRef.current &&
          isCurrentClientLifetime(lifetime)
        ) {
          void saveCode(newCode, lifetime);
        }
      }, DEBOUNCE_MS);
    },
    [renderMermaid, saveCode, isDemo, cacheOfflineEdit],
  );

  // Immediate conditional save used by rollback: the caller receives the real outcome so it can
  // only report success after the server acknowledgement.
  const rollbackToCode = useCallback(
    async (value: string): Promise<SaveOutcome> => {
      if (statusCheckingRef.current || (!isDemo && !loadedRef.current)) return "cancelled";
      const newCode = value || "";
      setCode(newCode);
      codeRef.current = newCode;

      const lifetime = captureClientLifetime();
      void renderMermaid(newCode, lifetime);

      if (isDemo) return "failed";

      hasUnsavedChangesRef.current = true;
      setClientUnsavedWork(true);
      cacheOfflineEdit(newCode, lifetime);

      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (!lifetime) return "cancelled";
      return saveCode(newCode, lifetime);
    },
    [renderMermaid, saveCode, isDemo, cacheOfflineEdit],
  );

  // Replay a cached offline edit against the server. Idempotent via `syncingRef`.
  const syncPendingEdit = useCallback(async () => {
    if (statusCheckingRef.current) {
      deferredSyncRef.current = true;
      return;
    }
    if (syncingRef.current || unavailableRef.current || !loadedRef.current) return;
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    const epoch = documentEpochRef.current;
    const live = () => epoch === documentEpochRef.current && isCurrentClientLifetime(lifetime);
    // Prefer the persistent cache; fall back to the in-memory copy retained when
    // localStorage persistence failed, so the edit is still replayed this session.
    const edit = cachedEditFor(lifetime);
    if (!edit) {
      setOfflinePending(false);
      return;
    }
    syncingRef.current = true;
    setSyncing(true);
    try {
      // Conditional PUT: the server rejects with 409 + its current doc when the base this
      // edit was built on no longer matches — a single atomic check, no GET→PUT race window.
      const putRes = await apiFetch(
        appUrl(`/api/diagrams/${documentId}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: edit.pendingCode, expectedCode: edit.baseCode }),
        },
        lifetime,
      );
      if (!live()) return;
      if (
        unavailableRef.current &&
        putRes.status !== 401 &&
        putRes.status !== 403 &&
        putRes.status !== 409
      )
        return;
      if (putRes.ok) {
        const updatedDoc = await putRes.json();
        if (!live() || unavailableRef.current) return;
        setDoc(updatedDoc);
        // Only settle when the replayed snapshot is still the current edit. If the user made a
        // newer edit during the sync, leave the cache, pending flag, and dirty flag intact so
        // the newer edit is preserved and still protected by the unload guard.
        if (codeRef.current === edit.pendingCode) {
          settlePending(edit.pendingCode, lifetime);
          toast.success("Back online — your changes are synced");
        }
      } else if (putRes.status === 409) {
        const serverDoc = await putRes.json();
        if (!live()) return;
        if (serverDoc?.error === "owner_changed") {
          invalidateClientIdentity("identity");
          return;
        }
        if (unavailableRef.current) return;
        const serverCode: string = serverDoc.code;
        if (serverCode === edit.pendingCode) {
          // A prior PUT already landed but its response was lost — the server holds our edit.
          // Settle without re-PUTting, still guarded by the current-snapshot check.
          setDoc(serverDoc);
          if (codeRef.current === edit.pendingCode) {
            settlePending(edit.pendingCode, lifetime);
            toast.success("Back online — your changes are synced");
          }
        } else {
          // The server moved on since the cached base — surface a conflict instead of
          // silently clobbering either side, and pause auto-retries so the dialog doesn't
          // reopen behind the user's back while they read it.
          retryPausedRef.current = true;
          setConflict({ baseCode: edit.baseCode, pendingCode: edit.pendingCode, serverCode });
        }
      } else if (putRes.status === 404 && loadedRef.current) {
        markUnavailable();
      } else if (putRes.status === 401) {
        invalidateClientIdentity("identity");
      } else if (putRes.status === 403) {
        if (putRes.headers.get("x-livemaid-workspace-denied") === "1") {
          invalidateClientIdentity("denied");
        }
      }
      // Other non-ok statuses: server-side failure — keep the cache; retried on the next
      // attempt. Silent by design.
    } catch {
      // Network error — keep the cache and pending flag; retried via backoff / next online
      // transition. Silent by design. An abort is not cached (the lifetime is already stale).
    } finally {
      if (live()) {
        syncingRef.current = false;
        setSyncing(false);
      }
    }
  }, [documentId, settlePending, cachedEditFor, markUnavailable]);

  useEffect(() => {
    // `loading` gate ensures the initial fetch has settled (and any cached edit was
    // restored) before the first sync attempt runs.
    if (isDemo || !isOnline || loading || notFound || unavailableRef.current) return;
    // A fresh online transition resumes auto-retries (they pause after a conflict is
    // detected or cancelled — see the retry effect below).
    retryPausedRef.current = false;
    void syncPendingEdit();
  }, [isDemo, isOnline, loading, notFound, generation, syncPendingEdit]);

  useEffect(() => {
    if (statusChecking || !deferredSyncRef.current || !isOnline || notFound) return;
    deferredSyncRef.current = false;
    void syncPendingEdit();
  }, [statusChecking, isOnline, notFound, syncPendingEdit]);

  // Bounded backoff auto-retry. A save can throw while the browser still reports online (server
  // recovering / transient blip) — the isOnline-driven effect above never re-fires in that case,
  // so without this a cached edit could sit in "Pending sync" indefinitely. Retry with backoff
  // while a pending edit exists, capped so a permanently-down server doesn't hammer forever.
  // Depends on `syncing` so each completed failed attempt schedules the next backoff attempt.
  // Paused while a conflict is pending (or was cancelled) — retried only on a new online
  // transition or an explicit resolution.
  useEffect(() => {
    if (isDemo || !isOnline || loading || syncing || saving || notFound || unavailable) return;
    if (conflict !== null || retryPausedRef.current) return;
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    const edit = cachedEditFor(lifetime);
    if (!edit) return;
    if (retryAttemptRef.current >= RETRY_MAX) return;
    const delay = RETRY_BASE_MS * 2 ** retryAttemptRef.current;
    retryAttemptRef.current += 1;
    const epoch = documentEpochRef.current;
    const t = setTimeout(() => {
      if (epoch === documentEpochRef.current && !unavailableRef.current) void syncPendingEdit();
    }, delay);
    return () => clearTimeout(t);
  }, [
    isDemo,
    isOnline,
    loading,
    syncing,
    saving,
    conflict,
    notFound,
    unavailable,
    documentId,
    generation,
    offlinePending,
    syncPendingEdit,
    cachedEditFor,
  ]);

  const resolveConflict = useCallback(
    async (mode: "mine" | "server" | "cancel") => {
      if (!conflict || statusCheckingRef.current || !loadedRef.current || unavailableRef.current)
        return;
      if (mode === "cancel") {
        // Keep the cache and dirty flag so the next reconnect retries the sync.
        setConflict(null);
        return;
      }
      const lifetime = captureClientLifetime();
      if (!lifetime) return;
      const epoch = documentEpochRef.current;
      const live = () => epoch === documentEpochRef.current && isCurrentClientLifetime(lifetime);
      if (mode === "server") {
        if (!live()) return;
        // The server already holds this code — adopt it locally, no PUT needed.
        setCode(conflict.serverCode);
        void renderMermaid(conflict.serverCode, lifetime);
        clearOfflineEdit(lifetime.owner, documentId);
        inMemoryPendingRef.current = null;
        retryAttemptRef.current = 0;
        baseCodeRef.current = conflict.serverCode;
        setOfflinePending(false);
        hasUnsavedChangesRef.current = false;
        setClientUnsavedWork(false);
        setDoc((prev) => (prev ? { ...prev, code: conflict.serverCode } : prev));
        setConflict(null);
        return;
      }
      try {
        // Conditional on the server version the user just reviewed and chose to override: if
        // yet another save landed in the meantime, re-surface the conflict with the fresher
        // server copy instead of silently overwriting it.
        const res = await apiFetch(
          appUrl(`/api/diagrams/${documentId}`),
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: conflict.pendingCode, expectedCode: conflict.serverCode }),
          },
          lifetime,
        );
        if (!live()) return;
        if (
          unavailableRef.current &&
          res.status !== 401 &&
          res.status !== 403 &&
          res.status !== 409
        )
          return;
        if (res.status === 409) {
          const serverDoc = await res.json();
          if (!live()) return;
          if (serverDoc?.error === "owner_changed") {
            invalidateClientIdentity("identity");
            return;
          }
          if (unavailableRef.current) return;
          setConflict({ ...conflict, serverCode: serverDoc.code });
          return;
        }
        if (res.status === 401) {
          invalidateClientIdentity("identity");
          return;
        }
        if (res.status === 404 && loadedRef.current) {
          markUnavailable();
          return;
        }
        if (!res.ok) throw new Error("Failed to resolve conflict");
        const updatedDoc = await res.json();
        if (!live() || unavailableRef.current) return;
        setDoc(updatedDoc);
        // Same current-snapshot guard as the auto-sync path: only settle when the resolved code
        // is still what's on screen, so a newer edit made mid-request isn't clobbered.
        if (codeRef.current === conflict.pendingCode) {
          settlePending(conflict.pendingCode, lifetime);
        }
        setConflict(null);
      } catch {
        if (live() && !unavailableRef.current) {
          toast.error("Failed to sync — still offline");
        }
      }
    },
    [conflict, documentId, renderMermaid, settlePending, markUnavailable],
  );

  return {
    doc,
    setDoc,
    code,
    setCode,
    loading,
    setLoading,
    notFound,
    unavailable,
    statusChecking,
    saving,
    setSaving,
    svgContent,
    setSvgContent,
    currentTheme,
    setCurrentTheme,
    currentFont,
    setCurrentFont,
    parseError,
    setParseError,
    isBlankDiagram: code.trim().length === 0,
    renderIdRef,
    handleCodeChange,
    rollbackToCode,
    hasUnsavedChangesRef,
    isOffline,
    offlinePending,
    syncing,
    conflict,
    resolveConflict,
  };
}

// Mermaid emits `xlink:href` for `click` links but does not always declare the namespace on the
// root <svg>. Parsing that string as XML (below) then fails with "Namespace prefix xlink for href
// on a is not defined" and the whole diagram is replaced by the parser error. Declare it when
// missing before any XML parse.
export function ensureSvgXlinkNamespace(svgString: string): string {
  if (!svgString.includes("xlink:") || !svgString.includes("<svg")) return svgString;
  return svgString.replace(/<svg\b([^>]*)>/, (match, attrs: string) =>
    /xmlns:xlink\s*=/.test(attrs)
      ? match
      : `<svg xmlns:xlink="http://www.w3.org/1999/xlink"${attrs}>`,
  );
}

export function addInteractionHelpersToSvg(svgString: string): string {
  if (typeof window === "undefined") return svgString;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(ensureSvgXlinkNamespace(svgString), "image/svg+xml");
    if (doc.querySelector("parsererror")) return svgString;

    // Mermaid flowchart labels are often rendered in foreignObject HTML blocks.
    // In some browsers those inner HTML clicks do not bubble reliably to outer SVG
    // containers, so single-click selection never fires. Make labels transparent
    // to pointer events so clicks hit the underlying SVG node/edge geometry.
    const foreignObjects = doc.querySelectorAll("foreignObject");
    foreignObjects.forEach((fo) => {
      const existingStyle = fo.getAttribute("style") || "";
      fo.setAttribute("style", `${existingStyle};pointer-events:none !important;`);
      fo.setAttribute("pointer-events", "none");
      const descendants = fo.querySelectorAll("*");
      descendants.forEach((el) => {
        const childStyle = el.getAttribute("style") || "";
        el.setAttribute("style", `${childStyle};pointer-events:none !important;`);
      });
    });

    const paths = doc.querySelectorAll("path.flowchart-link, .edgePath path.path");
    paths.forEach((path) => {
      const clone = path.cloneNode(true) as SVGElement;

      clone.classList.add("flowchart-link-hit-target");
      if (path.id) {
        clone.id = `${path.id}-hit-target`;
      }

      clone.removeAttribute("stroke-dasharray");
      clone.setAttribute("stroke-width", "30px");
      clone.setAttribute("stroke", "transparent");
      clone.setAttribute("fill", "none");
      clone.setAttribute("opacity", "0.01");
      clone.setAttribute(
        "style",
        "stroke-width: 30px !important; stroke: transparent !important; fill: none !important; opacity: 0.01 !important; cursor: pointer !important; pointer-events: stroke !important;",
      );

      if (path.parentNode) {
        path.parentNode.insertBefore(clone, path);
      }
    });

    // Subgraph cluster backgrounds (`g.cluster > rect`) are filled rectangles. Without this
    // tweak their painted interiors catch pointer events, so a double-click near an edge label
    // can select the enclosing subgraph instead of editing the edge label. Make only the border
    // clickable while keeping the cluster title/label itself clickable via `bounding-box`.
    const clusterRects = doc.querySelectorAll("g.cluster > rect.rect, g.cluster > rect");
    clusterRects.forEach((rect) => {
      rect.setAttribute("pointer-events", "stroke");
      const existingStyle = rect.getAttribute("style") || "";
      rect.setAttribute("style", `${existingStyle};pointer-events: stroke !important;`);
    });

    const clusterLabels = doc.querySelectorAll("g.cluster-label");
    clusterLabels.forEach((label) => {
      label.setAttribute("pointer-events", "bounding-box");
      const existingStyle = label.getAttribute("style") || "";
      label.setAttribute("style", `${existingStyle};pointer-events: bounding-box !important;`);
    });

    // Edge label hit-targets: add invisible rects over each edge label so the label
    // text area has a generous clickable target, even though the foreignObject itself
    // has pointer-events: none (set above). The data-id on the edgeLabel is used to
    // resolve the edge back to its source path.
    const edgeLabelGroups = doc.querySelectorAll(".edgeLabel");
    edgeLabelGroups.forEach((el) => {
      const fo = el.querySelector("foreignObject");
      if (!fo) return;
      if (!fo.textContent?.trim()) return;

      const x = parseFloat(fo.getAttribute("x") || "0");
      const y = parseFloat(fo.getAttribute("y") || "0");
      const w = parseFloat(fo.getAttribute("width") || "0");
      const h = parseFloat(fo.getAttribute("height") || "0");
      if (w === 0 || h === 0) return;

      const padding = 16;
      const rect = doc.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.classList.add("edge-label-hit-target");
      rect.setAttribute("x", String(x - padding));
      rect.setAttribute("y", String(y - padding));
      rect.setAttribute("width", String(w + padding * 2));
      rect.setAttribute("height", String(h + padding * 2));
      rect.setAttribute("fill", "transparent");
      rect.setAttribute("opacity", "0.01");
      rect.setAttribute(
        "style",
        "fill: transparent !important; opacity: 0.01 !important; cursor: pointer !important; pointer-events: all !important;",
      );

      const dataId =
        el.getAttribute("data-id") ??
        el.querySelector("[data-id]")?.getAttribute("data-id") ??
        null;
      if (dataId) rect.setAttribute("data-id", dataId);

      fo.parentNode?.insertBefore(rect, fo);
    });

    // Class-diagram relationship edges (`path.relation`) get the same wide transparent hit-target
    // treatment so the thin connector line is easy to click. The clone keeps the stable `data-id`
    // (`id_<Src>_<Dst>_<N>`) used to resolve the edge back to its source line, but drops the id and
    // arrow markers so it neither duplicates ids nor paints a second arrowhead.
    const relationPaths = doc.querySelectorAll("path.relation");
    relationPaths.forEach((path) => {
      const clone = path.cloneNode(true) as SVGElement;
      // Strip the `relation` class so the clone is ONLY `class-relation-hit-target`. Keeping
      // `relation` would make `path.relation[data-id=…]` (selection re-resolve) and `path.relation`
      // queries ambiguously match the transparent hit-target instead of the visible line, and the
      // hover-highlight CSS would target the invisible clone.
      clone.classList.remove("relation");
      // Also drop Mermaid's line-pattern classes (`edge-pattern-dashed` / `edge-pattern-dotted`).
      // They apply `stroke-dasharray` via CSS, which would make the transparent hit-target itself
      // dashed/dotted — clicks then fall through the GAPS between dashes and the edge becomes nearly
      // impossible to select (this is the "dashed connection can't be selected" bug). We need a
      // SOLID continuous stroke for hit-testing regardless of the visible line's pattern.
      clone.classList.remove("edge-pattern-dashed", "edge-pattern-dotted");
      clone.classList.add("class-relation-hit-target");
      const dataId = path.getAttribute("data-id");
      if (dataId) clone.setAttribute("data-id", dataId);
      clone.removeAttribute("id");
      clone.removeAttribute("marker-start");
      clone.removeAttribute("marker-end");
      clone.removeAttribute("stroke-dasharray");
      clone.setAttribute("stroke-width", "50px");
      clone.setAttribute("stroke", "transparent");
      clone.setAttribute("fill", "none");
      clone.setAttribute("opacity", "0.01");
      clone.setAttribute(
        "style",
        // `stroke-dasharray: none` defeats any residual CSS dash so the hit-target is a solid
        // continuous 50px stroke that is clickable anywhere along its length.
        "stroke-width: 50px !important; stroke: transparent !important; fill: none !important; opacity: 0.01 !important; cursor: pointer !important; pointer-events: stroke !important; stroke-dasharray: none !important;",
      );
      if (path.parentNode) {
        path.parentNode.insertBefore(clone, path);
      }
    });

    // ER-diagram relationship edges (`path.relationshipLine`) get the same wide transparent
    // hit-target treatment. The clone keeps the stable `data-id` (`id_<srcSvgId>_<dstSvgId>_<N>`)
    // used to resolve the edge back to its source line, but drops the id and arrow markers so it
    // neither duplicates ids nor paints a second crow's-foot.
    const erRelationPaths = doc.querySelectorAll("path.relationshipLine");
    erRelationPaths.forEach((path) => {
      const clone = path.cloneNode(true) as SVGElement;
      // Strip `relationshipLine` so the clone is ONLY `er-relation-hit-target` (keeps
      // `path.relationshipLine[data-id=…]` selection re-resolve + hover CSS unambiguous).
      clone.classList.remove("relationshipLine");
      // Drop Mermaid's line-pattern classes so the transparent hit-target is a SOLID continuous
      // stroke (otherwise clicks fall through the gaps of a dashed/non-identifying relationship).
      clone.classList.remove("edge-pattern-dashed", "edge-pattern-dotted");
      clone.classList.add("er-relation-hit-target");
      const dataId = path.getAttribute("data-id");
      if (dataId) clone.setAttribute("data-id", dataId);
      clone.removeAttribute("id");
      clone.removeAttribute("marker-start");
      clone.removeAttribute("marker-end");
      clone.removeAttribute("stroke-dasharray");
      clone.setAttribute("stroke-width", "50px");
      clone.setAttribute("stroke", "transparent");
      clone.setAttribute("fill", "none");
      clone.setAttribute("opacity", "0.01");
      clone.setAttribute(
        "style",
        "stroke-width: 50px !important; stroke: transparent !important; fill: none !important; opacity: 0.01 !important; cursor: pointer !important; pointer-events: stroke !important;",
      );
      if (path.parentNode) {
        path.parentNode.insertBefore(clone, path);
      }
    });

    // State-diagram transitions (`path.transition`) get the same wide transparent hit-target. The
    // clone keeps the stable `data-id` (`edge<N>`, a code-order index used to resolve the transition
    // back to its source line), but drops the id + arrow markers. Note-edges (`.note-edge`, the
    // connector from a state to its note) are EXCLUDED — they are not selectable transitions.
    const stateTransitionPaths = doc.querySelectorAll("path.transition:not(.note-edge)");
    stateTransitionPaths.forEach((path) => {
      const clone = path.cloneNode(true) as SVGElement;
      clone.classList.remove("transition");
      clone.classList.remove("edge-pattern-dashed", "edge-pattern-dotted");
      clone.classList.add("state-transition-hit-target");
      const dataId = path.getAttribute("data-id");
      if (dataId) clone.setAttribute("data-id", dataId);
      clone.removeAttribute("id");
      clone.removeAttribute("marker-start");
      clone.removeAttribute("marker-end");
      clone.removeAttribute("stroke-dasharray");
      clone.setAttribute("stroke-width", "50px");
      clone.setAttribute("stroke", "transparent");
      clone.setAttribute("fill", "none");
      clone.setAttribute("opacity", "0.01");
      clone.setAttribute(
        "style",
        "stroke-width: 50px !important; stroke: transparent !important; fill: none !important; opacity: 0.01 !important; cursor: pointer !important; pointer-events: stroke !important;",
      );
      if (path.parentNode) {
        path.parentNode.insertBefore(clone, path);
      }
    });

    // Timeline diagram title — Mermaid's timeline renderer draws the title as a plain `<text>`
    // element (without any CSS class). Add `timelineDiagramTitleText` so double-click detection
    // and pointer-cursor styling work consistently with ER/Class/State diagram titles.
    const timelineTitleText = doc.querySelector('svg > text[font-weight="bold"][font-size="4ex"]');
    if (timelineTitleText) {
      timelineTitleText.classList.add("timelineDiagramTitleText");
    }

    const serializer = new XMLSerializer();
    return serializer.serializeToString(doc);
  } catch (error) {
    console.error("Failed to add SVG interaction helpers:", error);
    return svgString;
  }
}

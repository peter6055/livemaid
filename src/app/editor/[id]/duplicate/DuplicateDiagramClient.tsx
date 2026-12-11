"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import {
  clearDuplicateSnapshot,
  readDuplicateSnapshot,
  type DuplicatePayload,
} from "@/lib/api/duplicateSnapshot";
import { captureClientLifetime, isCurrentClientLifetime } from "@/lib/clientIdentity";
import { useClientIdentity } from "@/lib/clientIdentityProvider";
import { Loader2, FileQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";

// Standalone-mode duplicate flow. In auth mode the server page has already validated the
// session and redirected a workspace user to the scoped duplicate route, so this client only
// runs where no workspace authority is required. One POST per mount (StrictMode runs effects
// twice).
export default function DuplicateDiagramClient({ diagramId }: { diagramId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { owner, generation } = useClientIdentity();
  const token = searchParams.get("token");
  const [error, setError] = useState("");
  // One POST per mount. React StrictMode invokes effects twice in development; without this the
  // header's Duplicate action created two copies per click.
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    if (!owner) return;
    startedRef.current = true;

    const run = async () => {
      // Defence in depth: a workspace owner never copies through the flat client.
      if (owner.workspaceId) {
        router.replace(
          appUrl(
            `/workspace/${owner.workspaceId}/editor/${diagramId}/duplicate${
              token ? `?token=${encodeURIComponent(token)}` : ""
            }`,
          ),
        );
        return;
      }

      // A supplied token must resolve to THIS owner + source; foreign/malformed/legacy tokens are
      // an error, never a silent fallback to the live source.
      const payload: DuplicatePayload | null = token
        ? readDuplicateSnapshot(owner, diagramId, token)
        : null;
      if (token && !payload) {
        setError("This duplicate link is invalid or expired.");
        return;
      }

      const lifetime = captureClientLifetime();
      if (!lifetime) return;

      try {
        // The API authorizes the live source at admission and server-stamps identity/type. A
        // snapshot (if present) only carries the unsaved name/code/folder override.
        const body = payload
          ? { name: payload.name, code: payload.code, folderId: payload.folderId }
          : {};

        const createRes = await apiFetch(
          appUrl(`/api/diagrams/${diagramId}/duplicate`),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
          lifetime,
        );

        if (!isCurrentClientLifetime(lifetime)) return;
        if (!createRes.ok) throw new Error("Failed to duplicate diagram");
        const newDiagram = await createRes.json();
        if (!isCurrentClientLifetime(lifetime)) return;
        // Clear the captured snapshot on durable success only.
        if (token) clearDuplicateSnapshot(owner, token);
        router.replace(appUrl(`/editor/${newDiagram.id}`));
      } catch {
        if (!isCurrentClientLifetime(lifetime)) return;
        setError("Failed to duplicate diagram.");
      }
    };

    void run();
  }, [owner, generation, diagramId, router, searchParams, token]);

  if (error) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-5 bg-background px-6 text-center text-foreground">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-red-500/10">
          <FileQuestion className="h-8 w-8 text-red-500" />
        </div>
        <div className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold">Duplicate failed</h1>
          <p className="max-w-md text-sm text-muted-foreground">{error}</p>
        </div>
        <Button onClick={() => router.replace(appUrl(`/editor/${diagramId}`))}>
          Back to source diagram
        </Button>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-foreground">
      <Loader2 className="h-12 w-12 animate-spin text-indigo-500" />
      <p className="text-lg font-medium">Duplicating diagram...</p>
    </main>
  );
}

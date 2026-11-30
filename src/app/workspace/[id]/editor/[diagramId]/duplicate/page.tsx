"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import { Loader2, FileQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";

interface DuplicatePayload {
  name: string;
  code: string;
  type: string;
  folderId: string | null;
}

// Workspace-mode duplicate (ED-13). Same flow as the standalone page: read the source through the
// workspace-scoped API and POST a copy. The API pins workspace ownership from the session, so the
// copy lands in the same workspace. One POST per mount (StrictMode invokes effects twice).
export default function WorkspaceDuplicateDiagramPage() {
  const router = useRouter();
  const params = useParams<{ id: string; diagramId: string }>();
  const { id: workspaceId, diagramId } = params;
  const [error, setError] = useState("");
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const run = async () => {
      try {
        const sourceRes = await apiFetch(appUrl(`/api/diagrams/${diagramId}`));
        if (!sourceRes.ok) throw new Error("Source diagram not found");
        const source = (await sourceRes.json()) as {
          name: string;
          code: string;
          type: string;
          folderId?: string | null;
        };
        const payload: DuplicatePayload = {
          name: `${source.name} (Copy)`,
          code: source.code,
          type: source.type,
          folderId: source.folderId ?? null,
        };

        const createRes = await apiFetch(appUrl("/api/diagrams"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!createRes.ok) throw new Error("Failed to duplicate diagram");
        const created = (await createRes.json()) as { id: string };
        router.replace(appUrl(`/workspace/${workspaceId}/editor/${created.id}`));
      } catch {
        setError("Failed to duplicate diagram.");
      }
    };

    void run();
  }, [diagramId, router, workspaceId]);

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
        <Button
          onClick={() => router.replace(appUrl(`/workspace/${workspaceId}/editor/${diagramId}`))}
        >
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

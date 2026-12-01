"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import {
  clearDuplicateSnapshot,
  readDuplicateSnapshot,
  type DuplicatePayload,
} from "@/lib/api/duplicateSnapshot";
import { Loader2, FileQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";

interface AuthSession {
  user?: {
    workspaceId?: string;
  };
}

async function fetchSession(): Promise<AuthSession | null> {
  try {
    const res = await fetch(appUrl("/api/auth/session"), { credentials: "same-origin" });
    if (!res.ok) return null;
    return (await res.json()) as AuthSession;
  } catch {
    return null;
  }
}

export default function DuplicateDiagramPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const [error, setError] = useState("");
  const [authChecked, setAuthChecked] = useState(false);
  // One POST per mount. React StrictMode invokes effects twice in development; without this the
  // header's Duplicate action created two copies per click.
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const run = async () => {
      const session = await fetchSession();
      if (session?.user?.workspaceId) {
        router.replace(
          appUrl(`/workspace/${session.user.workspaceId}/editor/${params.id}/duplicate`),
        );
        return;
      }
      setAuthChecked(true);

      const token = searchParams.get("token");
      let payload: DuplicatePayload | null = readDuplicateSnapshot(token);

      try {
        if (!payload) {
          const sourceRes = await apiFetch(appUrl(`/api/diagrams/${params.id}`));
          if (!sourceRes.ok) throw new Error("Source diagram not found");
          const source = await sourceRes.json();
          payload = {
            name: `${source.name} (Copy)`,
            code: source.code,
            type: source.type,
            folderId: source.folderId ?? null,
          };
        }

        const createRes = await apiFetch(appUrl("/api/diagrams"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        if (!createRes.ok) throw new Error("Failed to duplicate diagram");
        const newDiagram = await createRes.json();
        clearDuplicateSnapshot(token);
        // Navigate even if StrictMode's first effect was cleaned up — the copy exists and this is
        // the only run that performed it.
        router.replace(appUrl(`/editor/${newDiagram.id}`));
      } catch {
        clearDuplicateSnapshot(token);
        setError("Failed to duplicate diagram.");
      }
    };

    void run();
  }, [params.id, router, searchParams]);

  if (!authChecked) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-foreground">
        <Loader2 className="h-12 w-12 animate-spin text-indigo-500" />
        <p className="text-lg font-medium">Checking session...</p>
      </main>
    );
  }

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
        <Button onClick={() => router.replace(appUrl(`/editor/${params.id}`))}>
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

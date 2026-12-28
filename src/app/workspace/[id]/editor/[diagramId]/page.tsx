import { isDemoMode } from "@/lib/env";
import LiveMaidEditor from "@/components/LiveMaidEditor";
import { getPageSession } from "@/lib/auth/pageAccess";
import { connection } from "next/server";

export default async function WorkspaceEditorPage({
  params,
}: {
  params: Promise<{ id: string; diagramId: string }>;
}) {
  // Read DEMO_MODE at request time (runtime), never baked at build time.
  await connection();

  const { id: workspaceId, diagramId } = await params;
  const isDemo = isDemoMode();

  // Current workspace membership precedes the editor mount; diagram-level authority stays
  // with the editing API.
  const session = await getPageSession(
    `/workspace/${encodeURIComponent(workspaceId)}/editor/${encodeURIComponent(diagramId)}`,
    workspaceId,
  );
  const currentUserName = session?.user.name ?? session?.user.email ?? undefined;

  return (
    <LiveMaidEditor
      documentId={diagramId}
      isDemo={isDemo}
      workspaceId={workspaceId}
      currentUserName={currentUserName}
    />
  );
}

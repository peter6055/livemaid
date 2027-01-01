import { WorkspaceMembersManager } from "@/components/WorkspaceMembersManager";
import { getPageSession } from "@/lib/auth/pageAccess";
import { connection } from "next/server";

export default async function WorkspaceMembersPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await connection();
  const { id: workspaceId } = await params;

  // The roster is only mounted for a current member of this workspace.
  await getPageSession(
    `/workspace/${encodeURIComponent(workspaceId)}/settings/members`,
    workspaceId,
  );

  return (
    <main className="p-6 max-w-2xl">
      <h1 className="text-xl font-semibold mb-4">Member management</h1>
      <WorkspaceMembersManager workspaceId={workspaceId} />
    </main>
  );
}

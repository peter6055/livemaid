import { getPageSession } from "@/lib/auth/pageAccess";
import { getWorkspaceById } from "@/lib/auth/workspace";
import { Button } from "@/components/ui/button";
import { connection } from "next/server";
import { appUrl } from "@/lib/api/url";
import Link from "next/link";

export default async function WorkspaceSettingsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // Opt out of build-time prerendering so runtime env flags are read fresh.
  await connection();

  const { id: workspaceId } = await params;

  // Authorize before reading workspace metadata. A DB failure here propagates instead of
  // being rendered as a successful placeholder.
  const session = await getPageSession(
    `/workspace/${encodeURIComponent(workspaceId)}/settings`,
    workspaceId,
  );
  const workspace = await getWorkspaceById(workspaceId);
  const workspaceName = workspace?.name ?? "Workspace";

  return (
    <main className="p-6">
      <h1 className="text-xl font-semibold">{workspaceName}</h1>
      <p className="text-sm text-muted-foreground mt-1">Workspace ID: {workspaceId}</p>
      {session?.user?.email && (
        <p className="text-sm text-muted-foreground">Signed in as {session.user.email}</p>
      )}
      <div className="mt-6">
        <Link href={appUrl(`/workspace/${workspaceId}/settings/members`)}>
          <Button variant="outline">Manage members</Button>
        </Link>
      </div>
    </main>
  );
}

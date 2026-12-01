import { auth, isAuthEnabled } from "@/lib/auth";
import { isDemoMode, getDisplayVersion, getRawVersion } from "@/lib/env";
import Dashboard from "@/components/Dashboard";
import { connection } from "next/server";

export default async function WorkspaceDashboardPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // Opt out of build-time prerendering so DEMO_MODE is read from the live runtime environment.
  await connection();

  const { id: workspaceId } = await params;
  const isDemo = isDemoMode();
  const rawVersion = getRawVersion();
  const displayVersion = getDisplayVersion();

  const authEnabled = await isAuthEnabled();
  const session = authEnabled ? await auth() : null;

  return (
    <Dashboard
      isDemo={isDemo}
      appVersion={displayVersion}
      rawVersion={rawVersion}
      workspaceId={workspaceId}
      workspacesEnabled={authEnabled}
      session={session}
    />
  );
}

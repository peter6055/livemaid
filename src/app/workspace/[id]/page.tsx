import { isAuthEnabled } from "@/lib/auth";
import { getPageSession } from "@/lib/auth/pageAccess";
import { isDemoMode, getDisplayVersion, getRawVersion, getMissingUpgradeEnv } from "@/lib/env";
import Dashboard from "@/components/Dashboard";
import { connection } from "next/server";

export default async function WorkspaceDashboardPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // Opt out of build-time prerendering so MODE is read from the live runtime environment.
  await connection();

  const { id: workspaceId } = await params;
  const isDemo = isDemoMode();
  const rawVersion = getRawVersion();
  const displayVersion = getDisplayVersion();

  const authEnabled = await isAuthEnabled();
  // Authorize before any dashboard data is read, then reuse the validated session for props.
  const session = await getPageSession(
    `/workspace/${encodeURIComponent(workspaceId)}`,
    workspaceId,
  );

  return (
    <Dashboard
      isDemo={isDemo}
      appVersion={displayVersion}
      rawVersion={rawVersion}
      workspaceId={workspaceId}
      workspacesEnabled={authEnabled}
      session={session}
      missingUpgradeEnv={getMissingUpgradeEnv()}
    />
  );
}

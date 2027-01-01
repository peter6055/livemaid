import { isAuthEnabled } from "@/lib/auth";
import { getPageSession } from "@/lib/auth/pageAccess";
import Dashboard from "@/components/Dashboard";
import { connection } from "next/server";
import { isDemoMode, getDisplayVersion, getRawVersion, getMissingUpgradeEnv } from "@/lib/env";
import { redirect } from "next/navigation";
import { getHomeRedirect } from "@/lib/auth/redirects";

export default async function Home() {
  // Opt out of build-time prerendering so MODE is read from the live
  // runtime environment (e.g. Railway service variables) instead of being baked
  // into the static bundle at build time.
  await connection();
  const isDemo = isDemoMode();
  const rawVersion = getRawVersion();
  const displayVersion = getDisplayVersion();
  const authEnabled = await isAuthEnabled();

  // Admission happens before any dashboard data is read; anonymous requests are
  // redirected to canonical login (without a return target for the root page).
  const session = await getPageSession("/");
  const redirectPath = getHomeRedirect(session, isDemo, authEnabled);
  if (redirectPath) {
    redirect(redirectPath);
  }

  return (
    <Dashboard
      isDemo={isDemo}
      appVersion={displayVersion}
      rawVersion={rawVersion}
      workspaceId={session?.user?.workspaceId}
      workspacesEnabled={authEnabled}
      session={session}
      missingUpgradeEnv={getMissingUpgradeEnv()}
    />
  );
}

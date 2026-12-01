import { auth, isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { appUrl } from "@/lib/api/url";

export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  await connection();
  const isDemo = isDemoMode();
  const authEnabled = await isAuthEnabled();

  if (!isDemo && authEnabled) {
    const session = await auth();
    if (!session) {
      redirect(appUrl("/login"));
    }
  }

  return <>{children}</>;
}

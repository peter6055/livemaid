import { auth, isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { appUrl } from "@/lib/api/url";
import { loginPath } from "@/lib/auth/redirects";

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  await connection();
  const isDemo = isDemoMode();
  const authEnabled = await isAuthEnabled();

  if (!isDemo && authEnabled) {
    const session = await auth();
    if (!session) {
      const { id } = await params;
      redirect(appUrl(loginPath(`/workspace/${id}`)));
    }
  }

  return <>{children}</>;
}

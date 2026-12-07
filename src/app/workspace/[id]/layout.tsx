import { connection } from "next/server";
import { getPageSession } from "@/lib/auth/pageAccess";

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  await connection();
  const { id } = await params;

  // Layout admission is not a substitute for the per-page guards below (Next does not
  // re-run a layout for every navigation and child segments still execute), but no
  // workspace child renders without current membership authority.
  await getPageSession(`/workspace/${encodeURIComponent(id)}`, id);

  return <>{children}</>;
}

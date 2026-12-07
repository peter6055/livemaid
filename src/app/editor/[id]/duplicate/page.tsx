import { connection } from "next/server";
import { redirect } from "next/navigation";
import { appUrl } from "@/lib/api/url";
import { getPageSession } from "@/lib/auth/pageAccess";
import { loginPath } from "@/lib/auth/redirects";
import DuplicateDiagramClient from "./DuplicateDiagramClient";

// Guarded server entry. The copy itself stays in the client flow (owns StrictMode/snapshot
// handling); this page only decides whether the request may reach it.
export default async function DuplicateDiagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const { id } = await params;
  const token = (await searchParams).token;
  const query = new URLSearchParams();
  if (typeof token === "string") query.set("token", token);
  const suffix = query.size > 0 ? `?${query}` : "";

  const session = await getPageSession(`/editor/${encodeURIComponent(id)}/duplicate${suffix}`);

  if (session) {
    if (!session.user.workspaceId) {
      redirect(appUrl(loginPath(`/editor/${encodeURIComponent(id)}`)));
    }
    redirect(
      appUrl(
        `/workspace/${session.user.workspaceId}/editor/${encodeURIComponent(id)}/duplicate${suffix}`,
      ),
    );
  }

  return <DuplicateDiagramClient diagramId={id} />;
}

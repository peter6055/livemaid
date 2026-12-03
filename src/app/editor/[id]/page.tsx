import LiveMaidEditor from "@/components/LiveMaidEditor";
import { connection } from "next/server";
import { auth, isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import { redirect } from "next/navigation";
import { getEditorRedirect } from "@/lib/auth/redirects";

export default async function EditorPage({ params }: { params: Promise<{ id: string }> }) {
  // Read DEMO_MODE at request time (runtime), never baked at build time.
  await connection();
  const { id } = await params;
  const isDemo = isDemoMode();
  const authEnabled = await isAuthEnabled();

  const session = authEnabled ? await auth() : null;
  const redirectPath = getEditorRedirect(session, isDemo, authEnabled, id);
  if (redirectPath) {
    redirect(redirectPath);
  }

  return <LiveMaidEditor documentId={id} isDemo={isDemo} />;
}

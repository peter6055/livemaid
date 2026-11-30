import { NextResponse } from "next/server";
import { isAuthEnabled } from "@/lib/auth/appConfig";

// Liveness/readiness probe for containers and orchestrators. Public (the proxy allowlists it).
export const dynamic = "force-dynamic";

export async function GET() {
  let authEnabled = false;
  try {
    authEnabled = await isAuthEnabled();
  } catch {
    // Configuration lookup failure is not a liveness failure; report it as a flag instead.
  }
  return NextResponse.json({ status: "ok", authEnabled }, { status: 200 });
}

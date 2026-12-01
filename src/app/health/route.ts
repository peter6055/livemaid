import { NextResponse } from "next/server";
import { isAuthConfigurationComplete, isAuthEnabled } from "@/lib/auth/appConfig";

// Liveness/readiness probe for containers and orchestrators. Public (the proxy allowlists it).
export const dynamic = "force-dynamic";

export async function GET() {
  let authEnabled = false;
  let authConfigured = false;
  try {
    authEnabled = await isAuthEnabled();
    authConfigured = isAuthConfigurationComplete();
  } catch {
    // Configuration lookup failure is not a liveness failure; report it as a flag instead.
  }
  return NextResponse.json({ status: "ok", authEnabled, authConfigured }, { status: 200 });
}

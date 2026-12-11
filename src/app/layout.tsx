import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { PreferencesProvider } from "@/lib/preferences/provider";
import { LOCAL_PREFERENCE_OWNER } from "@/lib/preferences/store";
import { TelemetryProvider } from "@/lib/telemetry/telemetryProvider";
import { getTelemetryConfig } from "@/lib/telemetry/config";
import { isAuthEnabled } from "@/lib/auth";
import { getClientOwner } from "@/lib/auth/clientOwner";
import { ClientIdentityProvider } from "@/lib/clientIdentityProvider";
import { isDemoMode } from "@/lib/env";
import { headers } from "next/headers";
import { connection } from "next/server";

export const metadata: Metadata = {
  title: "LiveMaid | The WYSIWYG Mermaid Editor",
  description:
    "A fast, local, and visual WYSIWYG editor for Mermaid.js diagrams. Create, edit, and manage your flowcharts and sequence diagrams with a seamless split-screen experience.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // BASE_URL is runtime config, so the layout must render per request instead
  // of baking the value into a prerendered shell.
  await connection();
  // The proxy stamps the per-request nonce. A document without it must not render:
  // the shell CSP would then authorize nothing and hydration would fail closed.
  const nonce = (await headers()).get("x-nonce");
  if (!nonce) {
    throw new Error("Missing document CSP nonce (x-nonce): proxy integration failure");
  }
  const appBase = (process.env.BASE_URL ?? "").replace(/\/$/, "");
  const appBaseScript = `window.__APP_BASE__=${JSON.stringify(appBase).replace(/</g, "\\u003c")}`;
  // The server owner is authoritative. Public pages (login/restricted/error) stay usable when no
  // session exists or the identity dependency is unavailable; the private client subtree then
  // stays unhydrated rather than guessing an owner.
  const mode = isDemoMode() ? "demo" : isAuthEnabled() ? "workspace" : "standalone";
  let owner: Awaited<ReturnType<typeof getClientOwner>> = null;
  try {
    owner = await getClientOwner();
  } catch {
    owner = null;
  }
  // The preference cache and outbox are keyed by user: the signed-in user, or the single implicit
  // standalone user. No session in workspace mode means no owner, so nothing is read or written.
  const ownerId = owner ? owner.userId : isAuthEnabled() ? null : LOCAL_PREFERENCE_OWNER;

  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-background text-foreground">
        <script
          id="livemaid-bootstrap"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: appBaseScript }}
        />
        <ThemeProvider
          nonce={nonce}
          attribute="class"
          defaultTheme="system"
          enableSystem
          enableColorScheme={false}
          disableTransitionOnChange
        >
          {/* Identity wraps preferences/telemetry so an owner change blanks/resets all of them. */}
          <ClientIdentityProvider initialOwner={owner} mode={mode}>
            {/* Preferences load before telemetry: consent flags gate every telemetry call. */}
            <PreferencesProvider key={ownerId ?? "anonymous"} ownerId={ownerId}>
              <TelemetryProvider config={getTelemetryConfig()}>
                {children}
                <Toaster />
              </TelemetryProvider>
            </PreferencesProvider>
          </ClientIdentityProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}

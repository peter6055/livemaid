import { BrandLogo } from "@/components/BrandLogo";
import { Loader2 } from "lucide-react";

// Opened synchronously so the verification window never flashes blank while the provider URL is
// fetched. It holds no data and is replaced by the identity provider as soon as the URL is ready.
export default function PreparingSignInPage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-white p-6 text-[#14102A]">
      <div className="flex w-full max-w-[340px] flex-col items-center gap-6 rounded-[20px] border border-[#E6E2F0] bg-white p-9 text-center shadow-[0_1px_2px_rgba(26,16,51,0.04),0_12px_32px_rgba(26,16,51,0.06)]">
        <div className="flex items-center gap-2.5">
          <BrandLogo className="h-9 w-9 rounded-[10px]" />
          <span className="text-lg font-semibold tracking-tight">LiveMaid</span>
        </div>
        <div role="status" className="flex flex-col items-center gap-3">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-[#5B2FD0]" />
          <p className="text-[15px] font-medium">Preparing sign-in…</p>
          <p className="text-sm leading-normal text-[#585270]">
            Taking you to your identity provider.
          </p>
        </div>
      </div>
    </main>
  );
}

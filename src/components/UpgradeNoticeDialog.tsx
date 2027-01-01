"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { BrandLogo } from "@/components/BrandLogo";
import { buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const MIGRATION_GUIDE_URL = "https://peter6055.github.io/livemaid/deployment/migration-1x-to-2x";
const UPGRADE_ENV_VARS = ["BASE_URL", "MONGODB_URI"];

export function UpgradeNoticeDialog({ missingEnv }: { missingEnv: string[] }) {
  const [open, setOpen] = useState(true);

  if (missingEnv.length === 0) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen} disablePointerDismissal>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto rounded-2xl p-6 text-center sm:max-w-[500px] sm:p-8"
      >
        <div className="mx-auto w-fit">
          <BrandLogo className="h-14 w-14 sm:h-16 sm:w-16" />
        </div>
        <DialogHeader className="mt-3 items-center gap-2 text-center sm:mt-4">
          <DialogTitle className="text-xl font-bold leading-tight tracking-tight sm:text-2xl">
            Welcome to LiveMaid v2
          </DialogTitle>
          <DialogDescription className="mx-auto max-w-sm text-sm leading-relaxed">
            Great to have you here. Finish setup before you start, or your diagrams and preferences
            won&apos;t save.
          </DialogDescription>
        </DialogHeader>

        <ul className="mt-5 flex w-full flex-col gap-3 text-left">
          {UPGRADE_ENV_VARS.map((name) => {
            const set = !missingEnv.includes(name);
            return (
              <li
                key={name}
                className="flex items-center justify-between rounded-xl border border-border bg-muted/40 px-4 py-3.5 sm:px-5 sm:py-4"
              >
                <span className="flex items-center gap-3">
                  {set ? (
                    <span
                      aria-hidden="true"
                      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"
                    >
                      <Check className="h-3 w-3 stroke-[3]" />
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-amber-500 text-xs font-bold leading-none text-black"
                    >
                      !
                    </span>
                  )}
                  <code className="font-mono text-[13px] font-semibold tracking-wide">{name}</code>
                </span>
                <span
                  className={cn(
                    "text-[13px] font-medium",
                    set
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-amber-600 dark:text-amber-400",
                  )}
                >
                  {set ? "Set" : "Missing"}
                </span>
              </li>
            );
          })}
        </ul>

        <p className="mx-auto mt-5 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
          Follow the 1.x to 2.x migration guide to set what&apos;s missing in{" "}
          <code className="font-mono font-semibold text-foreground">.env</code>, then restart the
          app.
        </p>

        <a
          href={MIGRATION_GUIDE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            buttonVariants({ size: "lg" }),
            "mt-5 h-11 w-full rounded-xl bg-[#7a3dff] px-6 text-sm font-semibold text-white hover:bg-[#5B2FD0] sm:h-12",
          )}
        >
          Open migration guide
        </a>
      </DialogContent>
    </Dialog>
  );
}

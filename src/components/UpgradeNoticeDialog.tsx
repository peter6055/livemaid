"use client";

import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const MIGRATION_GUIDE_URL = "https://peter6055.github.io/livemaid/deployment/migration-1x-to-2x";

export function UpgradeNoticeDialog({ missingEnv }: { missingEnv: string[] }) {
  const [open, setOpen] = useState(true);

  if (missingEnv.length === 0) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Welcome to LiveMaid v2</DialogTitle>
          <DialogDescription>
            This deployment is missing {missingEnv.join(" and ")}. Until configured, saving diagram
            changes and preferences will fail.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Set the missing variables in <code>.env</code> and restart the app following the 1.x to
          2.x migration guide. This notice disappears once <code>BASE_URL</code> and{" "}
          <code>MONGODB_URI</code> are populated.
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Continue for now
          </Button>
          <a
            href={MIGRATION_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants(), "bg-[#7a3dff] text-white hover:bg-[#5B2FD0]")}
          >
            Open migration guide
          </a>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

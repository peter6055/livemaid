"use client";

import type { ReactNode } from "react";
import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";
import { MoreVertical } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

// One action menu per card: the ⋮ button and a right-click anywhere on the card open the same items.
// Right-click goes through Base UI's ContextMenu, not a controlled Menu: a controlled Menu is
// treated as hover-opened and closes as soon as the pointer leaves the popup.
// Cards are big targets, so the menu is roomier than the default compact dropdown.
export const cardMenuContentClass = "w-52 p-1.5";
export const cardMenuItemClass = "cursor-pointer gap-2.5 px-2.5 py-2";

export function CardMenu({ items, children }: { items?: ReactNode; children: ReactNode }) {
  if (!items) return <>{children}</>;
  return (
    <ContextMenuPrimitive.Root>
      <ContextMenuPrimitive.Trigger className="contents">{children}</ContextMenuPrimitive.Trigger>
      <DropdownMenuContent className={cardMenuContentClass}>{items}</DropdownMenuContent>
    </ContextMenuPrimitive.Root>
  );
}

export function CardMenuButton({ items }: { items: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label="Card actions"
            className="h-8 w-8 text-muted-foreground hover:text-foreground hover:bg-accent"
          />
        }
      >
        <MoreVertical className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className={cardMenuContentClass}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Tray v2 look (docs/design/DESIGN.md, Maker-B): #151515 panel, 24px tabs p4x14 13/16 500, 28–34px rows, role chips. */
import { cn } from "@/lib/cn";

export const EASE = "ease-[cubic-bezier(.4,0,.2,1)]";

export const tabClass = (on: boolean) =>
  cn(
    "inline-flex h-6 shrink-0 items-center rounded-full px-3.5 text-[13px] leading-4 font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400",
    EASE,
    on ? "bg-[#fdfdfd]/85 text-[#0e0e0e]" : "text-[#a3a3a3] hover:text-white",
  );

export const rowClass =
  "flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[14px] text-[#fdfdfd] outline-none transition-colors duration-100 hover:bg-white/[.06] focus-visible:bg-white/[.06]";

/** Pick role chip: Background = off-white fill; Component = transparent with a #2f2f2f stroke. 36px on tiles, 32px in panels. */
export const roleChip = (role: "background" | "component", size: "tile" | "panel") =>
  cn(
    "inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[14px] leading-5 font-medium whitespace-nowrap outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400",
    EASE,
    size === "tile" ? "h-9" : "h-8",
    role === "background" ? "bg-[#fdfdfd] text-[#0e0e0e]" : "border border-[#2f2f2f] bg-[#0e0e0e]/70 text-[#fdfdfd] backdrop-blur",
  );

export const iconButton =
  "grid size-7 place-items-center rounded-full bg-black/70 text-white outline-none transition-opacity duration-150 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-gray-400";

export const ROLE_LABEL = { background: "Background", component: "Component" } as const;

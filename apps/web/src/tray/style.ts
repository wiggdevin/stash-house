import type { PickRole } from "@stash/schema";
import { cn } from "@/lib/cn";

const EASE = "ease-[cubic-bezier(.4,0,.2,1)]";

export const tabClass = (on: boolean) =>
  cn("inline-flex h-6 shrink-0 items-center rounded-control px-3.5 text-xs leading-4 font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400", EASE, on ? "bg-white/85 text-black" : "text-gray-400 hover:text-white");

export const rowClass = "flex h-[34px] w-full items-center gap-2.5 rounded-row px-2.5 text-left text-sm text-white outline-none transition-colors duration-100 hover:bg-white/[.06] focus-visible:bg-white/[.06]";

// The shared control would paint its hover, pressed and disabled states over the whole 44 px target.
export const iconButton = "absolute size-11 bg-transparent text-white ring-0 backdrop-blur-none transition-opacity duration-150 actionable:hover:bg-transparent before:absolute before:top-1/2 before:left-1/2 before:size-[26px] before:-translate-x-1/2 before:-translate-y-1/2 before:rounded-control before:bg-black/85 actionable:hover:before:bg-black focus-visible:opacity-100 [&_svg]:relative [&_svg]:size-4 [&_svg]:stroke-[2.15]";

export const tileRole = (role: PickRole) =>
  cn("absolute left-0 h-11 max-w-[calc(100%-35px)] min-w-0 bg-transparent pr-2 pl-3.5 actionable:hover:bg-transparent before:absolute before:inset-y-[9px] before:right-0 before:left-1.5 before:rounded-control",
    role === "background" ? "text-black actionable:hover:text-black before:bg-white actionable:hover:before:bg-gray-200" : "text-white before:bg-black/85 actionable:hover:before:bg-black");

export const ROLE_LABEL = { background: "Background", component: "Component" } as const;
export const roleVariant = (role: PickRole) => (role === "background" ? "primary" : "secondary");

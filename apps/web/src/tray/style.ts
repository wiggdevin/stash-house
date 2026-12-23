import { cn } from "@/lib/cn";

const EASE = "ease-[cubic-bezier(.4,0,.2,1)]";

export const tabClass = (on: boolean) =>
  cn("inline-flex h-6 shrink-0 items-center rounded-full px-3.5 text-[13px] leading-4 font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400", EASE, on ? "bg-white/85 text-black" : "text-gray-400 hover:text-white");

export const rowClass = "flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[14px] text-white outline-none transition-colors duration-100 hover:bg-white/[.06] focus-visible:bg-white/[.06]";

export const roleChip = (role: "background" | "component", size: "tile" | "panel") =>
  cn("inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[14px] leading-5 font-medium whitespace-nowrap outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-gray-400", EASE, size === "tile" ? "h-9" : "h-8 max-[641px]:h-12 pointer-coarse:h-12", role === "background" ? "bg-white text-black" : "border border-gray-800 bg-black/70 text-white backdrop-blur");

export const iconButton = "absolute grid size-11 place-items-center rounded-full bg-transparent text-white backdrop-blur-none transition-opacity duration-150 before:absolute before:top-1/2 before:left-1/2 before:size-[26px] before:-translate-x-1/2 before:-translate-y-1/2 before:rounded-full before:bg-black/85 hover:bg-transparent hover:before:bg-black focus-visible:opacity-100 [&_svg]:relative [&_svg]:size-4 [&_svg]:stroke-[2.15]";

export const ROLE_LABEL = { background: "Background", component: "Component" } as const;

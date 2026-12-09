/** Pill row values measured on Savee's Explore topic strip (docs/design/DESIGN.md, Maker layer patterns). */
import { cn } from "@/lib/cn";

export const pillClass = (selected: boolean) =>
  cn(
    "inline-flex h-[39px] shrink-0 items-center gap-2 rounded-full px-5 text-[15px] font-medium whitespace-nowrap",
    "transition-colors duration-150 ease-[cubic-bezier(.4,0,.2,1)] outline-none focus-visible:ring-2 focus-visible:ring-gray-400",
    selected ? "bg-[#fdfdfd] text-[#0e0e0e]" : "border border-[#2f2f2f] text-[#d4d4d4] hover:border-[#4f4f4f] hover:text-white",
  );

/** Menu panel after the Create panel: #151515, p6, r16; rows 34px, p6x10, r10, 16/22 400. */
export const menuPanel = "rounded-2xl bg-[#151515] p-1.5 text-[#fdfdfd] shadow-2xl";
export const menuRow =
  "flex h-[34px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-base leading-[22px] font-normal text-[#fdfdfd] transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-white/[.06] focus-visible:bg-white/[.06] outline-none disabled:opacity-40";

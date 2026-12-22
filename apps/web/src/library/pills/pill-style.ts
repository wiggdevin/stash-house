import { cn } from "@/lib/cn";

export const pillClass = (selected: boolean) => cn(
  "inline-flex h-[39px] max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 items-center gap-2 rounded-full px-5 text-[15px] font-medium whitespace-nowrap transition-colors duration-150 ease-[cubic-bezier(.4,0,.2,1)] outline-none focus-visible:ring-2 focus-visible:ring-gray-400",
  selected ? "bg-white text-black" : "border border-gray-800 text-gray-300 hover:border-gray-600 hover:text-white",
);
export const menuRow = "flex h-[34px] max-sm:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-base leading-[22px] font-normal text-white transition-colors duration-100 ease-[cubic-bezier(.4,0,.2,1)] hover:bg-white/[.06] focus-visible:bg-white/[.06] outline-none disabled:opacity-40";

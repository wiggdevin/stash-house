import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["sm2", "4xl2", "10xl", "11xl"],
      radius: ["control", "row", "card", "panel", "media", "grid"],
      spacing: ["nav", "page", "rail", "control-sm", "control", "control-lg", "row", "panel", "block", "stack", "float"],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

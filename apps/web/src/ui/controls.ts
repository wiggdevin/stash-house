import { cn } from "@/lib/cn";

export const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white";
export type ControlSize = "sm" | "md" | "lg";
const sizes = {
  sm: "ui-sm px-3 text-xs",
  md: "ui-md px-4 text-sm",
  lg: "ui-lg px-5 text-base",
};
const variants = {
  primary: "bg-white text-black actionable:hover:bg-gray-200",
  secondary: "bg-gray-800 text-white actionable:hover:bg-gray-700",
  quiet: "text-gray-300 actionable:hover:bg-gray-800 actionable:hover:text-white",
  danger: "ui-danger",
};
export type ButtonVariant = keyof typeof variants;

export function control(variant: ButtonVariant, size: ControlSize, iconOnly = false) {
  return cn("ui-control font-medium disabled:cursor-not-allowed", focusRing, sizes[size],
    variants[variant], iconOnly && "ui-icon p-0", iconOnly && size === "sm" && "size-8 max-sm:size-11 pointer-coarse:size-11",
    "max-sm:min-h-11 pointer-coarse:min-h-11",
    variant === "quiet"
      ? "disabled:opacity-40 aria-disabled:opacity-40"
      : "disabled:bg-raised disabled:text-muted-foreground disabled:inner-rim aria-disabled:bg-raised aria-disabled:text-muted-foreground aria-disabled:inner-rim");
}

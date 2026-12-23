import { cn } from "@/lib/cn";

/** A shadow, not an outline: browsers round outline widths to whole pixels before the canvas zoom scales them. */
export const SelectionRing = ({ width, radius, className }: { width: number; radius?: number; className?: string }) => (
  <div data-selection-ring aria-hidden className={cn("pointer-events-none absolute inset-0 text-brand", className)} style={{ boxShadow: `0 0 0 ${width}px currentColor`, borderRadius: radius }} />
);

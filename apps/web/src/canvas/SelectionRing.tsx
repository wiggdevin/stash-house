import type { CSSProperties } from "react";
import { cn } from "@/lib/cn";

/** A shadow, not an outline: browsers round outline widths to whole pixels before the canvas zoom scales them. */
export const SelectionRing = ({ width, className, style }: { width: number; className?: string; style?: CSSProperties }) => (
  <div data-selection-ring aria-hidden className={cn("pointer-events-none absolute inset-0 text-brand", className)} style={{ ...style, boxShadow: `0 0 0 ${width}px currentColor` }} />
);

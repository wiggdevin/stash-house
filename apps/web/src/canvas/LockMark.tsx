"use client";
import { Lock } from "lucide-react";
/**
 * The lock mark on a locked card or frame (N2a): the inspector's lock icon in a small pill at the top-right corner, a
 * constant size on screen. It shows while the node is selected or hovered (the node's `group/lock`).
 */
export function LockMark({ testId, zoom, shown }: { testId: string; zoom: number; shown: boolean }) {
  return (
    <span
      data-testid={testId}
      aria-hidden
      className={
        "pointer-events-none absolute top-1 right-1 z-10 grid size-6 place-items-center rounded-full bg-black/70 text-foreground transition-opacity duration-100 " +
        (shown ? "opacity-100" : "opacity-0 group-hover/lock:opacity-100")
      }
      style={{ transform: `scale(${1 / zoom})`, transformOrigin: "top right" }}
    >
      <Lock className="size-3.5" />
    </span>
  );
}

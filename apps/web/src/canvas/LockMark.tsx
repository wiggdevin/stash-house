"use client";
import { Lock } from "lucide-react";

export const LockMark = ({ testId, zoom, shown }: { testId: string; zoom: number; shown: boolean }) => (
  <span data-testid={testId} aria-hidden style={{ transform: `scale(${1 / zoom})`, transformOrigin: "top right" }}
    className={`pointer-events-none absolute top-1 right-1 z-10 grid size-6 place-items-center inner-rim rounded-control bg-surface text-foreground transition-opacity duration-100 ${shown ? "opacity-100" : "opacity-0 group-hover/lock:opacity-100"}`}>
    <Lock className="size-3.5" />
  </span>
);

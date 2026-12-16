"use client";
/**
 * S6, the working capsule (owner: Agent-B; dock.md §3, §12 items 5, 9, 11). Two lines: the last tool line (11px,
 * muted) over the verb, the step count in mono, then Open and Stop side by side (the body is the Open button; Stop is
 * never nested in it). On done: the mark draws a check, the capsule hugs "N placed · View" for 6s (paused while hovered
 * or focused; the timer lives in the shell), then S0. Open and View carry `data-pill-ring`: the focus ring draws on the
 * pill itself (DockShell), not on the button. On the canvas, View with placed nodes focuses and highlights them. `role=status` announces "Agent working: <verb>".
 */
import { Square } from "lucide-react";
import { cn } from "@/lib/cn";
import type { Activity } from "../ChatPanel";
import { Verb } from "../ChatPanel";

export function WorkingPill({ stopping, activity, reduced, onOpen, onStop, narrow }: { stopping?: boolean; activity: Activity; reduced: boolean; onOpen: () => void; onStop?: () => void; narrow: boolean }) {
  return (
    <div role="status" aria-label={`Agent working: ${activity.verb}`} data-testid="agent-working" className="flex min-w-0 flex-1 items-center gap-1 pr-2">
      <button
        type="button"
        data-testid="agent-open"
        aria-label={`Open the thread (${activity.verb})`}
        title="Open the thread"
        onClick={onOpen}
        data-pill-ring
        className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-full pr-1 text-left outline-none", narrow ? "min-h-11" : "min-h-10")}
      >
        <span className="flex min-w-0 flex-1 flex-col justify-center">
          {activity.toolLine ? <span className="max-w-full truncate text-[11px] leading-4 text-gray-400">{activity.toolLine}</span> : null}
          <span className="flex max-w-full items-center text-sm leading-5">
            <Verb text={activity.verb} reduced={reduced} />
          </span>
        </span>
        {activity.steps ? (
          <span className="shrink-0 font-mono text-xs tabular-nums text-gray-400" data-testid="agent-steps">
            {activity.steps.done}/{activity.steps.total}
          </span>
        ) : null}
        <span className="shrink-0 px-1 text-xs text-gray-300">Open</span>
      </button>
      {onStop && <button
        type="button"
        data-testid="agent-stop"
        aria-label="Stop"
        title="Stop (⌘.)"
        disabled={stopping}
        onClick={onStop}
        className={cn(
          "grid shrink-0 place-items-center rounded-full bg-white text-black hover:bg-gray-200 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(255_255_255/.32)]",
          narrow ? "size-11" : "size-8",
        )}
      >
        <Square className="size-3 fill-current" aria-hidden />
      </button>}
    </div>
  );
}

export function DonePill({ caption, outcome = "done", placed, onView, narrow, showsPlaced = false }: { caption?: string; outcome?: "done" | "stopped" | "error"; placed: number; onView: () => void; narrow: boolean; showsPlaced?: boolean }) {
  const label = caption ?? (outcome === "stopped" ? "Stopped" : outcome === "error" ? "Reply failed" : placed ? `${placed} placed` : "Answer ready");
  return (
    <div role="status" data-testid="agent-done" className="flex min-w-0 items-center pr-1.5">
      <button
        type="button"
        data-testid="agent-view"
        aria-label={`${label}. ${showsPlaced ? "Show them on the canvas" : "View the thread"}`}
        onClick={onView}
        data-pill-ring
        className={cn("rounded-full px-2 text-sm whitespace-nowrap text-gray-200 outline-none", narrow ? "min-h-11" : "min-h-9")}
      >
        {label} <span className="text-gray-400">·</span> View
      </button>
    </div>
  );
}

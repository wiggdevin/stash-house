"use client";
import { Button, IconButton } from "@/ui";
import { Square } from "lucide-react";
import { cn } from "@/lib/cn";
import { Verb, type Activity } from "../ChatPanel";

export function WorkingPill({ stopping, activity, reduced, onOpen, onStop, narrow }: { stopping?: boolean; activity: Activity; reduced: boolean; onOpen: () => void; onStop?: () => void; narrow: boolean }) {
  return (
    <div role="status" aria-label={`Agent working: ${activity.verb}`} data-testid="agent-working" className="flex min-w-0 flex-1 items-center gap-1 pr-2">
      <Button size="sm" variant="quiet" type="button" data-testid="agent-open" aria-label={`Open the thread (${activity.verb})`} onClick={onOpen} data-pill-ring className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-control px-1 text-left outline-none", narrow ? "min-h-11" : "min-h-10")}>
        <span className="flex min-w-0 flex-1 flex-col justify-center">
          {activity.toolLine && <span className="max-w-full truncate text-xs leading-4 text-gray-400">{activity.toolLine}</span>}
          <span className="flex max-w-full items-center text-sm leading-5"><Verb text={activity.verb} reduced={reduced} /></span>
        </span>
        {activity.steps && <span className="shrink-0 font-mono text-xs tabular-nums text-gray-400" data-testid="agent-steps">{activity.steps.done}/{activity.steps.total}</span>}
        <span className="shrink-0 px-1 text-xs text-gray-300">Open</span>
      </Button>
      {onStop && <IconButton icon={Square} type="button" data-testid="agent-stop" label="Stop" disabled={stopping} onClick={onStop} variant="primary" shortcut="Meta+." />}
    </div>
  );
}

export function DonePill({ caption, outcome = "done", placed, onView, narrow, showsPlaced = false }: { caption?: string; outcome?: "done" | "stopped" | "error"; placed: number; onView: () => void; narrow: boolean; showsPlaced?: boolean }) {
  const label = caption ?? (outcome === "stopped" ? "Stopped" : outcome === "error" ? "Reply failed" : placed ? `${placed} placed` : "Answer ready");
  return (
    <div role="status" data-testid="agent-done" className="flex min-w-0 items-center pr-1.5">
      <Button size="sm" variant="quiet" type="button" data-testid="agent-view" aria-label={`${label}. ${showsPlaced ? "Show them on the canvas" : "View the thread"}`} onClick={onView} data-pill-ring className={cn("rounded-control px-2 text-sm whitespace-nowrap text-gray-200 outline-none", narrow ? "min-h-11" : "min-h-9")}>{label} <span className="text-gray-400">·</span> View</Button>
    </div>
  );
}

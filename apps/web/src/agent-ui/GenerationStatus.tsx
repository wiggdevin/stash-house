"use client";
/**
 * Small status pill for a user-started generation (owner: Agent-B): running, ready (with a link), or the error in words.
 * Sol review: a charge above the quote shows here too (BLOCK 1); while the start is pending there is no Dismiss, and an
 * unclear start is held with its own Clear action (BLOCK 2).
 */
import Link from "@/lib/auth/scoped-link";
import { Loader2, X } from "lucide-react";
import { ChargeNotice } from "./ChargeNotice";
import { GEN_ERROR_WORDS, isMockJob } from "./thread";
import type { GenFlow } from "./useGeneration";
import { cn } from "@/lib/cn";

/** True when the pill has something to show (a start, a run, an outcome or a hold). */
export const showsStatus = (flow: { phase: string }) => ["running", "done", "error", "starting", "held"].includes(flow.phase);

export function GenerationStatus({
  flow,
  onDismiss,
  onClearHeld,
  where,
  className,
}: {
  flow: GenFlow;
  onDismiss: () => void;
  onClearHeld: () => void;
  where: "canvas" | "library";
  className?: string;
}) {
  if (!showsStatus(flow)) return null;
  const job = flow.phase === "running" || flow.phase === "done" ? flow.job : null;
  const held = flow.phase === "held";
  const failed = flow.phase === "error" || held || job?.status === "failure";
  const ok = job?.status === "success";
  const text =
    flow.phase === "error" || flow.phase === "held"
      ? flow.message
      : flow.phase === "starting"
        ? "Starting…"
        : job?.status === "failure"
          ? job.errorCode
            ? GEN_ERROR_WORDS[job.errorCode]
            : "The generation failed"
          : ok
            ? job && isMockJob(job)
              ? "Placeholder only: the mock provider made no real image"
              : where === "canvas"
              ? "Ready on the canvas"
              : "Ready: saved as a new item"
            : where === "canvas"
              ? "Generating: the placeholder is on the canvas"
              : "Generating…";
  return (
    <div
      data-testid="generation-status"
      data-phase={flow.phase}
      role={failed ? "alert" : "status"}
      className={cn(
        "pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-gray-900 py-1.5 pr-1.5 pl-3.5 text-xs text-white shadow-lg",
        failed && "text-destructive",
        className,
      )}
    >
      {!failed && !ok ? <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden /> : null}
      <span className={cn("min-w-0", held ? "py-0.5" : "truncate")}>{text}</span>
      {job ? <ChargeNotice job={job} className="shrink-0" /> : null}
      {ok && job ? (
        <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="generation-open" className="shrink-0 rounded-full bg-gray-800 px-3 py-1 text-white max-sm:inline-flex max-sm:min-h-11 max-sm:items-center hover:bg-gray-700">
          Open item
        </Link>
      ) : null}
      {held ? (
        <button type="button" data-testid="generation-held-clear" onClick={onClearHeld} className="shrink-0 rounded-full bg-gray-800 px-3 py-1 text-white max-sm:inline-flex max-sm:min-h-11 max-sm:items-center hover:bg-gray-700">
          I checked
        </button>
      ) : flow.phase === "starting" ? null : (
        <button type="button" data-testid="generation-dismiss" aria-label="Dismiss" onClick={onDismiss} className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:text-white max-sm:size-11">
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

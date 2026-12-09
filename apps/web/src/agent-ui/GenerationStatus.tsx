"use client";
/** Small status pill for a user-started generation (owner: Agent-B): running, ready (with a link), or the error in words. */
import Link from "@/lib/auth/scoped-link";
import { Loader2, X } from "lucide-react";
import { GEN_ERROR_WORDS, isMockJob } from "./thread";
import type { GenFlow } from "./useGeneration";
import { cn } from "@/lib/cn";

export function GenerationStatus({ flow, onDismiss, where, className }: { flow: GenFlow; onDismiss: () => void; where: "canvas" | "library"; className?: string }) {
  if (flow.phase !== "running" && flow.phase !== "done" && flow.phase !== "error" && flow.phase !== "starting") return null;
  const job = flow.phase === "running" || flow.phase === "done" ? flow.job : null;
  const failed = flow.phase === "error" || job?.status === "failure";
  const ok = job?.status === "success";
  const text =
    flow.phase === "error"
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
      <span className="min-w-0 truncate">{text}</span>
      {ok && job ? (
        <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="generation-open" className="shrink-0 rounded-full bg-gray-800 px-3 py-1 text-white max-sm:inline-flex max-sm:min-h-11 max-sm:items-center hover:bg-gray-700">
          Open item
        </Link>
      ) : null}
      <button type="button" data-testid="generation-dismiss" aria-label="Dismiss" onClick={onDismiss} className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:text-white max-sm:size-11">
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

"use client";
import { isFinalGenStatus, type GenJob } from "@stash/schema";
import { Loader2, X } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import type { KeyCard, KeyState } from "./key-state";
import { useKeyStates } from "./makeBar";
import { GEN_ERROR_WORDS, isMockJob } from "./thread";
import type { GenFlow } from "./useGeneration";

export const chargedAboveQuote = (job: GenJob): boolean => job.chargedCredits != null && job.chargedCredits > job.credits;
export function ChargeNotice({ job, testId = "generation-charged", className }: { job: GenJob; testId?: string; className?: string }) {
  return chargedAboveQuote(job) ? <span data-testid={testId} className={cn("text-amber-200", className)}>Charged {job.chargedCredits} credits (estimate {job.credits})</span> : null;
}

export const showsStatus = (flow: { phase: string }) => ["running", "done", "error", "starting", "held", "retry"].includes(flow.phase);
const PILL_BTN = "shrink-0 rounded-full bg-gray-800 px-3 py-1 text-white hover:bg-gray-700 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center";
const DISMISS_BTN = "grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:text-white max-sm:size-11";
const SHELL = "pointer-events-auto flex max-w-full items-center gap-2 rounded-full bg-gray-900 py-1.5 pr-1.5 pl-3.5 text-xs text-white shadow-lg";

export function GenerationStatus({ flow, onDismiss, onClearHeld, onRetry, where, className }: { flow: GenFlow; onDismiss: () => void; onClearHeld?: () => void; onRetry?: () => void; where: "canvas" | "library"; className?: string }) {
  if (!showsStatus(flow)) return null;
  const job = flow.phase === "running" || flow.phase === "done" ? flow.job : null;
  const held = flow.phase === "held", retry = flow.phase === "retry", unknown = flow.phase === "running" && flow.unknown;
  const failed = flow.phase === "error" || held || job?.status === "failure", ok = job?.status === "success", unplaced = ok && job.landing?.placed === false;
  const text = flow.phase === "error" || held || retry ? flow.message
    : flow.phase === "starting" ? "Starting…"
    : job?.status === "failure" ? (job.errorCode ? GEN_ERROR_WORDS[job.errorCode] : "The generation failed")
    : ok ? (unplaced ? (job.landing?.reason ?? "Saved to the library") : where === "canvas" && job.landing?.placed ? "Ready on the canvas" : "Ready: saved as a new item")
    : unknown ? "Generation status is unknown. Checking again…"
    : job?.frameId ? "Generating for the frame…" : "Generating…";

  return (
    <div data-testid="generation-status" data-phase={flow.phase} role={failed ? "alert" : "status"} className={cn(SHELL, failed && "text-destructive", className)}>
      {!failed && !ok && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />}
      <span className={cn("min-w-0", failed || retry || unknown || unplaced ? "whitespace-normal break-words py-0.5" : "truncate")}>
        {ok && isMockJob(job) ? `Placeholder only: the mock provider made no real image${unplaced ? ` · ${text}` : ""}` : text}
      </span>
      {job && <ChargeNotice job={job} className="shrink-0" />}
      {ok && job && <Link href={`/i/${encodeURIComponent(job.itemId)}`} data-testid="generation-open" className={PILL_BTN}>Open item</Link>}
      {retry && onRetry && <button type="button" data-testid="generation-retry" onClick={onRetry} className={PILL_BTN}>Retry Run</button>}
      {held && onClearHeld && <button type="button" data-testid="generation-held-clear" onClick={onClearHeld} className={PILL_BTN}>I checked</button>}
      {!held && flow.phase !== "starting" && <button type="button" data-testid="generation-dismiss" aria-label="Dismiss" onClick={onDismiss} className={DISMISS_BTN}><X className="size-3.5" aria-hidden /></button>}
    </div>
  );
}

type Word = "generating" | "ready" | "failed" | "unknown" | "starting" | "notStarted";
function wordOf(s: KeyState | undefined): Word {
  if (!s || s.state === "checking") return "unknown";
  if (s.state === "starting") return "starting";
  if (s.state === "unused" || s.state === "expired") return "notStarted";
  if (!s.job) return "unknown";
  if (s.job.status === "success") return "ready";
  return s.job.status === "failure" || isFinalGenStatus(s.job.status) ? "failed" : s.state === "job" ? "generating" : "unknown";
}

export function MakeBatchStatus({ sent, held, heldText, onClearHeld, onDismiss }: { sent: readonly KeyCard[]; held: boolean; heldText: string | null; onClearHeld: () => void; onDismiss: () => void }) {
  const states = useKeyStates(sent.map((c) => c.key));
  if (!sent.length && !held) return null;
  const words = states.map(wordOf), n = (w: Word) => words.filter((x) => x === w).length;
  const jobs: GenJob[] = states.flatMap((s) => (s && (s.state === "job" || s.state === "unconfirmed") && s.job ? [s.job] : []));
  const failed = states.flatMap((s, i) => (words[i] === "failed" && s && "job" in s && s.job ? [s.job] : []));
  const saved = jobs.filter((j) => j.status === "success" && j.landing?.placed !== true);
  const placed = n("ready") - saved.length, reasons = [...new Set(saved.flatMap((j) => j.landing?.reason ?? []))];
  const live = [
    n("starting") && `${n("starting")} starting`,
    n("generating") && `${n("generating")} generating`,
    placed && `${placed} ready on the canvas`,
    saved.length && `${saved.length} saved to the library${reasons.length ? ` (${reasons.join(" · ")})` : ""}`,
    failed.length && `${failed.length} failed: ${[...new Set(failed.map((j) => (j.errorCode ? GEN_ERROR_WORDS[j.errorCode] : "The generation failed")))].join("; ")}`,
    n("notStarted") && `${n("notStarted")} did not start`,
    n("unknown") && `${n("unknown")} unknown`,
  ].filter(Boolean).join(" · ");
  const bad = held || failed.length > 0;
  return (
    <div data-testid="make-batch-status" data-held={held || undefined} role={bad ? "alert" : "status"} className={cn(SHELL, "flex-wrap", bad && "text-destructive")}>
      {n("generating") + n("starting") > 0 && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden />}
      {held && heldText && <span data-testid="make-batch-held-text" className="min-w-0">{heldText}</span>}
      {live && <span data-testid="make-batch-live" className={cn("min-w-0", held && "text-white")}>{held ? `Now: ${live}` : live}</span>}
      {saved.map((j) => <Link key={j.id} href={`/i/${encodeURIComponent(j.itemId)}`} className={cn(PILL_BTN, "inline-flex min-h-7 items-center py-0")}>Open item</Link>)}
      {jobs.map((j) => <ChargeNotice key={j.id} job={j} className="shrink-0" />)}
      {held ? <button type="button" data-testid="make-batch-held-clear" onClick={onClearHeld} className={PILL_BTN}>I checked</button>
        : <button type="button" data-testid="make-batch-dismiss" aria-label="Dismiss" onClick={onDismiss} className={DISMISS_BTN}><X className="size-3.5" aria-hidden /></button>}
    </div>
  );
}

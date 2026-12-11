"use client";
/**
 * The status pill for the make bar's count > 1 jobs (W2-1b fix batch 1, B1 and B2; owner: Agent-B). It lives in the
 * dock's status slot, so it stays when the make bar closes. It watches every key the batch sent (key-state.ts): how many
 * run, are ready, failed or are unknown, each failure in words, and each charge above the quote (ChargeNotice, the same
 * words as the count-1 pill). After an unknown outcome it holds with "I checked", like GenerationStatus; otherwise
 * Dismiss forgets the keys. Fix batch 2 (NW3): each key in its own words, from its live state: a key read back as unused
 * or expired "did not start", a job whose polls keep failing is unknown (not generating), and while held the live line
 * stays beside the hold text, so a key that answers shows at once (the hold itself waits for "I checked").
 */
import { isFinalGenStatus, type GenJob } from "@stash/schema";
import Link from "@/lib/auth/scoped-link";
import { Loader2, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { ChargeNotice } from "./ChargeNotice";
import type { KeyCard, KeyState } from "./key-state";
import { useKeyStates } from "./makeBar";
import { GEN_ERROR_WORDS } from "./thread";

type Word = "generating" | "ready" | "failed" | "unknown" | "starting" | "notStarted";

/** One key's state in the pill's words. A job read with failing polls (`unconfirmed` with an open job) is unknown. */
export function wordOf(s: KeyState | undefined): Word {
  if (!s || s.state === "checking") return "unknown";
  if (s.state === "starting") return "starting";
  if (s.state === "unused" || s.state === "expired") return "notStarted";
  if (!s.job) return "unknown";
  if (s.job.status === "success") return "ready";
  if (s.job.status === "failure") return "failed";
  if (isFinalGenStatus(s.job.status)) return "failed";
  return s.state === "job" ? "generating" : "unknown";
}

export function MakeBatchStatus({ sent, held, heldText, onClearHeld, onDismiss }: { sent: readonly KeyCard[]; held: boolean; heldText: string | null; onClearHeld: () => void; onDismiss: () => void }) {
  const states = useKeyStates(sent.map((c) => c.key));
  if (!sent.length && !held) return null;
  const words = states.map(wordOf);
  const n = (w: Word) => words.filter((x) => x === w).length;
  const jobs: GenJob[] = states.flatMap((s) => (s && (s.state === "job" || s.state === "unconfirmed") && s.job ? [s.job] : []));
  const failed = states.flatMap((s, i) => (words[i] === "failed" && s && "job" in s && s.job ? [s.job] : []));
  const saved = jobs.filter((job) => job.status === "success" && job.landing?.placed !== true);
  const placed = n("ready") - saved.length;
  const reasons = [...new Set(saved.flatMap((job) => job.landing?.reason ?? []))];
  const parts = [
    n("starting") ? `${n("starting")} starting` : null,
    n("generating") ? `${n("generating")} generating` : null,
    placed ? `${placed} ready on the canvas` : null,
    saved.length ? `${saved.length} saved to the library${reasons.length ? ` (${reasons.join(" · ")})` : ""}` : null,
    failed.length ? `${failed.length} failed: ${[...new Set(failed.map((j) => (j.errorCode ? GEN_ERROR_WORDS[j.errorCode] : "The generation failed")))].join("; ")}` : null,
    n("notStarted") ? `${n("notStarted")} did not start` : null,
    n("unknown") ? `${n("unknown")} unknown` : null,
  ].filter(Boolean);
  const live = parts.join(" · ");
  const bad = held || failed.length > 0;
  const busy = n("generating") + n("starting") > 0;
  return (
    <div
      data-testid="make-batch-status"
      data-held={held || undefined}
      role={bad ? "alert" : "status"}
      className={cn("pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-full bg-gray-900 py-1.5 pr-1.5 pl-3.5 text-xs text-white shadow-lg", bad && "text-destructive")}
    >
      {busy ? <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden /> : null}
      {held && heldText ? <span data-testid="make-batch-held-text" className="min-w-0">{heldText}</span> : null}
      {live ? <span data-testid="make-batch-live" className={cn("min-w-0", held && "text-white")}>{held ? `Now: ${live}` : live}</span> : null}
      {saved.map((job) => (
        <Link key={job.id} href={`/i/${encodeURIComponent(job.itemId)}`} className="inline-flex min-h-7 shrink-0 items-center rounded-full bg-gray-800 px-3 text-white hover:bg-gray-700 max-sm:min-h-11">
          Open item
        </Link>
      ))}
      {jobs.map((j) => (
        <ChargeNotice key={j.id} job={j} className="shrink-0" />
      ))}
      {held ? (
        <button type="button" data-testid="make-batch-held-clear" onClick={onClearHeld} className="shrink-0 rounded-full bg-gray-800 px-3 py-1 text-white max-sm:inline-flex max-sm:min-h-11 max-sm:items-center hover:bg-gray-700">
          I checked
        </button>
      ) : (
        <button type="button" data-testid="make-batch-dismiss" aria-label="Dismiss" onClick={onDismiss} className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:text-white max-sm:size-11">
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

"use client";
import { GEN_PROMPT_MAX, type GenSource } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Shuffle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { promptLimitText } from "./dock/Composer";
import { EstimateConfirm } from "./EstimateConfirm";
import { GenerationStatus } from "./GenerationStatus";
import { choiceOf, findModel, resolveChoice, storeChoice, storedChoice, useGenOptions } from "./genOptions";
import { remixRequest } from "./recipe";
import { useGeneration } from "./useGeneration";

export const actionBtn = "inline-flex h-9 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-medium text-white transition-colors duration-over hover:bg-gray-800 disabled:opacity-60";

export function RemixPopover({ sources, placement, className }: { sources: GenSource[]; placement: "up" | "down"; className?: string }) {
  const [open, setOpen] = useState(false), [prompt, setPrompt] = useState("");
  const qc = useQueryClient();
  const gen = useGeneration({ scope: "library", onDroppedJob: (job) => void (job.status === "success" && qc.invalidateQueries({ queryKey: ["items"] })) });
  const genOptions = useGenOptions(open || gen.flow.phase !== "idle");
  const asked = useRef<string | null>(null), wrap = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null), ids = useId(), n = sources.length;

  const doneJob = gen.flow.phase === "done" && gen.flow.job.status === "success" ? gen.flow.job.id : null;
  useEffect(() => {
    if (!doneJob) return;
    setPrompt((p) => (p === asked.current ? "" : p));
    void qc.invalidateQueries({ queryKey: ["items"] });
  }, [doneJob, qc]);

  const f = gen.flow;
  const confirming = f.phase === "confirm" || f.phase === "starting" || f.phase === "stale";
  const estimating = f.phase === "estimating", recovering = f.phase === "held" || f.phase === "retry", shown = open || confirming;
  const closeAll = (focusBtn: boolean) => { setOpen(false); gen.cancelPending(); if (focusBtn) btn.current?.focus({ preventScroll: true }); };
  const closeRef = useRef(closeAll);
  closeRef.current = closeAll;

  useEffect(() => {
    if (!shown) return;
    const onDown = (e: PointerEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) closeRef.current(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && wrap.current?.contains(document.activeElement)) { e.stopPropagation(); e.preventDefault(); closeRef.current(true); } };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey, true); };
  }, [shown]);

  const promptMax = (genOptions ? findModel(genOptions, resolveChoice(genOptions, "remix", storedChoice()).model)?.limits?.promptMax : undefined) ?? GEN_PROMPT_MAX;
  const limit = promptLimitText(prompt, promptMax);
  const pos = placement === "up" ? "bottom-full mb-2" : "top-full mt-2";

  return (
    <div ref={wrap} className={cn("relative", className)} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <button ref={btn} type="button" data-testid="remix-button" aria-label={`Remix ${n === 1 ? "this image" : `${n} images`}`} title="Remix with a prompt" aria-expanded={shown} aria-haspopup="dialog" disabled={recovering}
        onClick={() => { setOpen((o) => !o); if (f.phase === "error" || f.phase === "done") gen.reset(); }} className={actionBtn}>
        <Shuffle className="size-4" aria-hidden /><span className="hidden sm:inline">Remix</span>
      </button>

      {open && !confirming && (
        <form role="dialog" aria-label="Remix prompt" data-testid="remix-prompt" data-hotkey-boundary=""
          onSubmit={(e) => { e.preventDefault(); const t = prompt.trim(); if (t && !limit.over) { asked.current = prompt; void gen.ask(remixRequest(t, sources, genOptions, storedChoice())); } }}
          className={cn("absolute right-0 z-50 w-[min(360px,calc(100vw-1rem))] rounded-2xl border-[1.5px] border-white/10 bg-gray-950/90 p-3 text-sm text-white shadow-2xl backdrop-blur-[50px]", pos)}>
          <label htmlFor={`${ids}-p`} className="mb-2 block text-xs text-muted-foreground">Remix {n === 1 ? "this image" : `${n} images`} into a new item</label>
          <textarea id={`${ids}-p`} data-testid="remix-prompt-input" aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${ids}-limit` : undefined}
            autoFocus rows={3} value={prompt} placeholder="Describe the remix…" readOnly={estimating}
            onChange={(e) => { if (!estimating) setPrompt(e.target.value); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
            className="w-full resize-none rounded-xl border-[1.5px] border-white/10 bg-gray-900 px-3 py-2 text-sm text-white outline-none placeholder:text-muted-foreground focus:border-white/25" />
          {limit.text && <p id={`${ids}-limit`} data-testid="remix-prompt-limit" role={limit.over ? "alert" : "status"} className={cn("mt-1.5 text-xs tabular-nums", limit.over ? "text-amber-200" : "text-muted-foreground")}>{limit.text}</p>}
          {f.phase === "error" && <p role="alert" data-testid="remix-error" className="mt-2 text-xs text-destructive">{f.message}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" data-testid="remix-cancel" onClick={() => closeAll(true)} className="h-9 rounded-full px-4 text-muted-foreground hover:text-white">Cancel</button>
            <button type="submit" data-testid="remix-continue" disabled={!prompt.trim() || limit.over || estimating || recovering}
              className="inline-flex h-9 items-center gap-2 rounded-full bg-white px-4 font-medium text-black hover:bg-gray-200 disabled:bg-gray-800 disabled:text-muted-foreground">
              {estimating && <Loader2 className="size-4 animate-spin" aria-hidden />}Estimate
            </button>
          </div>
        </form>
      )}

      {confirming && f.estimate && (
        <EstimateConfirm estimate={f.estimate} title={`Remix ${n === 1 ? "1 image" : `${n} images`}`} note={f.phase === "confirm" ? f.note : null}
          busy={f.phase === "starting"} stale={f.phase === "stale"} error={f.phase === "stale" ? f.error : null} options={genOptions} mode="remix"
          choice={choiceOf(f.req, f.phase === "stale" ? null : f.estimate)}
          onChoice={(c) => { if ((f.phase === "confirm" || f.phase === "stale") && f.estimate) { storeChoice(c); gen.change({ ...f.req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined }, f.estimate); } }}
          onRun={() => { setOpen(false); btn.current?.focus({ preventScroll: true }); void gen.run(); }}
          onCancel={() => closeAll(true)} className={cn("absolute right-0", pos)} />
      )}

      {(!open || recovering) && !confirming && (
        <GenerationStatus flow={f} where="library" onDismiss={gen.reset} onClearHeld={gen.clearHeld} onRetry={gen.retry} className={cn("absolute right-0 z-50 w-max max-w-[min(360px,calc(100vw-1rem))]", pos)} />
      )}
    </div>
  );
}

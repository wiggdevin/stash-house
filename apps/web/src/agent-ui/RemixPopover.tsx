"use client";
import { GEN_PROMPT_MAX, type GenSource } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { Shuffle } from "lucide-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useFocusTrap } from "@/library/focus-trap";
import { Button, Field, Row } from "@/ui";
import { cn } from "@/lib/cn";
import { promptLimitText } from "./dock/Composer";
import { EstimateConfirm } from "./EstimateConfirm";
import { GenerationStatus } from "./GenerationStatus";
import { choiceOf, findModel, resolveChoice, storeChoice, storedChoice, useGenOptions } from "./genOptions";
import { remixRequest } from "./recipe";
import { onEnterSubmit, patchChoice, plural, PromptLimit, useDismiss } from "./shared";
import { useGeneration } from "./useGeneration";

export function RemixPopover({ sources, placement, className, menuTrigger }: { menuTrigger?: RefObject<HTMLButtonElement | null>; sources: GenSource[]; placement: "up" | "down" | "header"; className?: string }) {
  const [open, setOpen] = useState(false), [prompt, setPrompt] = useState(""), qc = useQueryClient();
  // The server has no body to portal into, so the first client render must leave the panels out too.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const gen = useGeneration({ scope: "library", onDroppedJob: (job) => void (job.status === "success" && qc.invalidateQueries({ queryKey: ["items"] })) });
  const genOptions = useGenOptions(open || gen.flow.phase !== "idle");
  const asked = useRef<string | null>(null), wrap = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null), ids = useId(), n = sources.length;
  const doneJob = gen.flow.phase === "done" && gen.flow.job.status === "success" ? gen.flow.job.id : null;
  useEffect(() => { if (!doneJob) return; setPrompt((p) => (p === asked.current ? "" : p)); void qc.invalidateQueries({ queryKey: ["items"] }); }, [doneJob, qc]);

  const f = gen.flow, confirming = f.phase === "confirm" || f.phase === "starting" || f.phase === "stale";
  const estimating = f.phase === "estimating", recovering = f.phase === "held" || f.phase === "retry", shown = open || confirming;
  const opener = menuTrigger ?? btn;
  const form = useRef<HTMLFormElement>(null);
  useFocusTrap(form, placement === "header" && open && !confirming, menuTrigger);
  const closeAll = (focusBtn: boolean) => { setOpen(false); gen.cancelPending(); if (focusBtn || menuTrigger) opener.current?.focus({ preventScroll: true }); };
  useDismiss(shown, closeAll, (node) => !!wrap.current?.contains(node));

  const limit = promptLimitText(prompt, (genOptions ? findModel(genOptions, resolveChoice(genOptions, "remix", storedChoice()).model)?.limits?.promptMax : undefined) ?? GEN_PROMPT_MAX);
  // On phones the item page keeps its picture in view: the panels sit in a sheet of at most half the screen.
  const sheet = "max-sm:static max-sm:mt-0 max-sm:w-full max-sm:max-w-none max-sm:max-h-[50dvh] max-sm:overscroll-contain max-sm:rounded-t-panel max-sm:rounded-b-[0] max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]";
  const pos = placement === "up" ? "bottom-full mb-2" : cn("top-full mt-2", placement === "header" && sheet);

  const label = `Remix ${n === 1 ? "this image" : `${n} images`}`;
  const toggle = () => {
    setOpen(value => !value);
    if (f.phase === "error" || f.phase === "done") gen.reset();
  };
  const panels = (
    <>
      {open && !confirming && (
        <form ref={form} role="dialog" aria-label="Remix prompt" data-testid="remix-prompt" data-hotkey-boundary=""
          onSubmit={(e) => { e.preventDefault(); const t = prompt.trim(); if (t && !limit.over) { asked.current = prompt; void gen.ask(remixRequest(t, sources, genOptions, storedChoice())); } }}
          className={cn("absolute right-0 z-50 w-[min(360px,calc(100vw-1rem))] inner-rim rounded-card bg-raised p-4 text-sm text-foreground", pos)}>
          <Field as="textarea" label={`${label} into a new picture`} data-testid="remix-prompt-input" aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `${ids}-limit` : undefined}
            autoFocus rows={3} value={prompt} placeholder="Describe the remix…" readOnly={estimating} onChange={(e) => { if (!estimating) setPrompt(e.target.value); }}
            onKeyDown={onEnterSubmit(() => wrap.current?.querySelector("form")?.requestSubmit())} className="w-full resize-none" />
          <PromptLimit limit={limit} id={`${ids}-limit`} testId="remix-prompt-limit" className="mt-1.5" />
          {f.phase === "error" && <p role="alert" data-testid="remix-error" className="mt-2 text-xs text-destructive">{f.message}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="quiet" data-testid="remix-cancel" onClick={() => closeAll(true)}>Cancel</Button>
            <Button type="submit" data-testid="remix-continue" busy={estimating} disabled={!prompt.trim() || limit.over || estimating || recovering}>Estimate</Button>
          </div>
        </form>
      )}
      {confirming && f.estimate && (
        <EstimateConfirm estimate={f.estimate} title={`Remix ${plural(n, "image")}`} note={f.phase === "confirm" ? f.note : null}
          busy={f.phase === "starting"} stale={f.phase === "stale"} error={f.phase === "stale" ? f.error : null} options={genOptions} mode="remix"
          choice={choiceOf(f.req, f.phase === "stale" ? null : f.estimate)}
          onChoice={(c) => { if ((f.phase === "confirm" || f.phase === "stale") && f.estimate) { storeChoice(c); gen.change(patchChoice(f.req, c), f.estimate); } }}
          onRun={() => { setOpen(false); opener.current?.focus({ preventScroll: true }); void gen.run(); }} onCancel={() => closeAll(true)} returnRef={menuTrigger} className={cn("absolute right-0", pos)} />
      )}
      {(!open || recovering) && !confirming && <GenerationStatus flow={f} where="library" onDismiss={gen.reset} onClearHeld={gen.clearHeld} onRetry={gen.retry} className={cn("absolute right-0 z-50 w-max max-w-[min(360px,calc(100vw-1rem))]", pos, placement === "header" && "max-sm:[&>:last-child]:ml-auto")} />}
    </>
  );

  if (menuTrigger) return <>
    <Row data-testid="remix-button" aria-label={label} aria-haspopup="dialog" disabled={recovering}
      onClick={toggle}>
      <Shuffle className="size-4" aria-hidden />Remix
    </Row>
    {/* The menu is hidden while remixing. Keep the prompt, confirmation and job status
        outside the menu’s scroll container. */}
    {mounted && createPortal(
      <div ref={wrap} className={cn(
        "pointer-events-none fixed [&>*]:pointer-events-auto [&>*]:overflow-y-auto [&_button]:min-h-11",
        placement === "header"
          ? "inset-x-0 bottom-0 z-[60] sm:top-16 sm:right-block sm:bottom-auto sm:left-auto sm:w-90 sm:[&>*]:max-h-[calc(100dvh-6rem)] sm:[&>*]:max-w-full"
          : "bottom-24 left-1/2 z-50 h-14 w-[min(360px,calc(100vw-1rem))] -translate-x-1/2 [&>*]:max-h-[calc(100dvh-11rem)]",
      )}>
        {panels}
      </div>, document.body)}
  </>;

  return (
    <div ref={wrap} className={cn("relative", className)} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <Button ref={btn} variant="secondary" icon={Shuffle} data-testid="remix-button" aria-label={label} aria-expanded={shown} aria-haspopup="dialog" disabled={recovering}
        onClick={toggle}>
        <span className="hidden sm:inline">Remix</span>
      </Button>
      {panels}
    </div>
  );
}

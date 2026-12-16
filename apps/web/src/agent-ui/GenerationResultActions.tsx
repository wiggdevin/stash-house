import { GEN_PROMPT_MAX, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { Check, ImageOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { api } from "@/library/api-client";
import { ChargeNotice } from "./ChargeNotice";
import { estimate } from "./client";
import { promptLimitText } from "./dock/Composer";
import { findModel, resolveChoice, useGenOptions } from "./genOptions";
import { errorWords } from "./key-state";
import { remixRequest } from "./recipe";
import { useThreadActions } from "./thread/actions";
import { coverSrc, type ResultCardItem } from "./thread/ResultCard";

const button = "inline-flex min-h-8 items-center justify-center gap-1 rounded-full px-2.5 font-medium text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:outline-white/60 disabled:opacity-50 max-sm:min-h-11 pointer-coarse:min-h-11";
const primary = cn(button, "bg-white text-black hover:bg-gray-200 hover:text-black");

function resultItem(job: GenJob): ResultCardItem {
  return { itemId: job.itemId, title: job.prompt, cover: null };
}

function Thumbnail({ itemId }: { itemId: string }) {
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    api.item(itemId, controller.signal).then(
      (item) => setSrc(coverSrc(item.cover?.media ?? (item.kind === "image" ? item.payload.media : null))),
      () => { if (!controller.signal.aborted) setSrc(null); },
    );
    return () => controller.abort();
  }, [itemId]);
  return (
    <div className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-md bg-gray-950 max-sm:size-24">
      {src ? <ScopedImg src={src} alt="Generated image" onError={() => setSrc(null)} className="size-full object-contain" /> :
        src === null ? <ImageOff className="size-4 text-gray-400" aria-label="Preview unavailable" /> : null}
    </div>
  );
}

function ResultButtons({ jobs, batch = false }: { jobs: GenJob[]; batch?: boolean }) {
  const { placeItems, pick, feedback } = useThreadActions();
  const items = jobs.map(resultItem);
  const first = items[0]!;
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {!batch && (
          <Link href={`/i/${encodeURIComponent(first.itemId)}`} scroll={false} data-testid="agent-generation-open" className={primary}>
            Open
          </Link>
        )}
        {placeItems && (
          <button type="button" className={button} onClick={() => void placeItems(items)}>
            {batch ? "Place all" : "Place on canvas"}
          </button>
        )}
        <button type="button" className={button} aria-haspopup="dialog" onClick={() => pick(items.map((item) => item.itemId), batch ? `${items.length} items` : "this image")}>
          Save to board
        </button>
      </div>
      {feedback}
    </>
  );
}

export interface GenerationResults {
  original: GenJob;
  fixes: GenJob[];
  retries: GenJob[];
}

export function GenerationSummary({ results, children }: { results: GenerationResults[]; children?: ReactNode }) {
  const jobs = results.map((result) => result.original);
  const ready = jobs.filter((job) => job.status === "success");
  const failed = jobs.length - ready.length;
  const fixes = results.flatMap((result) => result.fixes);
  const retries = results.flatMap((result) => result.retries);
  const allReady = [...ready, ...fixes, ...retries];
  return (
    <div data-testid="agent-generation-summary" className="flex flex-wrap items-center gap-1 text-xs">
      <p role="status" className="mr-auto font-medium text-gray-200">
        {[ready.length && `${ready.length} ready`, failed && `${failed} failed`, fixes.length && `${fixes.length} revised`, retries.length && `${retries.length} retried`].filter(Boolean).join(", ")}
      </p>
      {allReady.length > 0 && <ResultButtons jobs={allReady} batch />}
      {children}
    </div>
  );
}

export interface GenerationResultActionsProps {
  job: GenJob;
  request: GenEstimateRequest;
  approvalKey?: string;
  status: string;
  marked: boolean;
  onMark: () => void;
  pendingQuote: boolean;
  onEstimate: (estimate: GenEstimate & { approvalKey: string }, request: GenEstimateRequest) => void;
}

/** Only known final jobs reach this card. Fix and retry request a price, never a start. */
export function GenerationResultActions({ job, request, approvalKey, status, marked, onMark, pendingQuote, onEstimate }: GenerationResultActionsProps) {
  const ready = job.status === "success";
  const options = useGenOptions();
  const [prompt, setPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fix = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const editing = prompt !== null;
  const promptMax = (options ? findModel(options, resolveChoice(options, "remix", job).model)?.limits?.promptMax : undefined) ?? GEN_PROMPT_MAX;
  const limit = promptLimitText(prompt ?? "", promptMax);
  useEffect(() => {
    // Autofocus only reveals the textarea. Keep Estimate above the thread fade and picks bar too.
    if (editing) form.current?.scrollIntoView?.({ block: "nearest" });
  }, [editing]);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  function close() {
    pending.current?.abort();
    pending.current = null;
    setPrompt(null);
    setBusy(false);
    setError(null);
    fix.current?.focus();
  }

  async function quote() {
    if (pendingQuote || pending.current || (ready && (!prompt?.trim() || limit.over))) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    // A retry keeps the original target and the settings that actually ran, including a re-price.
    const req: GenEstimateRequest = ready
      ? remixRequest(prompt!.trim(), [{ itemId: job.itemId, part: null }], options, job)
      : { ...request, mode: job.mode, prompt: job.prompt, sources: job.sources, model: job.model,
          resolution: job.resolution ?? undefined, quality: job.quality ?? undefined };
    try {
      const next = await estimate(req, controller.signal);
      if (controller.signal.aborted) return;
      if (!next.approvalKey || next.approvalKey === approvalKey || next.approvalKey === job.approvalKey) {
        setError("Could not get a new approval. Try again.");
        return;
      }
      setPrompt(null);
      onEstimate({ ...next, approvalKey: next.approvalKey }, req);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorWords(e));
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div data-testid="agent-generation-result" data-status={job.status} className="mt-2 flex flex-1 flex-col justify-center gap-2">
      <div className="flex items-center gap-3">
        {ready && <Thumbnail itemId={job.itemId} />}
        <div className="min-w-0 flex-1">
          <p role="status" className={cn("font-medium", ready ? "text-white" : "text-destructive")}>{ready ? "Ready" : "Failed"}</p>
          {status !== "Failed" && <p data-testid="agent-estimate-status" className="break-words text-muted-foreground">{status}</p>}
          <ChargeNotice job={job} className="block" />
          {ready && (
            <div className="-ml-2.5 flex flex-wrap">
              <button type="button" className={cn(button, marked && "bg-gray-800 text-white")} aria-pressed={marked} onClick={onMark}>
                {marked && <Check aria-hidden className="size-3.5" />}Good
              </button>
              <button type="button" ref={fix} disabled={pendingQuote} className={button} aria-expanded={prompt !== null} onClick={() => prompt === null ? setPrompt("") : close()}>
                Needs a fix
              </button>
            </div>
          )}
        </div>
      </div>
      {ready ? <ResultButtons jobs={[job]} /> : (
        <button type="button" className={cn(primary, "self-start")} disabled={busy || pendingQuote} onClick={() => void quote()}>
          {busy ? "Estimating…" : "Try again"}
        </button>
      )}
      {editing && (
        <form ref={form} className="scroll-mb-4" data-hotkey-boundary="" data-testid="agent-fix-form" onSubmit={(e) => { e.preventDefault(); void quote(); }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              e.preventDefault();
              close();
            }
          }}>
          <textarea autoFocus rows={2} aria-label="What should change?" placeholder="What should change?"
            aria-invalid={limit.over || undefined}
            value={prompt} onChange={(e) => setPrompt(e.target.value)} readOnly={busy}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            className="w-full resize-none rounded-xl border-[1.5px] border-white/10 bg-gray-950 px-3 py-2 text-sm text-white placeholder:text-muted-foreground focus:outline-2 focus:outline-white/40" />
          {limit.text ? (
            <p data-testid="agent-fix-limit" role={limit.over ? "alert" : "status"} className={cn("mt-1 text-xs tabular-nums", limit.over ? "text-amber-200" : "text-muted-foreground")}>
              {limit.text}
            </p>
          ) : null}
          <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
            <span className="mr-auto text-muted-foreground">Uses this image{job.frameId || request.canvas?.frameId ? " · Saves to the library and leaves the frame unchanged" : ""}</span>
            <button type="button" className={button} onClick={close}>Cancel</button>
            <button type="submit" className={primary} disabled={!prompt.trim() || limit.over || busy || pendingQuote}>{busy ? "Estimating…" : "Estimate"}</button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}

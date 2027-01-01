import { GEN_PROMPT_MAX, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { Check, ImageOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "@/lib/auth/scoped-link";
import { PreviewImg } from "@/lib/preview-img";
import { cn } from "@/lib/cn";
import { Button, control, Field } from "@/ui";
import { api, ApiError } from "@/library/api-client";
import { estimate } from "./client";
import { DraftActions } from "./DraftActions";
import { markDrafts, useDrafts, type DraftState } from "./drafts";
import { promptLimitText } from "./dock/Composer";
import { ChargeNotice } from "./GenerationStatus";
import { findModel, resolveChoice, useGenOptions } from "./genOptions";
import { errorWords } from "./key-state";
import { remixRequest } from "./recipe";
import { onEnterSubmit, onEscape, PromptLimit } from "./shared";
import { useThreadActions } from "./thread/actions";
import { coverSrc, type ResultCardItem } from "./thread/ResultCard";

/** Reads a made picture: its cover (null when there is none to show), and whether it is in the library yet. No id reads nothing. `placed`: made for a canvas, so it is in the library even when it cannot be read just now. */
export function useMadePicture(itemId: string | null, placed: boolean) {
  const draft = useDrafts().get(itemId ?? ""), [src, setSrc] = useState<string | null>();
  useEffect(() => { if (!itemId) return; const c = new AbortController(); api.item(itemId, c.signal).then((item) => { markDrafts([itemId], item.provenance.generation?.draft ? "draft" : "kept"); setSrc(coverSrc(item.cover?.media ?? (item.kind === "image" ? item.payload.media : null))); }, (e) => { if (c.signal.aborted) return; setSrc(null); if (e instanceof ApiError && e.status === 404) markDrafts([itemId], "gone"); else if (!placed) markDrafts([itemId], "draft"); }); return () => c.abort(); }, [itemId, placed]);
  return { draft, src, setSrc };
}
/** What a card's status adds about the library: a job with a landing says it itself. */
export const libraryNote = (draft: DraftState | undefined, job: GenJob): string => draft === "draft" ? " · Not in your library yet" : draft === "kept" && !job.landing ? " · In your library" : "";
function Thumbnail({ itemId, placed }: { itemId: string; placed: boolean }) {
  const { src, setSrc } = useMadePicture(itemId, placed);
  return <div className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-media bg-raised max-sm:size-24">{src ? <PreviewImg src={src} sizes="96px" fallbackWidth={320} alt="Generated image" onFail={() => setSrc(null)} className="size-full object-contain" /> : src === null ? <ImageOff className="size-4 text-muted-foreground" aria-label="Preview unavailable" /> : null}</div>;
}
function ResultButtons({ jobs, batch = false, editing = false }: { jobs: GenJob[]; batch?: boolean; editing?: boolean }) {
  const drafts = useDrafts(), ids = jobs.map((j) => j.itemId), unsaved = ids.some((id) => drafts.get(id) === "draft") ? ids.filter((id) => (drafts.get(id) ?? "draft") === "draft") : [];
  const { placeItems, pick, feedback } = useThreadActions(true), items: ResultCardItem[] = jobs.map((j) => ({ itemId: j.itemId, title: j.prompt, cover: null }));
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {unsaved.length > 0 && <DraftActions itemIds={unsaved} />}
        {!batch && <Link href={`/i/${encodeURIComponent(items[0]!.itemId)}`} scroll={false} data-testid="agent-generation-open" className={control(editing || unsaved.length ? "secondary" : "primary", "sm")}>Open</Link>}
        {placeItems && <Button size="sm" variant="quiet" onClick={() => void placeItems(items)}>{batch ? "Place all" : "Place on canvas"}</Button>}
        <Button size="sm" variant="quiet" aria-haspopup="dialog" onClick={() => pick(items.map((i) => i.itemId), batch ? `${items.length} items` : "this image")}>Save to board</Button>
      </div>
      {feedback}
    </>
  );
}
/** `good` holds the job ids marked Good. `waiting`: a fix or second try is being made, or its state is not known yet. */
export interface GenerationResults { original: GenJob; fixes: GenJob[]; retries: GenJob[]; good?: readonly string[]; waiting?: boolean; }
export function GenerationSummary({ results, children }: { results: GenerationResults[]; children?: ReactNode }) {
  const ready = results.map((r) => r.original).filter((j) => j.status === "success"), failed = results.length - ready.length, fixes = results.flatMap((r) => r.fixes), retries = results.flatMap((r) => r.retries), allReady = [...ready, ...fixes, ...retries];
  return <div data-testid="agent-generation-summary" className="flex flex-wrap items-center gap-1 text-xs"><p role="status" className="mr-auto font-medium text-foreground">{[ready.length && `${ready.length} ready`, failed && `${failed} failed`, fixes.length && `${fixes.length} revised`, retries.length && `${retries.length} retried`].filter(Boolean).join(", ")}</p>{allReady.length > 0 && <ResultButtons jobs={allReady} batch />}{children}</div>;
}

export function GenerationResultActions({ job, request, approvalKey, status, marked, onMark, pendingQuote, onEstimate }: {
  job: GenJob; request: GenEstimateRequest; approvalKey?: string; status: string; marked: boolean; onMark: () => void; pendingQuote: boolean;
  onEstimate: (estimate: GenEstimate & { approvalKey: string }, request: GenEstimateRequest) => void;
}) {
  const ready = job.status === "success", options = useGenOptions(), [prompt, setPrompt] = useState<string | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const draft = useDrafts().get(job.itemId);
  const fix = useRef<HTMLButtonElement>(null), form = useRef<HTMLFormElement>(null), pending = useRef<AbortController | null>(null), editing = prompt !== null;
  const limit = promptLimitText(prompt ?? "", (options ? findModel(options, resolveChoice(options, "remix", job).model)?.limits?.promptMax : undefined) ?? GEN_PROMPT_MAX);
  useEffect(() => { if (editing) form.current?.scrollIntoView?.({ block: "nearest" }); }, [editing]);
  useEffect(() => () => pending.current?.abort(), []);
  const close = () => { pending.current?.abort(); pending.current = null; setPrompt(null); setBusy(false); setError(null); fix.current?.focus(); };
  async function quote() {
    if (pendingQuote || pending.current || (ready && (!prompt?.trim() || limit.over))) return;
    const c = (pending.current = new AbortController()); setBusy(true); setError(null);
    const req: GenEstimateRequest = ready ? remixRequest(prompt!.trim(), [{ itemId: job.itemId, part: null }], options, job) : { ...request, mode: job.mode, prompt: job.prompt, sources: job.sources, model: job.model, resolution: job.resolution ?? undefined, quality: job.quality ?? undefined };
    try {
      const next = await estimate(req, c.signal);
      if (c.signal.aborted) return;
      if (!next.approvalKey || next.approvalKey === approvalKey || next.approvalKey === job.approvalKey) return setError("Could not get a new approval. Try again.");
      setPrompt(null); onEstimate({ ...next, approvalKey: next.approvalKey }, req);
    } catch (e) { if (!c.signal.aborted) setError(errorWords(e)); } finally { if (!c.signal.aborted) { pending.current = null; setBusy(false); } }
  }
  return (
    <div data-testid="agent-generation-result" data-status={job.status} className="mt-2 flex flex-1 flex-col justify-center gap-2">
      <div className="flex items-center gap-3">
        {ready && <Thumbnail itemId={job.itemId} placed={!!(job.canvasId || job.frameId)} />}
        <div className="min-w-0 flex-1">
          <p role="status" className={cn("font-medium", ready ? "text-foreground" : "text-destructive")}>{ready ? "Ready" : "Failed"}</p>
          {status !== "Failed" && <p data-testid="agent-estimate-status" className="break-words text-muted-foreground">{status}{ready && libraryNote(draft, job)}</p>}
          <ChargeNotice job={job} className="block" />
          {ready && <div className={cn("flex flex-wrap gap-1", !marked && "-ml-3")}><Button size="sm" variant="quiet" icon={marked ? Check : undefined} pressed={marked} onClick={onMark}>Good</Button><Button ref={fix} size="sm" variant="quiet" disabled={pendingQuote} aria-expanded={editing} onClick={() => (editing ? close() : setPrompt(""))}>{job.provider === "codex" ? "New angle or edit" : "Needs a fix"}</Button></div>}
        </div>
      </div>
      {ready ? <ResultButtons jobs={[job]} editing={editing} /> : <Button size="sm" className="self-start" disabled={busy || pendingQuote} onClick={() => void quote()}>{busy ? "Estimating…" : "Try again"}</Button>}
      {editing && (
        <form ref={form} className="scroll-mb-4" data-hotkey-boundary="" data-testid="agent-fix-form" onSubmit={(e) => { e.preventDefault(); void quote(); }} onKeyDown={onEscape(close)}>
          <Field as="textarea" label="What should change?" placeholder={job.provider === "codex" ? "Move the camera to water level. Keep the dawn light." : undefined} autoFocus rows={2} aria-invalid={limit.over || undefined} value={prompt} onChange={(e) => setPrompt(e.target.value)} readOnly={busy} onKeyDown={onEnterSubmit(() => form.current?.requestSubmit())} className="resize-none" />
          <PromptLimit limit={limit} testId="agent-fix-limit" className="mt-1" />
          <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
            <span className="mr-auto text-muted-foreground">Uses this image{(job.frameId || request.canvas?.frameId) ? " · Frame unchanged" : ""}</span>
            <Button size="sm" variant="quiet" onClick={close}>Cancel</Button><Button type="submit" size="sm" disabled={!prompt.trim() || limit.over || busy || pendingQuote}>{job.provider === "codex" ? (busy ? "Checking…" : "Review") : (busy ? "Estimating…" : "Estimate")}</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}

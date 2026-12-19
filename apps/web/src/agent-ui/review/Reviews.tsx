"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { FrameReview, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { useHotkeyScope } from "@/library/hotkeys";
import { failure, formatTime, mcpUrl, request, useConnectPoll, useExpired } from "./connect";

export const target = "min-h-9 rounded-full px-3 text-[13px] font-medium outline-none hover:bg-white/[.06] focus-visible:ring-2 focus-visible:ring-gray-300 disabled:opacity-40 max-sm:min-h-11 pointer-coarse:min-h-11";
export const primary = cn(target, "bg-white text-black hover:bg-gray-200");
export const field = "h-9 w-full min-w-0 rounded-lg border border-border bg-gray-900 px-2 text-sm text-white outline-none focus-visible:ring-2 focus-visible:ring-gray-300 max-sm:h-11 pointer-coarse:h-11";
export const clients = { "claude-code": "Claude Code", codex: "Codex" };
export const CARD = "space-y-3 rounded-xl border border-white/[.06] bg-gray-900 p-3";

export function ReviewDialog({ title, busy, close, children, comparing }: { title: string; busy: boolean; close: () => void; children: ReactNode; comparing?: boolean }) {
  const root = useRef<HTMLDivElement>(null), heading = useId();
  useFocusTrap(root); useHotkeyScope("frame-review", { blocking: true });
  useEffect(() => { if (document.activeElement === document.body) root.current?.focus({ preventScroll: true }); });
  return createPortal(
    <div data-hotkey-boundary className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { if (!busy && e.target === e.currentTarget) close(); }}
      onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); if (!busy) close(); } }}>
      <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={heading} aria-busy={busy} className={cn("max-h-[94dvh] w-full min-w-0 animate-chip-in overflow-y-auto overscroll-contain rounded-[20px] border border-white/[.06] bg-gray-950 text-sm text-gray-300 shadow-2xl outline-none wrap-anywhere", comparing ? "max-w-5xl" : "max-w-3xl")}>
        <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-white/[.06] bg-gray-950 py-2 pr-2 pl-4"><h2 id={heading} className="text-base font-medium text-white">{title}</h2><button type="button" className={target} data-autofocus disabled={busy} onClick={close}>{comparing ? "Close" : "Cancel"}</button></header>
        <div className="space-y-4 p-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
export function FrozenImage({ preview: { image }, onLoad, onError }: { preview: ReviewPreview; onLoad?: () => void; onError?: () => void }) {
  return <img alt="Frozen frame" src={`data:${image.mimeType};base64,${image.data}`} width={image.width} height={image.height} draggable={false} onLoad={onLoad} onError={onError} className="max-h-[32dvh] w-full rounded-grid bg-page object-contain" />;
}

const waiting = (r: FrameReview) => r.recipients.some((p) => p.status === "waiting");
function useReviews(initial?: FrameReview, paused = false) {
  const [reviews, setReviews] = useState<FrameReview[]>(initial ? [initial] : []), [missing, setMissing] = useState(false);
  const [error, setError] = useState(""), [readError, setReadError] = useState(""), [busy, setBusy] = useState(false);
  const version = useRef(0), polling = !paused && !busy && !missing && (!initial || waiting(reviews[0]!));
  useLayoutEffect(() => () => { ++version.current; }, []);
  useConnectPoll(polling, async () => {
    const ticket = ++version.current;
    try {
      const res = await request({ action: "reviewList" });
      if (ticket !== version.current) return "stop";
      if (!Array.isArray(res.reviews)) throw new Error();
      const rows = initial ? res.reviews.filter((r) => r.id === initial.id) : res.reviews;
      if (initial && !rows.length) setMissing(true); else setReviews(rows);
      setReadError("");
      return rows.some(waiting) ? "poll" : initial ? "stop" : "focus";
    } catch (e) { if (ticket !== version.current) return "stop"; setReadError(failure(e)); return "poll"; }
  }, [initial]);
  async function stop(recipientId?: string) {
    if (!initial || busy) return;
    const ticket = ++version.current; setBusy(true); setError("");
    try { const { review } = await request(recipientId ? { action: "reviewRevoke", reviewId: initial.id, recipientId } : { action: "reviewEnd", reviewId: initial.id }); if (ticket === version.current) setReviews([review]); }
    catch (e) { if (ticket === version.current) setError(failure(e)); } finally { if (ticket === version.current) setBusy(false); }
  }
  return { reviews, busy, missing, error: error || readError, stop };
}

export function ReviewList() {
  const [open, setOpen] = useState<FrameReview | null>(null), { reviews, error } = useReviews(undefined, !!open);
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Frame reviews</h2>
      {error && <p role="alert" className="text-xs text-amber-200">{error}</p>}
      {reviews.length === 0 && !error && <p className="text-sm text-muted-foreground">Select a frame and choose Review in the Inspector.</p>}
      {reviews.map((r) => (
        <button type="button" key={r.id} onClick={() => setOpen(r)} aria-haspopup="dialog" className="flex w-full items-center justify-between gap-3 rounded-lg border border-border p-3 text-left text-sm hover:bg-gray-900">
          <span>{r.label}<span className="block text-xs text-muted-foreground">{r.recipients.map((p) => p.name).join(" · ")} · {waiting(r) && r.expires > Date.now() ? "Expires " + formatTime(r.expires) : "Ended"}</span></span><span>Compare</span>
        </button>
      ))}
      {open && <Comparison initial={open} close={() => setOpen(null)} />}
    </section>
  );
}

type Invitations = ReviewShareResult["invitations"];
export function Comparison({ initial, preview, invitations = [], earlier, close }: { initial: FrameReview; preview?: ReviewPreview; invitations?: Invitations; earlier?: boolean; close: (review: FrameReview) => void }) {
  const { reviews, busy, missing, error, stop } = useReviews(initial), review = reviews[0]!;
  const expired = useExpired(review.expires), active = waiting(review) && !missing && !expired, canCopy = active && invitations.length > 0;
  return (
    <ReviewDialog title="Compare reviews" comparing busy={busy} close={() => close(review)}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-medium text-white">{review.label}</h3>
          <p className="text-xs text-muted-foreground"><span title={review.revision}>Revision {review.revision.slice(0, 12)}</span> · {active ? "Expires " + formatTime(review.expires) : "Access ended"}{earlier && <strong className="ml-2 text-amber-200">Earlier version</strong>}</p>
        </div>
        {active && <button type="button" disabled={busy} className={cn(target, "shrink-0 bg-gray-800")} onClick={() => stop()}>End all reviews</button>}
      </div>
      {preview ? <FrozenImage preview={preview} /> : <p className="text-xs text-muted-foreground">The original image stays in the canvas session.</p>}
      {canCopy && (
        <div className="space-y-1 text-[13px] leading-5">
          <p>Copy each invitation before closing. Set its token privately as <code>STASH_REVIEW_TOKEN</code> in that client’s environment. Keep it out of chat, links and commands.</p>
          <code className="select-all text-xs text-white">{mcpUrl()}</code>
          <p>For Claude Code, set the HTTP Authorization header to <code>{"Bearer ${STASH_REVIEW_TOKEN}"}</code>. For Codex, set <code>bearer_token_env_var = "STASH_REVIEW_TOKEN"</code>.</p>
          <p className="text-xs text-muted-foreground">Use read_review to view the image and submit_review to reply once or decline. Only you see replies.</p>
        </div>
      )}
      {missing && <p role="status">This review is no longer available on the server.</p>}
      {error && <p role="alert" className="text-amber-200">{error}</p>}
      <Replies review={review} invitations={canCopy ? invitations : []} busy={busy} stop={stop} ended={missing ? "ended" : expired ? "expired" : null} />
    </ReviewDialog>
  );
}

function Replies({ review, invitations, busy, stop, ended }: { review: FrameReview; invitations: Invitations; busy: boolean; stop: (id: string) => void; ended: "ended" | "expired" | null }) {
  const [phone, setPhone] = useState(() => window.innerWidth < 640), [selected, setSelected] = useState(0), prefix = useId(), rows = review.recipients;
  useEffect(() => { const onResize = () => setPhone(window.innerWidth < 640); window.addEventListener("resize", onResize); return () => window.removeEventListener("resize", onResize); }, []);
  return (
    <>
      {phone && (
        <div role="tablist" aria-label="Reviewers" className="flex gap-1">
          {rows.map((r, i) => (
            <button type="button" key={r.id} role="tab" id={prefix + "tab" + i} aria-selected={selected === i} aria-controls={prefix + "panel" + i} tabIndex={selected === i ? 0 : -1}
              className={cn(target, "min-w-0 flex-1 truncate", selected === i && "bg-white text-black hover:bg-gray-200")} onClick={() => setSelected(i)}
              onKeyDown={(e) => { const idx = { ArrowRight: (i + 1) % rows.length, ArrowLeft: (i + rows.length - 1) % rows.length, Home: 0, End: rows.length - 1 }[e.key]; if (idx !== undefined) { e.preventDefault(); setSelected(idx); document.getElementById(prefix + "tab" + idx)?.focus(); } }}>{r.name}</button>
          ))}
        </div>
      )}
      <div className={cn("grid gap-3", rows.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
        {rows.map((r, i) => {
          const token = r.status === "waiting" && invitations.find((inv) => inv.recipientId === r.id)?.token, status = ended && r.status === "waiting" ? ended : r.status;
          return (
            <article key={r.id} role={phone ? "tabpanel" : undefined} hidden={phone && selected !== i} id={prefix + "panel" + i} aria-labelledby={phone ? prefix + "tab" + i : undefined} tabIndex={phone ? 0 : undefined} className={cn(CARD, "min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-gray-300")}>
              <div className="flex items-start justify-between gap-2"><div><h4 className="font-medium text-white">{r.name}</h4><p className="text-xs text-muted-foreground">{clients[r.client]} · MCP</p></div><span role="status" className="text-xs text-muted-foreground">{status[0]!.toUpperCase() + status.slice(1)}</span></div>
              {r.text && <p className="whitespace-pre-wrap" dir="auto">{r.text}</p>}
              {status === "waiting" && <div className="flex flex-wrap items-center justify-between gap-1">{token && <CopyInvitation name={r.name} token={token} disabled={busy} />}<button type="button" aria-label={"Revoke " + r.name} className={target} disabled={busy} onClick={() => stop(r.id)}>Revoke</button></div>}
            </article>
          );
        })}
      </div>
    </>
  );
}
function CopyInvitation({ name, token, disabled }: { name: string; token: string; disabled: boolean }) {
  const [message, setMessage] = useState("");
  return <div><button type="button" aria-label={"Copy invitation for " + name} disabled={disabled} className={cn(target, "border border-gray-700")} onClick={async () => { try { await navigator.clipboard.writeText(token); setMessage("Copied"); } catch { setMessage("Allow clipboard access and try again."); } }}>Copy invitation</button>{message && <p role="status" className="text-xs">{message}</p>}</div>;
}

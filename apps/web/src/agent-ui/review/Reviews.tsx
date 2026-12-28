"use client";
import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { FrameReview, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import { cn } from "@/lib/cn";
import { useFocusTrap } from "@/library/focus-trap";
import { useHotkeyScope } from "@/library/hotkeys";
import { Badge, Button, IconButton, Row, SectionHeader } from "@/ui";
import { failure, formatTime, mcpUrl, request, useConnectPoll, useExpired } from "./connect";

export const clients = { "claude-code": "Claude Code", codex: "Codex" };
export const CARD = "inner-rim space-y-3 rounded-card bg-raised p-4";

export function ReviewDialog({ title, busy, close, children, comparing }: { title: string; busy: boolean; close: () => void; children: ReactNode; comparing?: boolean }) {
  const root = useRef<HTMLDivElement>(null), heading = useId();
  useFocusTrap(root); useHotkeyScope("frame-review", { blocking: true });
  useEffect(() => { if (document.activeElement === document.body) root.current?.focus({ preventScroll: true }); });
  return createPortal(
    <div data-hotkey-boundary className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { if (!busy && e.target === e.currentTarget) close(); }}
      onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); if (!busy) close(); } }}>
      <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={heading} aria-busy={busy} className={cn("max-h-[94dvh] w-full min-w-0 animate-chip-in overflow-y-auto overscroll-contain rounded-panel border border-white/10 bg-surface text-sm text-foreground shadow-2xl outline-none wrap-anywhere", comparing ? "max-w-5xl" : "max-w-3xl")}>
        <header className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-surface py-3 pr-3 pl-panel"><h2 id={heading} className="text-base font-medium">{title}</h2>
          {comparing ? <IconButton label="Close" icon={X} data-autofocus disabled={busy} onClick={close} /> : <Button variant="quiet" size="sm" data-autofocus disabled={busy} onClick={close}>Cancel</Button>}</header>
        <div className="space-y-4 p-panel pt-1">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
export function ClientSetup({ children }: { children: ReactNode }) {
  return <details><summary className="cursor-pointer rounded-row py-3 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-gray-300">Client setup</summary><div className="space-y-2 pb-1">{children}</div></details>;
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
      <SectionHeader>Frame reviews</SectionHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {reviews.length === 0 && !error && <p className="text-sm text-muted-foreground">Select a frame, then Review in the Inspector.</p>}
      {reviews.map((r) => (
        <Row key={r.id} onClick={() => setOpen(r)} aria-haspopup="dialog" className="justify-between bg-surface py-2">
          <span className="min-w-0">{r.label}<span className="block text-xs text-muted-foreground">{r.recipients.map((p) => p.name).join(" · ")} · {waiting(r) && r.expires > Date.now() ? "Expires " + formatTime(r.expires) : "Ended"}</span></span><span className="shrink-0 text-sm">Compare</span>
        </Row>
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
          <h3 className="font-medium">{review.label}</h3>
          <p className="text-xs text-muted-foreground"><span title={review.revision}>Revision {review.revision.slice(0, 12)}</span> · {active ? "Expires " + formatTime(review.expires) : "Access ended"}{earlier && <Badge className="ml-2 inline-block">Earlier version</Badge>}</p>
        </div>
        {active && <Button variant="danger" size="sm" disabled={busy} onClick={() => stop()}>End all reviews</Button>}
      </div>
      {preview ? <FrozenImage preview={preview} /> : <p className="text-xs text-muted-foreground">The original image stays in the canvas session.</p>}
      {canCopy && (
        <div>
          <p>Copy each invitation before closing. Keep it out of chat, links and commands. Each client can reply once or decline. Only you see replies.</p>
          <ClientSetup>
            <p>Set the token privately as <code>STASH_REVIEW_TOKEN</code> in that client’s environment.</p>
            <p>HTTP MCP · <code className="select-all text-xs">{mcpUrl()}</code></p>
            <p>For Claude Code, set the HTTP Authorization header to <code>{"Bearer ${STASH_REVIEW_TOKEN}"}</code>. For Codex, set <code>bearer_token_env_var = "STASH_REVIEW_TOKEN"</code>.</p>
            <p>View the image with <code>read_review</code>. Reply or decline with <code>submit_review</code>.</p>
          </ClientSetup>
        </div>
      )}
      {missing && <p role="status">This review is no longer available on the server.</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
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
            <Button size="sm" variant={selected === i ? "primary" : "quiet"} key={r.id} role="tab" id={prefix + "tab" + i} aria-selected={selected === i} aria-controls={prefix + "panel" + i} tabIndex={selected === i ? 0 : -1}
              className="min-w-0 flex-1" onClick={() => setSelected(i)}
              onKeyDown={(e) => { const idx = { ArrowRight: (i + 1) % rows.length, ArrowLeft: (i + rows.length - 1) % rows.length, Home: 0, End: rows.length - 1 }[e.key]; if (idx !== undefined) { e.preventDefault(); setSelected(idx); document.getElementById(prefix + "tab" + idx)?.focus(); } }}><span className="truncate">{r.name}</span></Button>
          ))}
        </div>
      )}
      <div className={cn("grid gap-3", rows.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
        {rows.map((r, i) => {
          const token = r.status === "waiting" && invitations.find((inv) => inv.recipientId === r.id)?.token, status = ended && r.status === "waiting" ? ended : r.status;
          return (
            <article key={r.id} role={phone ? "tabpanel" : undefined} hidden={phone && selected !== i} id={prefix + "panel" + i} aria-labelledby={phone ? prefix + "tab" + i : undefined} tabIndex={phone ? 0 : undefined} className={cn(CARD, "min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-gray-300")}>
              <div className="flex items-start justify-between gap-2"><div className="min-w-0"><h4 className="font-medium">{r.name}</h4><p className="text-xs text-muted-foreground">{clients[r.client]} · MCP</p></div><Badge role="status">{status[0]!.toUpperCase() + status.slice(1)}</Badge></div>
              {r.text && <p className="whitespace-pre-wrap" dir="auto">{r.text}</p>}
              {status === "waiting" && <div className="flex flex-wrap items-center gap-2">{token && <CopyInvitation name={r.name} token={token} disabled={busy} />}<Button variant="danger" size="sm" aria-label={"Revoke " + r.name} disabled={busy} onClick={() => stop(r.id)}>Revoke</Button></div>}
            </article>
          );
        })}
      </div>
    </>
  );
}
function CopyInvitation({ name, token, disabled }: { name: string; token: string; disabled: boolean }) {
  const [message, setMessage] = useState("");
  return <div><Button variant="secondary" size="sm" aria-label={"Copy invitation for " + name} disabled={disabled} onClick={async () => { try { await navigator.clipboard.writeText(token); setMessage("Copied"); } catch { setMessage("Allow clipboard access and try again."); } }}>Copy invitation</Button>{message && <p role="status" className="mt-1 text-xs">{message}</p>}</div>;
}

"use client";
import { appPath } from "@stash/schema";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FrameReview, ReviewPreview, ReviewShareResult } from "@/contracts/frame-review";
import { cn } from "@/lib/cn";
import { failure, request, useExpired } from "./connect";
import { clients, FrozenImage, ReviewDialog, target } from "./Dialog";

const waiting = (review: FrameReview) => review.recipients.some(r => r.status === "waiting");
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Only a list read started after the latest owner action may replace its result.
function useReviews(initial?: FrameReview, paused = false) {
  const [reviews, setReviews] = useState<FrameReview[]>(initial ? [initial] : []);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  const polling = !paused && !busy && !missing && (!initial || waiting(reviews[0]!));

  useLayoutEffect(() => {
    if (!polling) return;
    const ticket = ++version.current;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await request({ action: "reviewList" });
        if (ticket !== version.current) return;
        if (!Array.isArray(result.reviews)) throw new Error();
        const rows = initial ? result.reviews.filter(r => r.id === initial.id) : result.reviews;
        if (initial && !rows.length) setMissing(true);
        else setReviews(rows);
        setReadError("");
        if (!rows.some(waiting)) {
          if (!initial) window.addEventListener("focus", load, { once: true });
          return;
        }
      } catch (e) {
        if (ticket !== version.current) return;
        setReadError(failure(e));
      }
      timer = setTimeout(load, 2000);
    }
    void load();
    return () => {
      if (ticket === version.current) ++version.current;
      clearTimeout(timer);
      window.removeEventListener("focus", load);
    };
  }, [polling, initial]);

  useLayoutEffect(() => () => { ++version.current; }, []);

  async function stop(recipientId?: string) {
    if (!initial || busy) return;
    const ticket = ++version.current;
    setBusy(true);
    setError("");
    try {
      const { review } = await request(recipientId
        ? { action: "reviewRevoke", reviewId: initial.id, recipientId }
        : { action: "reviewEnd", reviewId: initial.id });
      if (ticket === version.current) setReviews([review]);
    } catch (e) {
      if (ticket === version.current) setError(failure(e));
    } finally {
      if (ticket === version.current) setBusy(false);
    }
  }
  return { reviews, busy, missing, error: error || readError, stop };
}

export function ReviewList() {
  const [open, setOpen] = useState<FrameReview | null>(null);
  const { reviews, error } = useReviews(undefined, !!open);
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Frame reviews</h2>
      {error && <p role="alert" className="text-xs text-amber-200">{error}</p>}
      {reviews.length === 0 && !error && <p className="text-sm text-muted-foreground">Select a frame and choose Review in the Inspector.</p>}
      {reviews.map(r => (
        <button type="button" key={r.id} onClick={() => setOpen(r)} aria-haspopup="dialog"
          className="flex w-full items-center justify-between gap-3 rounded-lg border border-border p-3 text-left text-sm hover:bg-gray-900">
          <span>{r.label}<span className="block text-xs text-muted-foreground">{r.recipients.map(p => p.name).join(" · ")} · {waiting(r) && r.expires > Date.now() ? "Expires " + time(r.expires) : "Ended"}</span></span>
          <span>Compare</span>
        </button>
      ))}
      {open && <Comparison initial={open} close={() => setOpen(null)} />}
    </section>
  );
}

type Invitations = ReviewShareResult["invitations"];

export function Comparison({ initial, preview, invitations = [], earlier, close }: {
  initial: FrameReview; preview?: ReviewPreview; invitations?: Invitations; earlier?: boolean;
  close: (review: FrameReview) => void;
}) {
  const { reviews, busy, missing, error, stop } = useReviews(initial);
  const review = reviews[0]!;
  const expired = useExpired(review.expires);
  const active = waiting(review) && !missing && !expired;
  const canCopy = active && invitations.length > 0;
  return (
    <ReviewDialog title="Compare reviews" comparing busy={busy} close={() => close(review)}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-medium text-white">{review.label}</h3>
          <p className="text-xs text-muted-foreground">
            <span title={review.revision}>Revision {review.revision.slice(0, 12)}</span> · {active ? "Expires " + time(review.expires) : "Access ended"}
            {earlier && <strong className="ml-2 text-amber-200">Earlier version</strong>}
          </p>
        </div>
        {active && <button type="button" disabled={busy} className={cn(target, "shrink-0 bg-gray-800")} onClick={() => stop()}>End all reviews</button>}
      </div>
      {preview ? <FrozenImage preview={preview} /> : <p className="text-xs text-muted-foreground">The original image stays in the canvas session.</p>}
      {canCopy && (
        <div className="space-y-1 text-[13px] leading-5">
          <p>Copy each invitation before closing. Set its token privately as <code>STASH_REVIEW_TOKEN</code> in that client’s environment. Keep it out of chat, links and commands.</p>
          <code className="select-all text-xs text-white">{window.location.origin + appPath("/api/agent/connect/mcp")}</code>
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

function Replies({ review, invitations, busy, stop, ended }: {
  review: FrameReview; invitations: Invitations; busy: boolean; stop: (id: string) => void; ended: "ended" | "expired" | null;
}) {
  const [phone, setPhone] = useState(() => window.innerWidth < 640);
  const [selected, setSelected] = useState(0);
  const prefix = useId();
  useEffect(() => {
    const resize = () => setPhone(window.innerWidth < 640);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const rows = review.recipients;
  return (
    <>
      {phone && (
        <div role="tablist" aria-label="Reviewers" className="flex gap-1">
          {rows.map((r, i) => (
            <button type="button" key={r.id} role="tab" id={prefix + "tab" + i} aria-selected={selected === i}
              aria-controls={prefix + "panel" + i} tabIndex={selected === i ? 0 : -1}
              className={cn(target, "min-w-0 flex-1 truncate", selected === i && "bg-white text-black hover:bg-gray-200")}
              onClick={() => setSelected(i)}
              onKeyDown={e => {
                const index = { ArrowRight: (i + 1) % rows.length, ArrowLeft: (i + rows.length - 1) % rows.length, Home: 0, End: rows.length - 1 }[e.key];
                if (index === undefined) return;
                e.preventDefault();
                setSelected(index);
                document.getElementById(prefix + "tab" + index)?.focus();
              }}>{r.name}</button>
          ))}
        </div>
      )}
      <div className={cn("grid gap-3", rows.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
        {rows.map((r, i) => {
          const token = r.status === "waiting" && invitations.find(inv => inv.recipientId === r.id)?.token;
          const status = ended && r.status === "waiting" ? ended : r.status;
          return (
            <article key={r.id} role={phone ? "tabpanel" : undefined} hidden={phone && selected !== i}
              id={prefix + "panel" + i} aria-labelledby={phone ? prefix + "tab" + i : undefined}
              tabIndex={phone ? 0 : undefined}
              className="min-w-0 space-y-3 rounded-xl border border-white/[.06] bg-gray-900 p-3 outline-none focus-visible:ring-2 focus-visible:ring-gray-300">
              <div className="flex items-start justify-between gap-2">
                <div><h4 className="font-medium text-white">{r.name}</h4><p className="text-xs text-muted-foreground">{clients[r.client]} · MCP</p></div>
                <span role="status" className="text-xs text-muted-foreground">{status[0]!.toUpperCase() + status.slice(1)}</span>
              </div>
              {r.text && <p className="whitespace-pre-wrap" dir="auto">{r.text}</p>}
              {status === "waiting" && <div className="flex flex-wrap items-center justify-between gap-1">
                {token && <CopyInvitation name={r.name} token={token} disabled={busy} />}
                <button type="button" aria-label={"Revoke " + r.name} className={target} disabled={busy} onClick={() => stop(r.id)}>Revoke</button>
              </div>}
            </article>
          );
        })}
      </div>
    </>
  );
}

function CopyInvitation({ name, token, disabled }: { name: string; token: string; disabled: boolean }) {
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      setMessage("Copied");
    } catch {
      setMessage("Allow clipboard access and try again.");
    }
  }
  return (
    <div>
      <button type="button" aria-label={"Copy invitation for " + name} disabled={disabled}
        className={cn(target, "border border-gray-700")} onClick={copy}>Copy invitation</button>
      {message && <p role="status" className="text-xs">{message}</p>}
    </div>
  );
}

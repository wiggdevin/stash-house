"use client";
import { MessageSquareText } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { MakerNodes } from "@/maker-canvas/useMakerNodes";
import { reviewAction, REVIEW_TTL_MS, type ReviewAction, type ReviewPreview, type ReviewRecipient, type ReviewShareResult } from "@/contracts/frame-review";
import { discard, establishOwner, failure, request, ReviewError, useExpired, usePersonalReviews } from "./connect";
import { clients, FrozenImage, primary, ReviewDialog, target } from "./Dialog";
import { Comparison } from "./Reviews";

type Share = Extract<ReviewAction, { action: "reviewShare" }>;
type Source = { canvasId: string; frameId: string; signature: string };
type Draft = Source & { name: string; preview?: ReviewPreview; error?: string; stale?: boolean };
type Shared = Source & ReviewShareResult & { preview: ReviewPreview };

function signature(maker: MakerNodes, id: string) {
  return JSON.stringify([maker.byId.get(id), maker.children.get(id)]);
}

// The Inspector owns only the trigger. A selection change can retire a draft but never retarget it.
export function useFrameReview(canvasId: string, maker: MakerNodes, selection: string[]) {
  const enabled = usePersonalReviews();
  const selected = selection.length === 1 ? maker.byId.get(selection[0]!) : null;
  const frame = enabled && selected?.type === "frame" && selected.visible !== false ? selected : null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [shared, setShared] = useState<Shared | null>(null);
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<Draft | null>(null);
  const sharing = useRef(false);
  const rendering = useRef<AbortController | null>(null);
  const sameFrame = draft?.canvasId === canvasId && draft.frameId === frame?.id;

  function retire() {
    rendering.current?.abort();
    rendering.current = null;
    const held = active.current;
    active.current = null;
    if (held?.preview && !sharing.current) discard(held.preview);
  }
  function cancel() {
    retire();
    setDraft(null);
  }
  useLayoutEffect(() => retire, []);
  useLayoutEffect(() => {
    // Keep a failed Share visible even if another editor hid the frame during the request.
    if (draft && !busy && !draft.error && !sameFrame) cancel();
  }, [draft, sameFrame, busy]);

  async function start() {
    if (!frame || sharing.current || (active.current && !active.current.preview && !active.current.error)) return;
    retire();
    const controller = new AbortController();
    rendering.current = controller;
    const next: Draft = { canvasId, frameId: frame.id, name: frame.name, signature: signature(maker, frame.id) };
    active.current = next;
    setDraft(next);
    try {
      await establishOwner(controller.signal);
      if (active.current !== next) return;
      const { preview } = await request({ action: "reviewPreview", canvasId, frameId: next.frameId }, controller.signal);
      if (active.current !== next) return discard(preview);
      active.current = { ...next, preview };
    } catch (e) {
      if (active.current !== next) return;
      active.current = { ...next, error: failure(e) };
    }
    rendering.current = null;
    setDraft(active.current);
  }

  async function share(body: Share) {
    if (!draft?.preview || active.current !== draft || sharing.current || draft.stale ||
        draft.canvasId !== canvasId || draft.frameId !== frame?.id || signature(maker, frame.id) !== draft.signature ||
        draft.preview.expires <= Date.now()) return;
    sharing.current = true;
    setBusy(true);
    try {
      const result = await request(body);
      if (active.current !== draft) {
        // The canvas left before any invitation could be delivered. Expiry still bounds a failed cleanup.
        void request({ action: "reviewEnd", reviewId: result.review.id }).catch(() => {});
        return;
      }
      setBusy(false);
      active.current = null;
      setDraft(null);
      setShared({ ...draft, preview: draft.preview, ...result });
      setCompare(true);
    } catch (e) {
      if (active.current !== draft) return discard(draft.preview);
      const uncertain = !(e instanceof ReviewError) || e.status >= 500;
      // Rechecking may consume a preview even when Share fails. Never resubmit it.
      const error = uncertain
        ? "Could not confirm Share. Check Frame reviews in Connect and end any unwanted review before sharing again."
        : failure(e);
      active.current = { ...draft, error, stale: true };
      setDraft(active.current);
      setBusy(false);
    } finally {
      sharing.current = false;
    }
  }

  return {
    controls: frame && (
      <div className="flex gap-1 border-b border-white/[.06] px-2 py-1">
        <button type="button" className={target} aria-haspopup="dialog" onClick={start}>
          <MessageSquareText className="mr-2 inline size-4" aria-hidden />Review
        </button>
        {shared?.canvasId === canvasId && shared.frameId === frame.id && <button type="button" className={target} onClick={() => setCompare(true)}>Compare</button>}
      </div>
    ),
    dialog: draft ? (
      <ReviewDialog title="Review frame" busy={busy} close={cancel}>
        {draft.preview ? (
          <Approval key={draft.preview.previewId} preview={draft.preview} name={draft.name} busy={busy}
            stale={!sameFrame || draft.stale || signature(maker, draft.frameId) !== draft.signature}
            error={draft.error} refresh={sameFrame ? start : undefined} share={share} />
        ) : draft.error ? (
          <><p role="alert">{draft.error}</p>{sameFrame && <button type="button" className={primary} onClick={start}>Retry preview</button>}</>
        ) : <p role="status">Preparing preview…</p>}
      </ReviewDialog>
    ) : compare && shared ? (
      <Comparison initial={shared.review} invitations={shared.invitations} preview={shared.preview}
        earlier={signature(maker, shared.frameId) !== shared.signature}
        close={review => {
          setShared({ ...shared, review, invitations: [] });
          setCompare(false);
        }} />
    ) : null,
  };
}

const field = "h-9 w-full min-w-0 rounded-lg border border-border bg-gray-900 px-2 text-sm text-white outline-none focus-visible:ring-2 focus-visible:ring-gray-300 max-sm:h-11 pointer-coarse:h-11";

function Approval({ preview, name, busy, stale, error, refresh, share }: {
  preview: ReviewPreview; name: string; busy: boolean; stale: boolean; error?: string;
  refresh?: () => void; share: (body: Share) => void;
}) {
  const [label, setLabel] = useState(name.slice(0, 120));
  const [rows, setRows] = useState<ReviewRecipient[]>([{ name: "", client: "claude-code" }, { name: "", client: "codex" }]);
  const [confirmed, setConfirmed] = useState(false);
  const [loaded, setLoaded] = useState<boolean | null>(null);
  const expired = useExpired(preview.expires);
  const parsed = reviewAction.safeParse({ action: "reviewShare", previewId: preview.previewId, label, recipients: rows });
  const problem = loaded === false ? "The preview could not be displayed." : expired ? "Preview expired." : stale ? "The frame changed." : null;

  function edit(next: ReviewRecipient[]) {
    setRows(next);
    setConfirmed(false);
  }
  return (
    <>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <figure>
          <FrozenImage preview={preview} onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
          <figcaption className="mt-2 text-xs text-muted-foreground">JPEG · {preview.image.width} × {preview.image.height} · Revision {preview.revision.slice(0, 12)}</figcaption>
        </figure>
        <fieldset disabled={busy} className="min-w-0 space-y-2">
          <label className="block space-y-1 text-xs">Label
            <input className={field} value={label} maxLength={120} onChange={e => { setLabel(e.target.value); setConfirmed(false); }} />
          </label>
          {!label.trim() && <p role="status" className="text-xs text-amber-200">Enter a label for the reviewers.</p>}
          <div className="grid grid-cols-[1fr_8rem] gap-2 text-xs text-muted-foreground"><span>Reviewer name</span><span>Direct MCP</span></div>
          {rows.map((row, index) => (
            <div key={index} className="grid grid-cols-[minmax(0,1fr)_8rem] gap-2">
              <input className={field} aria-label={`Reviewer ${index + 1}`} placeholder={`Reviewer ${index + 1}`} autoComplete="off"
                maxLength={60} value={row.name} onChange={e => edit(rows.map(r => r === row ? { ...r, name: e.target.value } : r))} />
              <select className={field} aria-label={`Destination ${index + 1}`} value={row.client}
                onChange={e => edit(rows.map(r => r === row ? { ...r, client: e.target.value as ReviewRecipient["client"] } : r))}>
                {Object.entries(clients).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
              </select>
            </div>
          ))}
          {rows.every(r => r.name.trim()) && label.trim() && !parsed.success && <p role="alert" className="text-xs text-amber-200">Use a different name for each reviewer.</p>}
          <button type="button" className={target} onClick={() => edit(rows.length === 2 ? [...rows, { name: "", client: "codex" }] : rows.slice(0, 2))}>
            {rows.length === 2 ? "Add reviewer" : "Remove third reviewer"}
          </button>
        </fieldset>
      </div>
      <div className="space-y-2 border-t border-white/[.06] pt-3 text-[13px] leading-5">
        <p>Invitations last up to {REVIEW_TTL_MS / 60_000} minutes and end on restart. Each grants access to this image and label, including visible text and people. A remote model may process them. Delivered pixels cannot be recalled.</p>
        <p>Existing library or canvas pairings keep their broader access. You deliver each invitation privately. Anyone with its token can use it.</p>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 font-medium text-white">
          <input type="checkbox" className="size-4 shrink-0 accent-white" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
          I confirmed each destination uses a fresh, image-capable client.
        </label>
      </div>
      <div className="flex items-center justify-end gap-3">
        {(error || problem) && <p className="flex-1 text-xs text-amber-200" role="alert">{error || problem}</p>}
        {problem ? refresh && <button type="button" className={primary} disabled={busy} onClick={refresh}>Fresh preview</button> :
          <button type="button" className={primary} disabled={busy || !loaded || !confirmed || !parsed.success}
            onClick={() => { if (parsed.success && parsed.data.action === "reviewShare") share(parsed.data); }}>
            {busy ? "Sharing…" : "Share"}
          </button>}
      </div>
    </>
  );
}

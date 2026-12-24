"use client";
import { MessageSquareText } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { reviewAction, REVIEW_TTL_MS, type ReviewAction, type ReviewPreview, type ReviewRecipient, type ReviewShareResult } from "@/contracts/frame-review";
import type { MakerNodes } from "@/maker-canvas/useMakerNodes";
import { Button, Field } from "@/ui";
import { discard, establishOwner, failure, request, ReviewError, useExpired, usePersonalReviews } from "./connect";
import { clients, Comparison, FrozenImage, ReviewDialog } from "./Reviews";

type Share = Extract<ReviewAction, { action: "reviewShare" }>;
type Source = { canvasId: string; frameId: string; signature: string };
type Draft = Source & { name: string; preview?: ReviewPreview; error?: string; stale?: boolean };
type Shared = Source & ReviewShareResult & { preview: ReviewPreview };
const signature = (maker: MakerNodes, id: string) => JSON.stringify([maker.byId.get(id), maker.children.get(id)]);

export function useFrameReview(canvasId: string, maker: MakerNodes, selection: string[]) {
  const enabled = usePersonalReviews(), selected = selection.length === 1 ? maker.byId.get(selection[0]!) : null;
  const frame = enabled && selected?.type === "frame" && selected.visible !== false ? selected : null;
  const [draft, setDraft] = useState<Draft | null>(null), [shared, setShared] = useState<Shared | null>(null), [compare, setCompare] = useState(false), [busy, setBusy] = useState(false);
  const active = useRef<Draft | null>(null), sharing = useRef(false), rendering = useRef<AbortController | null>(null);
  const sameFrame = draft?.canvasId === canvasId && draft.frameId === frame?.id;
  const retire = () => { rendering.current?.abort(); rendering.current = null; const held = active.current; active.current = null; if (held?.preview && !sharing.current) discard(held.preview); };
  const cancel = () => { retire(); setDraft(null); };
  useLayoutEffect(() => retire, []);
  useLayoutEffect(() => { if (draft && !busy && !draft.error && !sameFrame) cancel(); }, [draft, sameFrame, busy]);

  async function start() {
    if (!frame || sharing.current || (active.current && !active.current.preview && !active.current.error)) return;
    retire();
    const ctrl = (rendering.current = new AbortController()), next: Draft = { canvasId, frameId: frame.id, name: frame.name, signature: signature(maker, frame.id) };
    active.current = next; setDraft(next);
    try {
      await establishOwner(ctrl.signal);
      if (active.current !== next) return;
      const { preview } = await request({ action: "reviewPreview", canvasId, frameId: next.frameId }, ctrl.signal);
      if (active.current !== next) return discard(preview);
      active.current = { ...next, preview };
    } catch (e) { if (active.current !== next) return; active.current = { ...next, error: failure(e) }; }
    rendering.current = null; setDraft(active.current);
  }
  async function share(body: Share) {
    if (!draft?.preview || active.current !== draft || sharing.current || draft.stale || !sameFrame || signature(maker, frame!.id) !== draft.signature || draft.preview.expires <= Date.now()) return;
    sharing.current = true; setBusy(true);
    try {
      const result = await request(body);
      if (active.current !== draft) { void request({ action: "reviewEnd", reviewId: result.review.id }).catch(() => {}); return; }
      setBusy(false); active.current = null; setDraft(null); setShared({ ...draft, preview: draft.preview, ...result }); setCompare(true);
    } catch (e) {
      if (active.current !== draft) return discard(draft.preview);
      active.current = { ...draft, error: !(e instanceof ReviewError) || e.status >= 500 ? "Could not confirm Share. Check Frame reviews in Connect and end any unwanted review before sharing again." : failure(e), stale: true };
      setDraft(active.current); setBusy(false);
    } finally { sharing.current = false; }
  }

  return {
    controls: frame && <div className="flex gap-1 px-2 py-1"><Button variant="quiet" size="sm" icon={MessageSquareText} aria-haspopup="dialog" onClick={start}>Review</Button>{shared?.canvasId === canvasId && shared.frameId === frame.id && <Button variant="quiet" size="sm" onClick={() => setCompare(true)}>Compare</Button>}</div>,
    dialog: draft ? (
      <ReviewDialog title="Review frame" busy={busy} close={cancel}>
        {draft.preview ? <Approval key={draft.preview.previewId} preview={draft.preview} name={draft.name} busy={busy} stale={!sameFrame || draft.stale || signature(maker, draft.frameId) !== draft.signature} error={draft.error} refresh={sameFrame ? start : undefined} share={share} />
          : draft.error ? <><p role="alert" className="text-destructive">{draft.error}</p>{sameFrame && <Button onClick={start}>Retry preview</Button>}</> : <p role="status">Preparing preview…</p>}
      </ReviewDialog>
    ) : compare && shared ? <Comparison initial={shared.review} invitations={shared.invitations} preview={shared.preview} earlier={signature(maker, shared.frameId) !== shared.signature} close={(review) => { setShared({ ...shared, review, invitations: [] }); setCompare(false); }} /> : null,
  };
}

function Approval({ preview, name, busy, stale, error, refresh, share }: { preview: ReviewPreview; name: string; busy: boolean; stale: boolean; error?: string; refresh?: () => void; share: (body: Share) => void }) {
  const [label, setLabel] = useState(name.slice(0, 120)), [rows, setRows] = useState<ReviewRecipient[]>([{ name: "", client: "claude-code" }, { name: "", client: "codex" }]);
  const [confirmed, setConfirmed] = useState(false), [loaded, setLoaded] = useState<boolean | null>(null);
  const expired = useExpired(preview.expires), parsed = reviewAction.safeParse({ action: "reviewShare", previewId: preview.previewId, label, recipients: rows });
  const problem = loaded === false ? "The preview could not be displayed." : expired ? "Preview expired." : stale ? "The frame changed." : null;
  const edit = (next: ReviewRecipient[]) => { setRows(next); setConfirmed(false); };
  return (
    <>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <figure><FrozenImage preview={preview} onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} /><figcaption className="mt-2 text-xs text-muted-foreground">JPEG · {preview.image.width} × {preview.image.height} · Revision {preview.revision.slice(0, 12)}</figcaption></figure>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <Field label="Label" value={label} maxLength={120} onChange={(e) => { setLabel(e.target.value); setConfirmed(false); }} />
          {!label.trim() && <p role="status" className="text-xs">Enter a label for the reviewers.</p>}
          {rows.map((row, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_9.5rem] gap-2">
              <Field label={`Reviewer ${i + 1}`} autoComplete="off" maxLength={60} value={row.name} onChange={(e) => edit(rows.map((r) => (r === row ? { ...r, name: e.target.value } : r)))} />
              <Field as="select" label={`Destination ${i + 1}`} value={row.client} onChange={(e) => edit(rows.map((r) => (r === row ? { ...r, client: e.target.value as ReviewRecipient["client"] } : r)))}>{Object.entries(clients).map(([k, text]) => <option key={k} value={k}>{text}</option>)}</Field>
            </div>
          ))}
          {rows.every((r) => r.name.trim()) && label.trim() && !parsed.success && <p role="alert" className="text-xs text-destructive">Use a different name for each reviewer.</p>}
          <Button variant="quiet" size="sm" onClick={() => edit(rows.length === 2 ? [...rows, { name: "", client: "codex" }] : rows.slice(0, 2))}>{rows.length === 2 ? "Add reviewer" : "Remove third reviewer"}</Button>
        </fieldset>
      </div>
      <div className="space-y-2">
        <p>Each invitation gives direct MCP access to this image and label, including visible text and people. A remote model may process them. Delivered pixels cannot be recalled.</p>
        <p>You deliver each invitation privately. Anyone with its token can use it for up to {REVIEW_TTL_MS / 60_000} minutes or until restart. Existing library or canvas pairings keep their broader access.</p>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 font-medium"><input type="checkbox" className="size-4 shrink-0 accent-white" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} />I confirmed each destination uses a fresh, image-capable client.</label>
      </div>
      <div className="flex items-center justify-end gap-3">
        {(error || problem) && <p className="flex-1 text-sm text-destructive" role="alert">{error || problem}</p>}
        {problem ? refresh && <Button disabled={busy} onClick={refresh}>Fresh preview</Button>
          : <Button busy={busy} disabled={!loaded || !confirmed || !parsed.success} onClick={() => { if (parsed.success && parsed.data.action === "reviewShare") share(parsed.data); }}>Share</Button>}
      </div>
    </>
  );
}

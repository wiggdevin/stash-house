"use client";
import { appPath, mediaUrl, type ImageItem } from "@stash/schema";
import { Crop, RotateCcw, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { Button, Field, Row } from "@/ui";
import { adjust, between, CROP_MIN_SIDE, cropOriginal, initialBox, pixelAt, saveCrop, validBox, type Box, type Point, type SourceSize } from "./crop";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { useInvalidateLibrary, useUserBoards } from "./queries";
import { showToast } from "./Toast";

export function canCrop({ payload: { media } }: ImageItem) {
  return media.root !== "remote" && /\.(png|jpe?g|webp|avif)$/i.test(media.path);
}

export function CropActions({ item }: { item: ImageItem }) {
  const [open, setOpen] = useState(false), original = cropOriginal(item), local = canCrop(item);
  return (
    <>
      {local && <Row data-testid="item-crop" aria-haspopup="dialog" onClick={() => setOpen(true)}><Crop aria-hidden className="size-4" />Crop</Row>}
      {original && <Row asChild><Link data-testid="item-original" href={`/i/${encodeURIComponent(original)}`} replace><Undo2 aria-hidden className="size-4" />Open original</Link></Row>}
      {open && local && createPortal(<CropEditor item={item} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function CropEditor({ item, onClose }: { item: ImageItem; onClose: () => void }) {
  const router = useRouter(), dialog = useRef<HTMLDivElement>(null), submitting = useRef(false);
  const boards = useUserBoards(), invalidate = useInvalidateLibrary();
  const [boardId, setBoardId] = useState(""), [size, setSize] = useState<SourceSize | null>(null), [box, setBox] = useState<Box | null>(null);
  const [drag, setDrag] = useState<{ id: number; anchor: Point; previous: Box } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const valid = !!(size && box && validBox(box, size)), missingBoard = boardId !== "" && !boards.data?.some((b) => b.id === boardId);

  useFocusTrap(dialog); useHotkeyScope("crop", { blocking: true }); useHotkey("escape", onClose, "crop", !busy);

  const draw = (e: PointerEvent<HTMLImageElement>, finish: boolean) => {
    if (!size || !drag || e.pointerId !== drag.id) return;
    const p = pixelAt(e, e.currentTarget.getBoundingClientRect(), size);
    if (p) setBox(between(drag.anchor, p));
    if (finish) setDrag(null);
  };
  const cancelDrag = (e: PointerEvent<HTMLImageElement>) => { if (drag && e.pointerId === drag.id) { setBox(drag.previous); setDrag(null); } };
  const keyDown = (e: KeyboardEvent) => {
    if (!e.key.startsWith("Arrow") || e.metaKey || e.altKey || e.ctrlKey) return;
    e.preventDefault();
    if (!busy && !drag && size && box && valid) setBox(adjust(box, size, e.key, e.shiftKey));
  };
  async function submit() {
    if (submitting.current || !size || !box || !valid || drag || missingBoard) return;
    submitting.current = true; setBusy(true); setError("");
    const signal = AbortSignal.timeout(65_000);
    try {
      const href = appPath("/i/") + encodeURIComponent(await saveCrop(item, size, box, boardId, signal));
      if (!dialog.current) return showToast({ message: "Crop saved", link: { href, label: "Open crop" } });
      router.replace(href, { scroll: false }); onClose();
    } catch (err) {
      const message = signal.aborted || err instanceof TypeError ? "Could not confirm the save. Check your library before trying again." : err instanceof Error ? err.message : "Could not save the crop.";
      if (!dialog.current) return showToast({ message, tone: "error" });
      submitting.current = false; setBusy(false); setError(message);
    } finally { invalidate(); }
  }

  return (
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="Crop image" tabIndex={-1} className="fixed inset-0 z-[60] overflow-y-auto overscroll-contain bg-page px-page py-4 text-sm text-white">
      <div className="mx-auto flex min-h-full max-w-4xl flex-col justify-center gap-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 flex-1 gap-1 text-base font-medium"><span className="truncate">{item.title || "Image"}</span><span className="shrink-0">· Crop</span></h2>
          <Button variant="secondary" icon={RotateCcw} disabled={!size || !!drag || busy} onClick={() => size && setBox(initialBox(size))}>Reset</Button>
        </header>
        <div role="group" aria-label="Crop selection" aria-describedby="crop-help crop-size" tabIndex={0} data-autofocus onKeyDown={keyDown} className="relative mx-auto max-w-full overflow-hidden rounded-grid focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" style={{ width: size ? `min(100%, ${(56 * size.sourceWidth) / size.sourceHeight}dvh)` : "100%" }}>
          <ScopedImg src={mediaUrl(item.payload.media)} alt={item.title} draggable={false} className="block h-auto w-full touch-none cursor-crosshair select-none" onLoad={({ currentTarget: img }) => { const next = { sourceWidth: img.naturalWidth, sourceHeight: img.naturalHeight }; setSize(next); setBox(initialBox(next)); setError(""); }} onError={() => { setSize(null); setBox(null); setError("Could not load the original image."); }} onPointerDown={(e) => { if (busy || drag || !size || !box || e.button !== 0) return; const anchor = pixelAt(e, e.currentTarget.getBoundingClientRect(), size); if (!anchor) return; e.currentTarget.setPointerCapture(e.pointerId); setDrag({ id: e.pointerId, anchor, previous: box }); setBox(between(anchor, anchor)); }} onPointerMove={(e) => draw(e, false)} onPointerUp={(e) => draw(e, true)} onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag} />
          {size && box && valid && (
            <div aria-hidden className="pointer-events-none theme-dark absolute shadow-[0_0_0_100vmax] shadow-black/60 outline-2 -outline-offset-2 outline-white" style={{ left: `${(100 * box.x) / size.sourceWidth}%`, top: `${(100 * box.y) / size.sourceHeight}%`, width: `${(100 * box.width) / size.sourceWidth}%`, height: `${(100 * box.height) / size.sourceHeight}%` }}>
              <span className="absolute inset-x-1/3 inset-y-0 border-x border-white/50" /><span className="absolute inset-x-0 inset-y-1/3 border-y border-white/50" />
              <span className="absolute -top-1 -left-1 size-2 bg-white" /><span className="absolute -right-1 -bottom-1 size-2 bg-white" />
            </div>
          )}
        </div>
        <div className="space-y-1 text-center">
          <p id="crop-size" role="status" className="tabular-nums">{valid && box ? `${box.width} × ${box.height} px · X ${box.x} · Y ${box.y}` : size ? `Draw a box at least ${CROP_MIN_SIDE} px on each side.` : !error && "Loading image…"}</p>
          <p id="crop-help" className="text-muted-foreground pointer-coarse:hidden">Drag to select. Arrow keys move the box. Shift + arrows resize it.</p>
          <p className="text-muted-foreground">The new image keeps the original’s usage rights.</p>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-stack">
          <div className="min-w-0 flex-1 basis-48 sm:max-w-xs"><Field as="select" label="Save crop to" className="sm:text-sm" value={boardId} disabled={busy} onChange={(e) => setBoardId(e.target.value)}>
            <option value="">Library</option>
            {missingBoard && <option value={boardId} disabled>Board unavailable</option>}
            {boards.data?.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
          </Field></div>
          <div className="ml-auto flex gap-2">
            <Button variant="quiet" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button busy={busy} disabled={!!drag || !valid || missingBoard} onClick={submit}>Save crop</Button>
          </div>
        </div>
        {boards.isError && <p role="alert">Could not load boards. You can still save to the library.</p>}
        {missingBoard && <p role="alert">That board is unavailable. Choose another destination.</p>}
        {error && <p role="alert" className="text-center wrap-anywhere text-destructive">{error}</p>}
      </div>
    </div>
  );
}

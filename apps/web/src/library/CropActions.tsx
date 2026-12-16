"use client";

import { appPath, mediaUrl, type ImageItem } from "@stash/schema";
import { Crop, RotateCcw, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { adjust, between, CROP_MIN_SIDE, cropOriginal, initialBox, pixelAt, saveCrop, validBox, type Box, type Point, type SourceSize } from "./crop";
import { showToast } from "./Toast";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { useInvalidateLibrary, useUserBoards } from "./queries";

const pill = "inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-gray-900 px-4 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-40";

export function CropActions({ item }: { item: ImageItem }) {
  const [open, setOpen] = useState(false);
  const original = cropOriginal(item);
  const { media } = item.payload;
  const local = media.root !== "remote" && /\.(png|jpe?g|webp)$/i.test(media.path);
  return (
    <>
      {original && (
        <Link href={`/i/${encodeURIComponent(original)}`} replace className={pill}>
          <Undo2 aria-hidden size={18} strokeWidth={2.15} /> Open original
        </Link>
      )}
      {local && (
        <button type="button" className={pill} aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <Crop aria-hidden size={18} strokeWidth={2.15} /> Crop
        </button>
      )}
      {open && local && createPortal(<CropEditor item={item} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

type Drag = { id: number; anchor: Point; previous: Box };

function CropEditor({ item, onClose }: { item: ImageItem; onClose: () => void }) {
  const router = useRouter();
  const dialog = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const boards = useUserBoards();
  const invalidate = useInvalidateLibrary();
  const [boardId, setBoardId] = useState("");
  const [size, setSize] = useState<SourceSize | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const valid = size && box && validBox(box, size);
  const missingBoard = boardId !== "" && !boards.data?.some((board) => board.id === boardId);

  useFocusTrap(dialog);
  useHotkeyScope("crop", { blocking: true });
  useHotkey("escape", onClose, "crop", !busy);

  function draw(event: PointerEvent<HTMLImageElement>, finish: boolean) {
    if (!size || !drag || event.pointerId !== drag.id) return;
    const point = pixelAt(event, event.currentTarget.getBoundingClientRect(), size);
    if (point) setBox(between(drag.anchor, point));
    if (finish) setDrag(null);
  }

  function cancelDrag(event: PointerEvent<HTMLImageElement>) {
    if (!drag || event.pointerId !== drag.id) return;
    setBox(drag.previous);
    setDrag(null);
  }

  function keyDown(event: KeyboardEvent) {
    if (!event.key.startsWith("Arrow") || event.metaKey || event.altKey || event.ctrlKey) return;
    event.preventDefault();
    if (!busy && !drag && size && box && valid) setBox(adjust(box, size, event.key, event.shiftKey));
  }

  async function submit() {
    if (submitting.current || !size || !box || !valid || drag || missingBoard) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    const itemPath = appPath("/i/");
    // The server may already have committed when the editor unmounts. Let the response settle.
    const signal = AbortSignal.timeout(65_000);
    try {
      const id = await saveCrop(item, size, box, boardId, signal);
      const href = itemPath + encodeURIComponent(id);
      if (!dialog.current) {
        showToast({ message: "Crop saved", link: { href, label: "Open crop" } });
        return;
      }
      router.replace(href, { scroll: false });
      // Intercepted item navigation can keep the original page mounted under the new detail.
      onClose();
    } catch (err) {
      const message = signal.aborted || err instanceof TypeError
        ? "Could not confirm the save. Check your library before trying again."
        : err instanceof Error ? err.message : "Could not save the crop.";
      if (!dialog.current) {
        showToast({ message, tone: "error" });
        return;
      }
      submitting.current = false;
      setBusy(false);
      setError(message);
    } finally {
      // Even an unreadable 201 or interrupted response can represent a saved item.
      invalidate();
    }
  }

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label="Crop image"
      tabIndex={-1}
      className="fixed inset-0 z-[60] overflow-y-auto overscroll-contain bg-page px-page py-4 text-sm text-white"
    >
      <div className="mx-auto flex min-h-full max-w-4xl flex-col justify-center gap-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 flex-1 gap-1 text-base font-medium">
            <span className="truncate">{item.title || "Image"}</span>
            <span className="shrink-0">· Crop</span>
          </h2>
          <button type="button" className={pill} disabled={!size || !!drag || busy} onClick={() => size && setBox(initialBox(size))}>
            <RotateCcw aria-hidden size={18} strokeWidth={2.15} /> Reset
          </button>
        </header>
        <div
          role="group"
          aria-label="Crop selection"
          aria-describedby="crop-help crop-size"
          tabIndex={0}
          data-autofocus
          onKeyDown={keyDown}
          className="relative mx-auto max-w-full overflow-hidden rounded-grid focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
          style={{ width: size ? `min(100%, ${56 * size.sourceWidth / size.sourceHeight}dvh)` : "100%" }}
        >
          <ScopedImg
            src={mediaUrl(item.payload.media)}
            alt={item.title}
            draggable={false}
            className="block h-auto w-full touch-none cursor-crosshair select-none"
            onLoad={({ currentTarget: image }) => {
              // naturalWidth/Height include EXIF orientation. The item metadata can still be unrotated.
              const next = { sourceWidth: image.naturalWidth, sourceHeight: image.naturalHeight };
              setSize(next);
              setBox(initialBox(next));
              setError("");
            }}
            onError={() => {
              setSize(null);
              setBox(null);
              setError("Could not load the original image.");
            }}
            onPointerDown={(event) => {
              if (busy || drag || !size || !box || event.button !== 0) return;
              const anchor = pixelAt(event, event.currentTarget.getBoundingClientRect(), size);
              if (!anchor) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag({ id: event.pointerId, anchor, previous: box });
              setBox(between(anchor, anchor));
            }}
            onPointerMove={(event) => draw(event, false)}
            onPointerUp={(event) => draw(event, true)}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={cancelDrag}
          />
          {size && box && valid && (
            <div
              aria-hidden
              className="pointer-events-none absolute shadow-[0_0_0_100vmax_#0009] outline-2 -outline-offset-2 outline-white"
              style={{
                left: `${100 * box.x / size.sourceWidth}%`, top: `${100 * box.y / size.sourceHeight}%`,
                width: `${100 * box.width / size.sourceWidth}%`, height: `${100 * box.height / size.sourceHeight}%`,
              }}
            >
              <span className="absolute inset-x-1/3 inset-y-0 border-x border-white/50" />
              <span className="absolute inset-x-0 inset-y-1/3 border-y border-white/50" />
              <span className="absolute -top-1 -left-1 size-2 bg-white" />
              <span className="absolute -right-1 -bottom-1 size-2 bg-white" />
            </div>
          )}
        </div>
        <div className="space-y-1 text-center">
          <p id="crop-size" role="status" className="tabular-nums">
            {valid && box ? `${box.width} × ${box.height} px · X ${box.x} · Y ${box.y}` : size ? `Draw a box at least ${CROP_MIN_SIDE} px on each side.` : !error && "Loading image…"}
          </p>
          <p id="crop-help" className="text-muted-foreground">Drag to select. Arrow keys move the box. Shift + arrows resize it.</p>
          <p className="text-muted-foreground">The new image keeps the original’s usage rights.</p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <select
            aria-label="Save crop to"
            className="h-11 min-w-0 max-w-full flex-1 basis-48 rounded-full bg-gray-900 px-4 text-base sm:max-w-xs sm:text-sm"
            value={boardId}
            disabled={busy}
            onChange={(event) => setBoardId(event.target.value)}
          >
            <option value="">Library</option>
            {missingBoard && <option value={boardId} disabled>Board unavailable</option>}
            {boards.data?.map((board) => <option key={board.id} value={board.id}>{board.title}</option>)}
          </select>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button type="button" className={pill} disabled={busy} onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="min-h-11 rounded-full bg-white px-4 font-medium text-black hover:bg-gray-200 disabled:opacity-40"
              disabled={busy || !!drag || !valid || missingBoard}
              onClick={submit}
            >
              {busy ? "Saving…" : "Save crop"}
            </button>
          </div>
        </div>
        {boards.isError && <p role="alert">Could not load boards. You can still save to the library.</p>}
        {missingBoard && <p role="alert">That board is unavailable. Choose another destination.</p>}
        {error && <p role="alert" className="wrap-anywhere text-center">{error}</p>}
      </div>
    </div>
  );
}

"use client";
import { appPath } from "@stash/schema";
import { QueryClientContext } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useContext, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { PreviewImg } from "@/lib/preview-img";
import { ConfirmDialog } from "@/library/boards/ConfirmDialog";
import { hasOpenTrap } from "@/library/focus-trap";
import { useHotkey } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import { Button, EmptyState, focusRing, Tooltip } from "@/ui";
import { dropRestored, isRefused, RecentlyDeleted, restoreCanvas, restoreProblem, type CanvasSummary } from "./DeletedCanvases";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

// Lazy images use their measured width. The fallback follows the page gutters,
// the 16px column gaps and the 72rem maximum width of the list.
function pictureSizes(share: number) {
  return [
    "auto",
    `(min-width: 1220px) ${Math.ceil(1120 / 3 * share)}px`,
    `(min-width: 1024px) calc((100vw - 100px) / 3 * ${share})`,
    `(min-width: 640px) calc((100vw - 60px) / 2 * ${share})`,
    `(min-width: 600px) calc((100vw - 44px) * ${share})`,
    `calc((100vw - 32px) * ${share})`,
  ].join(", ");
}

function CanvasCollage({ covers }: { covers: string[] }) {
  const [failed, setFailed] = useState<string[]>([]);
  const available = covers.filter((url) => !failed.includes(url));
  const count = available.length >= 6 ? 6 : Math.min(available.length, 3);
  return (
    <span className={cn("grid aspect-[4/3] gap-0.5 overflow-hidden rounded-grid bg-placeholder",
      count === 6 ? "grid-cols-3 grid-rows-3" : count === 3 ? "grid-cols-3 grid-rows-2" :
      count === 2 ? "grid-cols-2 grid-rows-1" : "grid-cols-1 grid-rows-1")}>
      {available.slice(0, count).map((url, index) => {
        const large = count >= 3 && index === 0;
        const share = count >= 3 ? (large ? 2 / 3 : 1 / 3) : 1 / count;
        return (
          <span key={url} className={cn("overflow-hidden", large && "col-span-2 row-span-2")}>
            <PreviewImg src={url} still sizes={pictureSizes(share)} fallbackWidth={share > 0.5 ? 640 : 320}
              alt="" loading="lazy" decoding="async" onFail={() => setFailed((prev) => [...prev, url])}
              className="size-full object-cover transition-transform duration-over-long ease-out motion-safe:group-hover:scale-[1.02]" />
          </span>
        );
      })}
    </span>
  );
}

export function CanvasList({ initial, authority, canRestore }: { initial: CanvasSummary[]; authority: CanvasAuthority; canRestore?: boolean }) {
  const router = useRouter(), client = useContext(QueryClientContext), input = useRef<HTMLInputElement>(null), returnFocus = useRef<HTMLElement | null>(null);
  const [canvases, setCanvases] = useState(initial), [given, setGiven] = useState(initial), [creating, setCreating] = useState(false), [createError, setCreateError] = useState("");
  const [target, setTarget] = useState<CanvasSummary | null>(null), [deleting, setDeleting] = useState(false), [deleteError, setDeleteError] = useState("");
  // The deleted row is gone, so focus moves to the next one.
  useEffect(() => { if (target) return () => returnFocus.current?.focus(); }, [target]);
  // Each time the server sends its list again (a refresh, an agent's change) that list wins over the local one.
  if (given !== initial) { setGiven(initial); setCanvases(initial); }
  const undoable = useRef<CanvasSummary | null>(null), showBack = useRef<string | null>(null);
  useEffect(() => {
    if (showBack.current) document.getElementById(`canvas-${showBack.current}`)?.focus();
    showBack.current = null;
  }, [canvases]);
  // Focus is on the next canvas after a delete, far from the Undo button at the end of the page. After the last canvas
  // of the list it is in the title field, where the shortcut works too while the field is empty.
  useHotkey("mod+z", () => { if (undoable.current) void undo(undoable.current); });
  function undoInField(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.repeat || e.currentTarget.value || !undoable.current) return;
    e.preventDefault(); void undo(undoable.current);
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    const title = input.current?.value.trim();
    if (creating || !title) return;
    setCreating(true); setCreateError("");
    try {
      const res = await fetch(canvasApiPath(authority.workspaceId, authority.mode), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }) });
      if (!res.ok) throw new Error();
      const { id } = await res.json();
      router.push(appPath(`/canvas/${encodeURIComponent(id)}`));
    } catch { setCreating(false); setCreateError("Could not create canvas. Try again."); }
  }

  async function deleteCanvas() {
    if (!target || deleting) return;
    setDeleting(true); setDeleteError("");
    try {
      const res = await fetch(canvasApiPath(authority.workspaceId, authority.mode, `/${encodeURIComponent(target.id)}`), { method: "DELETE" });
      if (res.status === 403) return setDeleteError("Only the workspace owner can delete this canvas.");
      if (res.status === 404) return setDeleteError("Canvas not found. Refresh the page to update the list.");
      if (!res.ok || (await res.json()).deleted !== target.id) throw new Error();
      const next = canvases[canvases.findIndex((c) => c.id === target.id) + 1];
      returnFocus.current = next ? document.getElementById(`canvas-${next.id}`) : input.current;
      setCanvases((list) => list.filter((c) => c.id !== target.id)); setTarget(null);
      undoable.current = target;
      showToast({ message: `Deleted ${target.title}`, action: { label: "Undo", run: () => void undo(target) } });
      router.refresh();
    } catch { setDeleteError("Could not delete canvas. Try again."); }
    finally { setDeleting(false); }
  }

  function putBack(canvas: CanvasSummary) {
    if (undoable.current?.id === canvas.id) undoable.current = null;
    setCanvases((list) => [...list.filter((c) => c.id !== canvas.id), canvas].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)));
    void dropRestored(client, canvas.id);
    router.refresh();
  }

  async function undo(canvas: CanvasSummary) {
    const from = document.activeElement;
    undoable.current = null;
    try {
      const back = await restoreCanvas(authority, canvas.id), now = document.activeElement;
      if (!hasOpenTrap() && (now === from || now === document.body)) showBack.current = back.id;
      putBack({ ...back, covers: canvas.covers });
      showToast({ message: `Restored ${back.title}` });
    } catch (e) {
      const again = isRefused(e) ? null : canvas;
      undoable.current = again;
      showToast({ message: restoreProblem(e), tone: "error", ...(again && { action: { label: "Undo", run: () => void undo(again) } }) });
    }
  }

  return (
    <div className="mx-auto max-w-6xl pt-7 text-white">
      <header className="mb-7 flex flex-wrap items-center gap-x-stack gap-y-5">
        <h1 className="mr-auto flex items-baseline gap-3 text-3xl font-medium sm:text-4xl lg:mr-0">
          Canvases{canvases.length > 0 && <span className="text-xl font-normal text-muted-foreground tabular-nums">{canvases.length}</span>}
        </h1>
        {canRestore && <RecentlyDeleted authority={authority} onRestored={putBack} />}
        <div className="flex w-full flex-col gap-2 md:max-w-lg lg:ml-auto lg:items-end">
          <form onSubmit={create} className="glass-pill flex items-center gap-2 pr-1.5 pl-5 max-sm:w-full">
            <input ref={input} onKeyDown={undoInField} required pattern=".*\S.*" maxLength={200} aria-label="Canvas title" placeholder="Name your canvas" className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-muted-foreground focus:outline-none" />
            <Button type="submit" busy={creating} aria-label="Create canvas">Create</Button>
          </form>
          {createError && <p role="alert" className="pl-5 text-sm text-destructive">{createError}</p>}
        </div>
      </header>
      {canvases.length ? (
        <ul aria-label="Canvases" className="grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
          {canvases.map((c) => (
            <li key={c.id} className="relative min-w-0">
              <Link id={`canvas-${c.id}`} href={`/canvas/${encodeURIComponent(c.id)}`} aria-label={c.title} aria-describedby={`meta-${c.id}`} className={cn("group block rounded-grid", focusRing)}>
                <CanvasCollage key={JSON.stringify(c.covers)} covers={c.covers ?? []} />
                <span className="mt-2 mr-12 block h-lh truncate text-sm2 text-white" title={c.title}>{c.title}</span>
                <span id={`meta-${c.id}`} className="mt-1 mr-12 block truncate text-xs text-muted-foreground">
                  <time dateTime={c.createdAt}><span className="sr-only">Created </span>{date.format(new Date(c.createdAt))}</time>
                  {c.makes > 0 && <span><span aria-hidden> · </span>{c.makes} {c.makes === 1 ? "make" : "makes"}</span>}
                </span>
              </Link>
              {/* The name can hold a 200 character title, too long for the hint of an IconButton. */}
              <Tooltip label="Delete">
                <Button variant="quiet" size="lg" icon={Trash2} aria-label={`Delete ${c.title}`} aria-haspopup="dialog" disabled={creating} className="absolute right-0 bottom-0 w-11 p-0 text-muted-foreground"
                  onClick={(e) => { returnFocus.current = e.currentTarget; setDeleteError(""); setTarget(c); }} />
              </Tooltip>
            </li>
          ))}
        </ul>
      ) : <EmptyState>Name a canvas to start.</EmptyState>}
      {target && (
        <ConfirmDialog testId="canvas-delete-dialog" title={`Delete “${target.title}”?`} confirm="Delete canvas" danger busy={deleting} error={deleteError} onConfirm={deleteCanvas} onCancel={() => setTarget(null)}>
          Its link stops working.{target.makes > 0 && " Saved makes stay on disk."}{canRestore && " You can restore it from Recently deleted."}
        </ConfirmDialog>
      )}
    </div>
  );
}

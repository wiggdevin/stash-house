"use client";
import { appPath } from "@stash/schema";
import { ArrowLeft, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { useRef, useState, type FormEvent } from "react";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, control, EmptyState, focusRing, Tooltip } from "@/ui";
import { PANEL } from "./chrome";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";

type CanvasSummary = { id: string; title: string; createdAt: string; makes: number };
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

export function CanvasList({ initial, authority }: { initial: CanvasSummary[]; authority: CanvasAuthority }) {
  const router = useRouter(), input = useRef<HTMLInputElement>(null), returnFocus = useRef<HTMLElement | null>(null);
  const [deleted, setDeleted] = useState(() => new Set<string>()), [creating, setCreating] = useState(false), [createError, setCreateError] = useState("");
  const [target, setTarget] = useState<CanvasSummary | null>(null), [deleting, setDeleting] = useState(false), [deleteError, setDeleteError] = useState("");
  const canvases = initial.filter((c) => !deleted.has(c.id));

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
      setDeleted((ids) => new Set(ids).add(target.id)); setTarget(null);
    } catch { setDeleteError("Could not delete canvas. Try again."); }
    finally { setDeleting(false); }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 pt-4 pb-32 text-white sm:px-page">
      <Link href="/" className={cn(control("quiet", "md"), "-ml-4")}><ArrowLeft aria-hidden className="size-4" />Back to library</Link>
      <header className="mt-2 mb-7 flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
        <h1 className="flex items-baseline gap-3 text-3xl font-medium sm:text-4xl">
          Canvases{canvases.length > 0 && <span className="text-xl font-normal text-muted-foreground tabular-nums">{canvases.length}</span>}
        </h1>
        <div className="flex w-full flex-col gap-2 md:max-w-lg md:items-end">
          <form onSubmit={create} className="glass-pill flex items-center gap-2 pr-1.5 pl-5 max-sm:w-full">
            <input ref={input} required pattern=".*\S.*" maxLength={200} aria-label="Canvas title" placeholder="Name your canvas" className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-muted-foreground focus:outline-none" />
            <Button type="submit" busy={creating} aria-label="Create canvas">Create</Button>
          </form>
          {createError && <p role="alert" className="pl-5 text-sm text-destructive">{createError}</p>}
        </div>
      </header>
      {canvases.length ? (
        <ul aria-label="Canvases" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {canvases.map((c) => (
            <li key={c.id} className="relative rounded-card bg-surface inner-rim transition-colors duration-over focus-within:bg-raised hover:bg-raised">
              <Link id={`canvas-${c.id}`} href={`/canvas/${encodeURIComponent(c.id)}`} aria-label={c.title} aria-describedby={`meta-${c.id}`} className={cn("flex h-full min-h-28 flex-col justify-between gap-5 rounded-card p-panel sm:min-h-36", focusRing)}>
                <span className="line-clamp-2 text-xl font-medium [overflow-wrap:anywhere]" title={c.title}>{c.title}</span>
                <span id={`meta-${c.id}`} className="flex flex-wrap gap-x-1 pr-10 text-xs text-muted-foreground">
                  <time dateTime={c.createdAt}><span className="sr-only">Created </span>{date.format(new Date(c.createdAt))}</time>
                  {c.makes > 0 && <span><span aria-hidden>· </span>{c.makes} {c.makes === 1 ? "make" : "makes"}</span>}
                </span>
              </Link>
              {/* The name can hold a 200 character title, too long for the hint of an IconButton. */}
              <Tooltip label="Delete">
                <Button variant="quiet" size="lg" icon={Trash2} aria-label={`Delete ${c.title}`} aria-haspopup="dialog" disabled={creating} className="absolute right-2 bottom-2 w-11 p-0 text-muted-foreground"
                  onClick={(e) => { returnFocus.current = e.currentTarget; setDeleteError(""); setTarget(c); }} />
              </Tooltip>
            </li>
          ))}
        </ul>
      ) : <EmptyState>Name a canvas to start.</EmptyState>}
      {target && (
        <Dialog.Root open onOpenChange={(open) => { if (!open && !deleting) setTarget(null); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgb(var(--base-black)/0.6)]" />
            <Dialog.Content data-hotkey-boundary aria-busy={deleting} onCloseAutoFocus={(e) => { e.preventDefault(); returnFocus.current?.focus(); }}
              className={cn(PANEL, "fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm -translate-1/2 overflow-y-auto rounded-panel p-6")}>
              <Dialog.Title className="text-xl font-medium text-white [overflow-wrap:anywhere]">Delete “{target.title}”?</Dialog.Title>
              <Dialog.Description className="mt-2 text-sm text-muted-foreground">Its link stops working.{target.makes > 0 && " Saved makes stay on disk."}</Dialog.Description>
              {deleteError && <p role="alert" className="mt-3 text-sm text-destructive">{deleteError}</p>}
              <div className="mt-6 flex justify-end gap-2">
                <Dialog.Close asChild><Button variant="secondary" disabled={deleting}>Cancel</Button></Dialog.Close>
                <Button variant="danger" busy={deleting} onClick={deleteCanvas}>Delete canvas</Button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </main>
  );
}

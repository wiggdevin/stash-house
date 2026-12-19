"use client";

import { appPath } from "@stash/schema";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { useRef, useState, type FormEvent } from "react";
import Link from "@/lib/auth/scoped-link";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";

type CanvasSummary = { id: string; title: string; createdAt: string; makes: number };
type Props = { initial: CanvasSummary[]; authority: CanvasAuthority };

// Use the same calendar day on the server and during browser hydration.
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white";
const pill = `min-h-11 rounded-full px-5 text-sm font-medium transition-colors duration-over disabled:opacity-50 ${focus}`;

export function CanvasList({ initial, authority }: Props) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [deleted, setDeleted] = useState(() => new Set<string>());
  const canvases = initial.filter((canvas) => !deleted.has(canvas.id));
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [target, setTarget] = useState<CanvasSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  async function create(event: FormEvent) {
    event.preventDefault();
    const title = input.current?.value.trim();
    if (creating || !title) return;
    setCreating(true);
    setCreateError("");
    try {
      const response = await fetch(canvasApiPath(authority.workspaceId, authority.mode), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) throw new Error();
      const { id } = await response.json();
      router.push(appPath(`/canvas/${encodeURIComponent(id)}`));
    } catch {
      setCreating(false);
      setCreateError("Could not create canvas. Try again.");
    }
  }

  async function deleteCanvas() {
    if (!target || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      const path = canvasApiPath(authority.workspaceId, authority.mode, `/${encodeURIComponent(target.id)}`);
      const response = await fetch(path, { method: "DELETE" });
      if (response.status === 403) {
        setDeleteError("Only the workspace owner can delete this canvas.");
        return;
      }
      if (response.status === 404) {
        setDeleteError("Canvas not found. Refresh the page to update the list.");
        return;
      }
      if (!response.ok || (await response.json()).deleted !== target.id) throw new Error();

      const next = canvases[canvases.findIndex((canvas) => canvas.id === target.id) + 1];
      returnFocus.current = next ? document.getElementById(`canvas-${next.id}`) : input.current;
      setDeleted((ids) => new Set(ids).add(target.id));
      setTarget(null);
    } catch {
      setDeleteError("Could not delete canvas. Try again.");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 pt-5 pb-16 text-white sm:px-page sm:pt-10">
      <Link href="/" className={`inline-flex min-h-11 items-center rounded-full text-sm text-muted-foreground hover:text-white ${focus}`}>
        Back to library
      </Link>
      <header className="mt-5 mb-7 flex flex-col gap-6 md:my-8 md:flex-row md:items-center md:justify-between">
        <h1 className="flex items-baseline gap-3 text-5xl font-medium md:text-6xl">
          Canvases
          {canvases.length > 0 && <span className="text-2xl font-normal text-muted-foreground tabular-nums">{canvases.length}</span>}
        </h1>
        <div className="w-full md:max-w-md">
          <form onSubmit={create} className="flex items-center gap-2 rounded-full border-[1.5px] border-white/10 bg-gray-900 p-1.5 pl-5 transition-colors focus-within:border-ring">
            <input ref={input} required pattern=".*\S.*" maxLength={200} aria-label="Canvas title" placeholder="Name your canvas"
              className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-muted-foreground focus:outline-none" />
            <button disabled={creating} type="submit" className={`${pill} bg-white text-black hover:bg-gray-200`}>
              {creating ? "Creating…" : "Create canvas"}
            </button>
          </form>
          {createError && <p role="alert" className="mt-2 pl-5 text-sm text-destructive">{createError}</p>}
        </div>
      </header>

      {canvases.length ? (
        <ul aria-label="Canvases" className="grid gap-3 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
          {canvases.map((canvas) => (
            <li key={canvas.id} className="relative rounded-2xl border border-white/[.06] bg-gray-950 transition-colors duration-over hover:bg-gray-900 focus-within:bg-gray-900">
              <Link id={`canvas-${canvas.id}`} href={`/canvas/${encodeURIComponent(canvas.id)}`}
                aria-label={canvas.title} aria-describedby={`meta-${canvas.id}`}
                className={`flex h-full min-h-28 flex-col justify-between gap-5 rounded-2xl p-5 sm:min-h-36 sm:p-6 ${focus}`}>
                <span className="line-clamp-2 text-xl font-medium [overflow-wrap:anywhere] sm:text-2xl" title={canvas.title}>
                  {canvas.title}
                </span>
                <span id={`meta-${canvas.id}`} className="flex flex-wrap gap-x-2 pr-16 text-xs text-muted-foreground">
                  <time dateTime={canvas.createdAt}>Created {date.format(new Date(canvas.createdAt))}</time>
                  {canvas.makes > 0 && <span><span aria-hidden>· </span>{canvas.makes} {canvas.makes === 1 ? "make" : "makes"}</span>}
                </span>
              </Link>
              <button type="button" aria-label={`Delete ${canvas.title}`} aria-haspopup="dialog" disabled={creating}
                className={`absolute right-2 bottom-2 min-h-11 rounded-full px-3 text-xs text-muted-foreground transition-colors hover:bg-white/[.06] hover:text-destructive focus-visible:text-destructive sm:right-3 sm:bottom-3 ${focus}`}
                onClick={(event) => {
                  returnFocus.current = event.currentTarget;
                  setDeleteError("");
                  setTarget(canvas);
                }}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <section className="rounded-2xl border border-white/[.06] bg-gray-950 px-6 py-16 text-center">
          <h2 className="text-2xl font-medium">No canvases yet</h2>
          <p className="mx-auto mt-2 max-w-sm text-sm2 text-muted-foreground">
            Name your first canvas above to start arranging references from your library.
          </p>
        </section>
      )}

      {target && (
        <Dialog.Root open onOpenChange={(open) => { if (!open && !deleting) setTarget(null); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
            <Dialog.Content data-hotkey-boundary aria-busy={deleting}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                returnFocus.current?.focus();
              }}
              className="fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] max-w-[428px] -translate-1/2 overflow-y-auto rounded-[20px] border border-white/[.06] bg-gray-900 p-6 shadow-2xl min-[480px]:p-10">
              <Dialog.Title className="text-[22px] leading-[1.25] font-medium text-white [overflow-wrap:anywhere]">
                Delete “{target.title}”?
              </Dialog.Title>
              <Dialog.Description className="mt-3 text-sm2 text-gray-300">
                This removes the canvas from the workspace and disables its link.
                {target.makes > 0 && " Saved makes stay on disk."}
              </Dialog.Description>
              {deleteError && <p role="alert" className="mt-3 text-sm text-rose-300">{deleteError}</p>}
              <div className="mt-8 flex flex-col-reverse gap-3 min-[480px]:flex-row">
                <Dialog.Close disabled={deleting} className={`${pill} h-[46px] min-[480px]:flex-1 bg-white/[.08] text-white hover:bg-white/[.12]`}>
                  Cancel
                </Dialog.Close>
                <button type="button" disabled={deleting} onClick={deleteCanvas}
                  className={`${pill} h-[46px] min-[480px]:flex-1 bg-destructive text-black hover:bg-rose-400`}>
                  {deleting ? "Deleting…" : "Delete canvas"}
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </main>
  );
}

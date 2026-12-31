"use client";
import { appPath } from "@stash/schema";
import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, call } from "@/library/api-client";
import { Panel } from "@/library/Panel";
import { showToast } from "@/library/Toast";
import { Button } from "@/ui";
import { canvasApiPath, type CanvasAuthority } from "./sync-grant";

const summary = z.object({ id: z.string(), title: z.string(), createdAt: z.string(), makes: z.number() });
const deletedSummary = summary.extend({ deletedAt: z.string() });
export type CanvasSummary = z.infer<typeof summary> & { covers?: string[] };
type DeletedCanvas = z.infer<typeof deletedSummary>;
// Shown only after a press, never by the server, so the time can be the reader's own. It tells canvases of one name apart.
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

export const restoreCanvas = ({ workspaceId, mode }: CanvasAuthority, id: string) =>
  call(canvasApiPath(workspaceId, mode, `/${encodeURIComponent(id)}/restore`), z.object({ canvas: summary }), { method: "POST" }).then((r) => r.canvas);

const LIST = "deleted-canvases";
/** Takes a restored canvas off an open list, then reads the list again: a read already under way may be older. */
export async function dropRestored(client: QueryClient | undefined, id: string): Promise<void> {
  await client?.cancelQueries({ queryKey: [LIST] });
  client?.setQueriesData<DeletedCanvas[]>({ queryKey: [LIST] }, (rows) => rows?.filter((r) => r.id !== id));
  await client?.invalidateQueries({ queryKey: [LIST] });
}

/** A refusal: asking again would get the same answer. */
export const isRefused = (e: unknown) => e instanceof ApiError && [403, 404].includes(e.status);
export function restoreProblem(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) return "Only the workspace owner can restore this canvas.";
  if (e instanceof ApiError && e.status === 404) return "Canvas not found. Refresh the page to update the list.";
  return "Could not restore canvas. Try again.";
}

/** The canvases deleted from this workspace, each with Restore. Only for people who may delete one. */
export function RecentlyDeleted({ authority, onRestored }: { authority: CanvasAuthority; onRestored: (canvas: CanvasSummary) => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="quiet" icon={Undo2} aria-haspopup="dialog" onClick={() => setOpen(true)}>Recently deleted</Button>
    {open && <DeletedPanel authority={authority} onRestored={onRestored} close={() => setOpen(false)} />}
  </>;
}

function DeletedPanel({ authority, onRestored, close }: { authority: CanvasAuthority; onRestored: (canvas: CanvasSummary) => void; close: () => void }) {
  const root = useRef<HTMLDivElement>(null), at = useRef(0);
  const q = useQuery({
    queryKey: [LIST, authority.mode, authority.workspaceId], gcTime: 0, staleTime: 0, retry: false, networkMode: "always",
    queryFn: ({ signal }) => call(appPath("/api/deleted-canvases"), z.object({ canvases: z.array(deletedSummary) }), { signal }).then((r) => r.canvases),
  });
  // The control that had focus can go (a restored row, Try again). Focus then moves to the next row, or stays in the panel.
  useEffect(() => {
    if (document.activeElement !== document.body) return;
    const rows = root.current?.querySelectorAll<HTMLElement>("li button");
    (rows?.[Math.min(at.current, rows.length - 1)] ?? root.current)?.focus();
  });
  return <Panel title="Recently deleted" close={close}>
    <div ref={root} tabIndex={-1} className="outline-none" onFocus={(e) => { at.current = [...e.currentTarget.querySelectorAll("li button")].indexOf(e.target); }}>
      {!q.data && q.isError ? <div role="alert" className="grid justify-items-start gap-stack text-destructive">
        {q.error instanceof ApiError && q.error.status === 403 ? "Only the workspace owner can see deleted canvases." : "Could not load deleted canvases."}
        <Button variant="secondary" onClick={() => void q.refetch()}>Try again</Button>
      </div> : !q.data ? <p role="status" className="text-muted-foreground">Loading deleted canvases…</p>
        : !q.data.length ? <p className="text-muted-foreground">No deleted canvases.</p>
        : <ul aria-label="Recently deleted" className="grid gap-4">
          {q.data.map((c) => <DeletedRow key={c.id} canvas={c} authority={authority} onRestored={onRestored} />)}
        </ul>}
    </div>
  </Panel>;
}

function DeletedRow({ canvas, authority, onRestored }: { canvas: DeletedCanvas; authority: CanvasAuthority; onRestored: (canvas: CanvasSummary) => void }) {
  const meta = useId();
  const restore = useMutation({
    networkMode: "always",
    mutationFn: () => restoreCanvas(authority, canvas.id),
    onSuccess: (back) => { showToast({ message: `Restored ${back.title}` }); onRestored(back); },
  });
  return <li className="flex flex-wrap items-center gap-x-stack gap-y-2">
    <div className="min-w-0 flex-1">
      <p className="line-clamp-2 text-sm2 wrap-anywhere">{canvas.title}</p>
      <p id={meta} className="mt-1 text-xs text-muted-foreground">
        Deleted <time dateTime={canvas.deletedAt}>{date.format(new Date(canvas.deletedAt))}</time>
        {canvas.makes > 0 && <span> · {canvas.makes} {canvas.makes === 1 ? "make" : "makes"}</span>}
      </p>
    </div>
    <Button variant="secondary" aria-label={`Restore ${canvas.title}`} aria-describedby={meta} busy={restore.isPending} onClick={() => restore.mutate()}>Restore</Button>
    {restore.error && <p role="alert" className="w-full text-destructive">{restoreProblem(restore.error)}</p>}
  </li>;
}

"use client";
import { appPath, BoardDeletionImpactSchema } from "@stash/schema";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Ellipsis, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { ApiError, call } from "../api-client";
import { BoardTile } from "../BoardTile";
import { Panel, pill, primary } from "../Panel";
import { Popover } from "../Popover";
import { useInvalidateLibrary } from "../queries";
import { showToast } from "../Toast";
import type { BoardCard } from "../types";

const receipt = z.object({ id: z.string().regex(/^bd_[a-f0-9]{32}$/), title: z.string() });
type Receipt = z.infer<typeof receipt>;
const previewSchema = z.object({ impact: BoardDeletionImpactSchema.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/).optional() }) });
type Preview = z.infer<typeof previewSchema>;
export function deleteBoards(boardIds: string[], preview?: Preview) {
  return call(appPath("/api/boards/deletions"), preview ? previewSchema.extend({ undoId: receipt.shape.id }) : previewSchema, {
    method: "POST", body: JSON.stringify(preview ? { boardIds, digest: preview.impact.digest } : { boardIds, preview: true }),
  });
}

function problem(e: unknown) {
  if (e instanceof ApiError) {
    if (e.status === 409) return "The boards changed. Check the details before trying again.";
    if (e.status === 410) return "Already restored.";
    if (e.status === 413) return "Too many saves. Nothing was deleted.";
    if (e.status === 403) return "You don’t have permission to change these boards.";
    if (e.status === 404) return "This board is no longer available.";
  }
  return "Couldn’t reach your boards. Check your connection and try again.";
}

const memory = new Map<string, Receipt[]>();
function read(key: string): Receipt[] {
  if (memory.has(key)) return memory.get(key)!;
  try { return receipt.array().parse(JSON.parse(localStorage.getItem(key) ?? "[]")); } catch { return []; }
}
function write(key: string, entries: Receipt[]) {
  memory.set(key, entries);
  try { localStorage.setItem(key, JSON.stringify(entries)); } catch { /* This tab still has the list. */ }
  window.dispatchEvent(new Event("stash:board-history"));
}

export function useBoardRecovery() {
  const { openActorKey, authorityKey } = useAgentCapabilities();
  const key = JSON.stringify(["stash:board-recovery", appPath("/"), openActorKey ?? authorityKey]);
  const router = useRouter(), invalidate = useInvalidateLibrary();
  const restore = async ({ id, title }: Receipt) => {
    try {
      await call(appPath(`/api/boards/deletions/${id}/undo`), z.object({ restored: z.unknown() }), { method: "POST" });
      invalidate(); router.refresh(); showToast({ message: "Restored " + title });
    } catch (e) {
      showToast({ message: problem(e), tone: "error" });
      if (!(e instanceof ApiError && e.status === 410)) return;
    }
    write(key, read(key).filter(r => r.id !== id));
  };
  const record = (entry: Receipt) => {
    write(key, [entry, ...read(key)]);
    showToast({ message: "Deleted " + entry.title, action: { label: "Undo", run: () => void restore(entry) } });
  };
  return { key, restore, record };
}

export function BoardHistory() {
  const { key, restore } = useBoardRecovery();
  const { authorityKey } = useAgentCapabilities();
  const [rows, set] = useState<Receipt[]>([]), [open, toggle] = useState(false);
  const undo = useMutation({ mutationFn: restore });
  useEffect(() => {
    const refresh = () => set(read(key));
    refresh();
    window.addEventListener("stash:board-history", refresh);
    return () => window.removeEventListener("stash:board-history", refresh);
  }, [key]);
  return <div className="flex flex-wrap gap-2">
    {!authorityKey && <Link className={pill} href="/connect-assistant#activity">Assistant activity</Link>}
    {!!rows.length && <button className={pill} onClick={() => toggle(true)}><Undo2 className="size-4" />Deleted boards</button>}
    {open && <Panel title="Deleted boards" close={() => toggle(false)}>
      {!rows.length && <p>All boards restored.</p>}
      {rows.map(r => <div key={r.id} className="flex items-center justify-between gap-2"><span className="break-words">{r.title}</span><button className={pill} disabled={undo.isPending} onClick={() => undo.mutate(r)}>Undo</button></div>)}
    </Panel>}
  </div>;
}

export function BoardManager({ boards, label }: { boards: BoardCard[]; label: string }) {
  const [ids, set] = useState<string[] | null>(null), [deleting, start] = useState<BoardCard[]>([]);
  const [menu, show] = useState(""), close = useCallback(() => show(""), []);
  const toggle = (id: string) => set(s => s?.includes(id) ? s.filter(x => x !== id) : [...(s ?? []), id]);
  return <>
    <div className="flex flex-wrap items-center gap-2">
      {label === "Your boards" && <BoardHistory />}
      {!!boards.length && <button className={pill} onClick={() => set(ids ? null : [])}>{ids ? "Cancel" : "Select boards"}</button>}
      {!!ids?.length && <button className={primary} onClick={() => start(boards.filter(b => ids.includes(b.id)))}>Delete {ids.length}</button>}
    </div>
    {!boards.length && <p className="text-sm text-muted-foreground">No boards yet. Create one or keep a search as a smart board.</p>}
    <ul aria-label={label} className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
      {boards.map(b => <li key={b.id} className="relative">
        <div inert={!!ids}><BoardTile board={b} /></div>
        {ids ? <button aria-label={`Select ${b.title}`} aria-pressed={ids.includes(b.id)} className="absolute inset-0 flex items-start justify-end rounded-grid p-2 aria-pressed:ring-2 aria-pressed:ring-white" onClick={() => toggle(b.id)}>
          <Check className={ids.includes(b.id) ? "size-8 rounded-full bg-white p-2 text-black" : "size-8 rounded-full bg-gray-900 p-2 text-gray-500"} />
        </button> : <div className="absolute top-1 right-1">
          <button aria-label={`Options for ${b.title}`} aria-expanded={menu === b.id} className="grid size-11 place-items-center rounded-full bg-gray-950/85 text-white" onClick={() => show(menu === b.id ? "" : b.id)}><Ellipsis className="size-5" /></button>
          <Popover label="Board options" open={menu === b.id} onClose={close} className="w-36">
            <button className="min-h-11 w-full" onClick={() => { close(); set([b.id]); }}>Select</button>
            <button className="min-h-11 w-full" onClick={e => { (e.currentTarget.parentElement?.previousElementSibling as HTMLElement)?.focus(); close(); start([b]); }}>Delete board</button>
          </Popover>
        </div>}
      </li>)}
    </ul>
    {!!deleting.length && <DeletePanel boards={deleting} close={() => start([])} done={() => { start([]); set(null); }} />}
  </>;
}

function DeletePanel({ boards, close, done }: { boards: BoardCard[]; close: () => void; done: () => void }) {
  const ids = boards.map(b => b.id), title = boards.map(b => b.title).join(", ");
  const router = useRouter(), invalidate = useInvalidateLibrary(), { record } = useBoardRecovery();
  const preview = useQuery({ queryKey: ["delete-preview", ids], queryFn: () => deleteBoards(ids), gcTime: 0, staleTime: 0, retry: false });
  const remove = useMutation({
    networkMode: "always",
    mutationFn: () => deleteBoards(ids, preview.data!),
    onSuccess: data => {
      if ("undoId" in data && typeof data.undoId === "string") record({ id: data.undoId, title });
      invalidate(); router.refresh(); done();
    },
    onError: () => void preview.refetch(),
  });
  const impact = preview.data?.impact;
  return <Panel title={ids.length === 1 ? "Delete board?" : `Delete ${ids.length} boards?`} busy={remove.isPending} close={close}>
    <p className="break-words">{title}</p>
    {preview.isPaused || remove.isPaused ? <p role="status">Offline. Reconnect to continue.</p> : preview.isFetching ? <p role="status">Checking boards…</p>
      : preview.isError ? <p role="alert">{problem(preview.error)} <button className={pill} onClick={() => void preview.refetch()}>Retry</button></p>
      : impact && <p>{impact.boardIds.length} {impact.boardIds.length === 1 ? "board" : "boards"}{impact.subBoards ? `, including ${impact.subBoards} nested` : ""} and {impact.removedSaves} {impact.removedSaves === 1 ? "save" : "saves"} will go. {impact.keptItems === 1 ? "The item stays" : impact.keptItems ? `All ${impact.keptItems} items stay` : "Items stay"} in your library.</p>}
    {remove.error && <p role="alert">{problem(remove.error)}</p>}
    <div className="flex justify-end gap-2"><button data-autofocus className={pill} disabled={remove.isPending} onClick={close}>Cancel</button>
      <button className={primary} disabled={!preview.isSuccess || preview.isFetching || remove.isPending || preview.isPaused} onClick={() => remove.mutate()}>{remove.isPending ? "Deleting…" : "Delete"}</button></div>
  </Panel>;
}

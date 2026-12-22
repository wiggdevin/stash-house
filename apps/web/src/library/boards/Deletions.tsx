"use client";
import { appPath, BoardDeletionImpactSchema } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Circle, Ellipsis, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { api, ApiError, call } from "../api-client";
import { BoardTile } from "../BoardTile";
import { Panel, pill } from "../Panel";
import { Popover } from "../Popover";
import { useInvalidateLibrary } from "../queries";
import { showToast } from "../Toast";
import type { BoardCard } from "../types";

export const destructive = "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full bg-destructive px-4 text-sm font-medium text-[rgb(var(--base-black))] disabled:opacity-50";
const receipt = z.object({ id: z.string().regex(/^bd_[a-f0-9]{32}$/), title: z.string(), reason: z.string().optional() });
type Receipt = z.infer<typeof receipt>;
const previewSchema = z.object({ impact: BoardDeletionImpactSchema });
const deletedSchema = z.object({ undoId: receipt.shape.id });
const deletionPath = () => appPath("/api/boards/deletions");

function problem(e: unknown) {
  if (e instanceof ApiError) {
    if (e.status === 409 && e.code === "conflict") {
      const result = z.object({ conflicts: z.array(z.object({ code: z.string(), message: z.string() })) }).safeParse(e.body);
      const replaced = result.data?.conflicts.some(c => c.code === "dependency_missing" && c.message.includes("deleted and made again"));
      return replaced ? "An item was re-created since this deletion. The boards can’t be restored safely."
        : "A board or item changed since this deletion. The boards can’t be restored safely.";
    }
    if (e.status === 409) return "The boards changed. Check the details before trying again.";
    if (e.status === 410) return "Already restored.";
    if (e.status === 413) return "This selection is too large to delete safely in one go. Nothing was deleted.";
    if (e.status === 403) return "You don’t have permission to change these boards.";
    if (e.status === 404) return "This board is no longer available.";
  }
  return "Couldn’t reach your boards. Check your connection and try again.";
}

// Changes that could not be stored (storage full or off). They are kept as changes, not as a copy of the list, and made
// again on whatever storage holds now, so what another tab records meanwhile is neither hidden nor overwritten.
type Change = (entries: Receipt[]) => Receipt[];
const unsaved = new Map<string, Change[]>();
function read(key: string): Receipt[] {
  let stored: Receipt[] = [];
  try { stored = receipt.array().parse(JSON.parse(localStorage.getItem(key) ?? "[]")); } catch { /* none readable */ }
  return (unsaved.get(key) ?? []).reduce((entries, change) => change(entries), stored);
}
function write(key: string, change: Change) {
  const entries = change(read(key));
  try { localStorage.setItem(key, JSON.stringify(entries)); unsaved.delete(key); }
  catch { unsaved.set(key, [...(unsaved.get(key) ?? []), change]); }
  window.dispatchEvent(new Event("stash:board-history"));
}

export function useBoardRecovery() {
  const { openActorKey, authorityKey } = useAgentCapabilities();
  const key = JSON.stringify(["stash:board-recovery", appPath("/"), openActorKey ?? authorityKey]);
  const router = useRouter(), invalidate = useInvalidateLibrary();
  const dismiss = (id: string) => write(key, entries => entries.filter(r => r.id !== id));
  const restore = async ({ id, title }: Receipt, inHistory = false) => {
    try {
      await api.undoBoardDeletion(id);
      invalidate(); router.refresh(); showToast({ message: "Restored " + title });
    } catch (e) {
      const gone = e instanceof ApiError && [404, 410].includes(e.status);
      if (gone || !inHistory) showToast({ message: problem(e), tone: "error" });
      if (!gone) {
        write(key, entries => entries.map(r => r.id === id ? { ...r, reason: problem(e) } : r));
        return;
      }
    }
    dismiss(id);
  };
  const record = (entry: Receipt) => {
    write(key, entries => [entry, ...entries.filter(r => r.id !== entry.id)]);
    showToast({ message: "Deleted " + entry.title, action: { label: "Undo", run: () => void restore(entry) } });
  };
  return { key, restore, record, dismiss };
}

export function BoardHistory({ activity = true }: { activity?: boolean }) {
  const { key, restore, dismiss } = useBoardRecovery();
  const { authorityKey } = useAgentCapabilities();
  const [rows, set] = useState<Receipt[]>([]), [open, toggle] = useState(false);
  const undo = useMutation({ mutationFn: (entry: Receipt) => restore(entry, true) });
  useEffect(() => {
    const refresh = () => set(read(key));
    refresh();
    window.addEventListener("stash:board-history", refresh);
    const sync = (e: StorageEvent) => { if (e.key === key || e.key === null) refresh(); };
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("stash:board-history", refresh);
    };
  }, [key]);
  return <div className="flex flex-wrap gap-2">
    {activity && !authorityKey && <Link className={pill} href="/connect-assistant#activity">Assistant activity</Link>}
    {!!rows.length && <button className={pill} onClick={() => toggle(true)}><Undo2 className="size-4" />Deleted boards</button>}
    {open && <Panel title="Deleted boards" close={() => toggle(false)}>
      {!rows.length && <p>No deleted boards left.</p>}
      {rows.map(r => <div key={r.id} className="flex flex-wrap items-center justify-end gap-2">
        <div className={r.reason ? "w-full break-words" : "min-w-0 flex-1 break-words"}>{r.title}
          {r.reason && <p role="status" className="mt-1 text-sm">{r.reason} Dismissing removes this entry from the list.</p>}
        </div>
        {r.reason && <button aria-label={`Dismiss ${r.title}`} className={pill} onClick={() => dismiss(r.id)}>Dismiss</button>}
        <button className={pill} disabled={undo.isPending} onClick={() => undo.mutate(r)}>Undo</button></div>)}
    </Panel>}
  </div>;
}

export function BoardManager({ boards, label, canDelete, activity }: { boards: BoardCard[]; label: string; canDelete?: boolean; activity?: boolean }) {
  const { authorityKey } = useAgentCapabilities();
  const allowed = canDelete ?? !authorityKey;
  const [ids, set] = useState<string[] | null>(null), [deleting, start] = useState<BoardCard[]>([]);
  const [menu, show] = useState(""), close = useCallback(() => show(""), []);
  const toggle = (id: string) => set(s => s?.includes(id) ? s.filter(x => x !== id) : [...(s ?? []), id]);
  return <>
    <div className="flex flex-wrap items-center gap-2">
      {allowed && label === "Your boards" && <BoardHistory activity={activity} />}
      {allowed && !!boards.length && <button className={pill} onClick={() => set(ids ? null : [])}>{ids ? "Cancel" : "Select boards"}</button>}
      {allowed && !!ids?.length && <button className={destructive} onClick={() => start(boards.filter(b => ids.includes(b.id)))}>Delete {ids.length}</button>}
    </div>
    {!boards.length && <p className="text-sm text-muted-foreground">No boards yet. Create one or keep a search as a smart board.</p>}
    <ul aria-label={label} className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
      {boards.map(b => <li key={b.id} className="relative">
        <div inert={allowed && !!ids}><BoardTile board={b} /></div>
        {!allowed ? null : ids ? <button aria-label={`Select ${b.title}`} aria-pressed={ids.includes(b.id)} className="absolute inset-x-0 top-0 flex aspect-[4/3] w-full items-start justify-end rounded-grid p-2 aria-pressed:ring-2 aria-pressed:ring-white aria-pressed:ring-offset-2 aria-pressed:ring-offset-page" onClick={() => toggle(b.id)}>
          {ids.includes(b.id) ? <Check className="size-8 rounded-full bg-white p-2 text-black" /> : <Circle className="size-8 rounded-full bg-gray-900 p-1 text-gray-400" />}
        </button> : <div className="absolute top-1 right-1">
          <button aria-label={`Options for ${b.title}`} aria-expanded={menu === b.id} className="grid size-11 place-items-center rounded-full bg-gray-950/85 text-white" onClick={() => show(menu === b.id ? "" : b.id)}><Ellipsis className="size-5" /></button>
          <Popover label="Board options" open={menu === b.id} onClose={close} className="w-36">
            <button className="min-h-11 w-full" onClick={() => { close(); set([b.id]); }}>Select</button>
            <button className="min-h-11 w-full" onClick={e => { (e.currentTarget.parentElement?.previousElementSibling as HTMLElement)?.focus(); close(); start([b]); }}>Delete board</button>
          </Popover>
        </div>}
      </li>)}
    </ul>
    {allowed && !!deleting.length && <DeletePanel boards={deleting} close={() => start([])} done={() => { start([]); set(null); }} />}
  </>;
}

export function DeletePanel({ boards, close, done }: { boards: Pick<BoardCard, "id" | "title">[]; close: () => void; done: () => void }) {
  const ids = boards.map(b => b.id), title = boards.map(b => b.title).join(", ");
  const router = useRouter(), invalidate = useInvalidateLibrary(), { record } = useBoardRecovery();
  const client = useQueryClient(), queryKey = ["delete-preview", ids];
  const preview = useQuery({
    queryKey, gcTime: 0, staleTime: 0, retry: false,
    queryFn: ({ signal }) => call(deletionPath(), previewSchema, {
      method: "POST", body: JSON.stringify({ boardIds: ids, preview: true }), signal,
    }),
  });
  const remove = useMutation({
    networkMode: "always",
    mutationFn: (digest: string) => call(deletionPath(), deletedSchema, {
      method: "POST", body: JSON.stringify({ boardIds: ids, digest }),
    }),
    onSuccess: data => {
      record({ id: data.undoId, title });
      invalidate(); router.refresh(); done();
    },
    onError: e => {
      if (!(e instanceof ApiError && e.code === "changed")) return;
      const changed = previewSchema.safeParse(e.body);
      if (changed.success) client.setQueryData(queryKey, changed.data);
      else void preview.refetch();
    },
  });
  const error = remove.error ?? preview.error;
  const blocked = error instanceof ApiError && [403, 404, 413].includes(error.status);
  const impact = preview.data?.impact;
  return <Panel title={ids.length === 1 ? "Delete board?" : `Delete ${ids.length} boards?`} busy={remove.isPending} close={close}>
    <p className="break-words">{title}</p>
    {blocked ? <p role="alert">{problem(error)}</p> : preview.isPaused || remove.isPaused ? <p role="status">Offline. Reconnect to continue.</p> : preview.isFetching ? <p role="status">Checking boards…</p>
      : preview.isError ? <p role="alert">{problem(preview.error)} <button className={pill} onClick={() => void preview.refetch()}>Retry</button></p>
      : impact && <div className="space-y-1">
        <p>{impact.boardIds.length} {impact.boardIds.length === 1 ? "board" : "boards"} will be deleted{impact.subBoards ? `, including ${impact.subBoards} nested` : ""}.</p>
        <p>{impact.keptItems === 1 ? "The item stays" : impact.keptItems ? `All ${impact.keptItems} items stay` : "Items stay"} in your library and on other boards.</p>
        {!!impact.removedSaves && <p className="text-muted-foreground">{impact.removedSaves} {impact.removedSaves === 1 ? "save" : "saves"} on these boards.</p>}
      </div>}
    {!blocked && remove.error && <p data-testid="board-action-error" role="alert">{problem(remove.error)}</p>}
    <div className="flex justify-end gap-2"><button data-testid="board-delete-cancel" data-autofocus className={pill} disabled={remove.isPending} onClick={close}>Cancel</button>
      {!blocked && <button data-testid="board-delete-confirm" className={destructive} disabled={!preview.isSuccess || preview.isFetching || remove.isPending || preview.isPaused} onClick={() => impact && remove.mutate(impact.digest)}>{remove.isPending ? "Deleting…" : "Delete"}</button>}</div>
  </Panel>;
}

"use client";
import { appPath, BoardDeletionImpactSchema } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, Circle, Ellipsis, ListChecks, ListFilter, Trash2, Undo2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { z } from "zod";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { Button, IconButton, Row } from "@/ui";
import { api, ApiError, call } from "../api-client";
import { NewBoardForm } from "../BoardActions";
import { BoardTile } from "../BoardTile";
import { Panel } from "../Panel";
import { Popover } from "../Popover";
import { useInvalidateLibrary } from "../queries";
import { showToast } from "../Toast";
import type { BoardCard } from "../types";
import { SmartRule } from "./Smart";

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

// Pass onOpen to list this as a menu row. It runs before the panel opens.
export function BoardHistory({ onOpen }: { onOpen?: () => void }) {
  const { key, restore, dismiss } = useBoardRecovery();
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
  const show = () => { onOpen?.(); toggle(true); };
  return <>
    {!!rows.length && (onOpen ? <Row aria-haspopup="dialog" onClick={show}><Undo2 aria-hidden className="size-4" />Deleted boards</Row>
      : <Button variant="secondary" icon={Undo2} onClick={show}>Deleted boards</Button>)}
    {open && <Panel title="Deleted boards" close={() => toggle(false)}>
      {!rows.length && <p className="text-muted-foreground">No deleted boards left.</p>}
      {rows.map(r => <div key={r.id} className="flex flex-wrap items-center justify-end gap-float">
        <div className={r.reason ? "w-full break-words" : "min-w-0 flex-1 break-words"}>{r.title}
          {r.reason && <p role="status" className="mt-1 text-sm text-muted-foreground">{r.reason} Dismissing removes this entry from the list.</p>}
        </div>
        {r.reason && <Button variant="quiet" aria-label={`Dismiss ${r.title}`} onClick={() => dismiss(r.id)}>Dismiss</Button>}
        <Button variant="secondary" disabled={undo.isPending} onClick={() => undo.mutate(r)}>Undo</Button></div>)}
    </Panel>}
  </>;
}

const HEADER = "";
export function BoardManager({ boards, label, canDelete, activity = true, heading }: { boards: BoardCard[]; label: string; canDelete?: boolean; activity?: boolean; heading?: ReactNode }) {
  const { authorityKey } = useAgentCapabilities();
  const allowed = canDelete ?? !authorityKey, main = label === "Your boards";
  const [ids, set] = useState<string[] | null>(null), [deleting, start] = useState<BoardCard[]>([]), [smart, rule] = useState(false);
  const [menu, show] = useState<string | null>(null), opener = useRef<HTMLElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => { opener.current?.focus({ preventScroll: true }); show(null); }, []);
  const open = (id: string) => (e: MouseEvent<HTMLElement>) => { opener.current = e.currentTarget; if (menu === id) close(); else show(id); };
  const stop = () => { flushSync(() => { start([]); set(null); }); trigger.current?.focus({ preventScroll: true }); };
  const toggle = (id: string) => set(s => s?.includes(id) ? s.filter(x => x !== id) : [...(s ?? []), id]);
  const selecting = allowed && !!ids, selectable = allowed && !!boards.length;
  return <>
    <div className="flex min-h-11 flex-wrap items-center gap-x-float gap-y-stack">
      <div className="mr-auto min-w-0">{heading}</div>
      {main && <NewBoardForm className={cn("w-full max-sm:order-last sm:w-80", selecting && "hidden")} />}
      {selecting ? <>
        <Button variant="danger" disabled={!ids.length} onClick={() => start(boards.filter(b => ids.includes(b.id)))}>{ids.length ? `Delete ${ids.length}` : "Delete"}</Button>
        <Button variant="quiet" onClick={stop}>Cancel</Button>
      </> : main ? (
        <div className="relative">
          <IconButton ref={trigger} size="md" label="More" icon={Ellipsis} aria-haspopup="dialog" aria-expanded={menu === HEADER} onClick={open(HEADER)} />
          {/* Mounted while closed so the panels its rows open stay alive. */}
          <Popover keepMounted open={menu === HEADER} onClose={close} label="Boards menu" className="w-56 border-0 bg-raised">
            <Row aria-haspopup="dialog" onClick={() => { close(); rule(true); }}><ListFilter aria-hidden className="size-4" />Smart board</Row>
            {selectable && <Row onClick={() => { close(); set([]); }}><ListChecks aria-hidden className="size-4" />Select boards</Row>}
            {allowed && <BoardHistory onOpen={close} />}
            {allowed && activity && !authorityKey && <Row asChild><Link href="/connect-assistant#activity"><Bot aria-hidden className="size-4" />Assistant activity</Link></Row>}
          </Popover>
        </div>
      ) : selectable && <Button ref={trigger} variant="quiet" size="sm" onClick={() => set([])}>Select boards</Button>}
    </div>
    <SmartRule open={smart} close={() => rule(false)} />
    {!boards.length && <p className="text-sm2 text-muted-foreground">No boards yet.</p>}
    <ul aria-label={label} className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
      {boards.map((b, i) => <li key={b.id} className="group relative">
        <div inert={selecting}><BoardTile board={b} eager={i < 6} /></div>
        {!allowed ? null : ids ? <Row aria-label={`Select ${b.title}`} aria-pressed={ids.includes(b.id)} autoFocus={ids.length ? ids[0] === b.id : !i}
          className="absolute inset-x-0 top-0 aspect-[4/3] items-start justify-end rounded-grid p-2 aria-pressed:bg-transparent aria-pressed:ring-2 aria-pressed:ring-white aria-pressed:ring-offset-2 aria-pressed:ring-offset-page" onClick={() => toggle(b.id)}>
          {ids.includes(b.id) ? <Check aria-hidden className="size-8 rounded-control bg-white p-2 text-black" /> : <Circle aria-hidden className="size-8 rounded-control bg-gray-900 p-1 text-gray-400" />}
        </Row> : <div className={cn("absolute top-1 right-1", menu !== b.id && "ui-card-actions")}>
          <IconButton variant="secondary" label={`Options for ${b.title}`} icon={Ellipsis} aria-haspopup="dialog" aria-expanded={menu === b.id} onClick={open(b.id)} />
          <Popover label="Board options" open={menu === b.id} onClose={close} className="w-40 border-0 bg-raised">
            <Row onClick={() => { close(); set([b.id]); }}><ListChecks aria-hidden className="size-4" />Select</Row>
            <Row className="text-destructive" aria-haspopup="dialog" onClick={() => { close(); start([b]); }}><Trash2 aria-hidden className="size-4" />Delete board</Row>
          </Popover>
        </div>}
      </li>)}
    </ul>
    {allowed && !!deleting.length && <DeletePanel boards={deleting} close={() => start([])} done={stop} />}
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
    {blocked ? <p role="alert" className="text-destructive">{problem(error)}</p> : preview.isPaused || remove.isPaused ? <p role="status">Offline. Reconnect to continue.</p> : preview.isFetching ? <p role="status">Checking boards…</p>
      : preview.isError ? <div role="alert" className="grid justify-items-start gap-stack text-destructive">{problem(preview.error)}<Button variant="secondary" onClick={() => void preview.refetch()}>Retry</Button></div>
      : impact && <div className="space-y-1">
        <p>{impact.boardIds.length} {impact.boardIds.length === 1 ? "board" : "boards"} will be deleted{impact.subBoards ? `, including ${impact.subBoards} nested` : ""}.</p>
        <p>{impact.keptItems === 1 ? "The item stays" : impact.keptItems ? `All ${impact.keptItems} items stay` : "Items stay"} in your library and on other boards.</p>
        {!!impact.removedSaves && <p className="text-muted-foreground">{impact.removedSaves} {impact.removedSaves === 1 ? "save" : "saves"} on these boards.</p>}
      </div>}
    {!blocked && remove.error && <p data-testid="board-action-error" role="alert" className="text-destructive">{problem(remove.error)}</p>}
    <div className="flex justify-end gap-float"><Button variant="quiet" data-testid="board-delete-cancel" data-autofocus disabled={remove.isPending} onClick={close}>Cancel</Button>
      {!blocked && <Button variant="danger" data-testid="board-delete-confirm" disabled={!preview.isSuccess || preview.isFetching || remove.isPending || preview.isPaused} onClick={() => impact && remove.mutate(impact.digest)}>{remove.isPending ? "Deleting…" : "Delete"}</Button>}</div>
  </Panel>;
}

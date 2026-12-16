"use client";

import { MADE_BOARD_ID, type ItemSummary, type Save } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { refreshSaved } from "@/agent-ui/thread/saved";
import { cn } from "@/lib/cn";
import { api, ApiError, keys } from "../api-client";
import { useFocusTrap } from "../focus-trap";
import { useHotkey, useHotkeyScope } from "../hotkeys";
import { useInvalidateLibrary } from "../queries";
import { clearSelection } from "../stores";
import { showToast } from "../Toast";
import type { SourceBoard } from "./board-saves";

export type Batch = { action: "move" | "copy" | "remove" | "delete"; saves: readonly Save[] };
const button = "min-h-11 rounded-full px-4 font-medium hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";
const numberOf = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function SaveDialogFrame({ title, children, close, busy }: {
  title: string; children: ReactNode; close: () => void; busy?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  useHotkeyScope("board-saves", { blocking: true });
  useHotkey("escape", close, "board-saves", !busy);

  return createPortal(
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3" onClick={() => !busy && close()}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="board-save-title" aria-busy={busy}
        className="max-h-[90dvh] w-full min-w-0 max-w-sm animate-chip-in overflow-y-auto overscroll-contain rounded-[20px] border border-white/[.06] bg-gray-950 p-5 text-sm text-gray-300 shadow-2xl outline-none [overflow-wrap:anywhere]"
        onClick={(e) => e.stopPropagation()}>
        <h2 id="board-save-title" className="mb-3 text-xl font-medium text-white">{title}</h2>
        {children}
        <button type="button" disabled={busy} className={cn(button, "mt-2 w-full text-white")} onClick={close}>Cancel</button>
      </div>
    </div>,
    document.body,
  );
}

// Start the POST from the user's click. React can replay mount effects, even on a newly opened dialog.
export function useDeletePreview(board: SourceBoard, items: ItemSummary[]) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.previewDelete>> | Error | null>(null);
  const sequence = useRef(0);
  function reset() {
    sequence.current++;
    setResult(null);
  }
  async function load(saves: readonly Save[]) {
    const request = ++sequence.current;
    setResult(null);
    try {
      const whole = new Set(saves.filter((s) => s.part === null).map((s) => s.itemId));
      const possible = items.filter((i) => i.origin !== "library" && whole.has(i.id)).length;
      const impact = await api.previewDelete({ boardId: board.id, saveIds: saves.map((s) => s.id) });
      const source = impact.boards.find((b) => b.id === board.id);
      if (impact.eligible > possible || impact.eligible + impact.skipped !== new Set(saves.map((s) => s.itemId)).size ||
          (source?.count ?? 0) < impact.eligible) {
        throw new Error("Inconsistent delete preview.");
      }
      if (sequence.current === request) setResult(impact);
    } catch (error) {
      if (sequence.current === request) setResult(error instanceof Error ? error : new Error("Could not preview deletion."));
    }
  }
  return { result, load, reset };
}

export function BatchDialog({ board, batch: { action, saves }, preview, refresh, close }: {
  board: SourceBoard;
  batch: Batch;
  preview: ReturnType<typeof useDeletePreview>;
  refresh: () => void;
  close: () => void;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const invalidate = useInvalidateLibrary();
  const input = { boardId: board.id, saveIds: saves.map((s) => s.id) };
  const transfer = action === "move" || action === "copy";
  const boards = useQuery({
    queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), enabled: transfer, retry: false,
  });
  const destinations = boards.data?.filter((b) => b.origin === "user" && b.id !== board.id && b.id !== MADE_BOARD_ID);
  // Mutation observers notify on a later tick. Lock on the click so a double tap cannot submit twice.
  const [writing, setWriting] = useState(false);
  const impact = preview.result instanceof Error ? null : preview.result;
  const write = useMutation({
    mutationFn: async (destinationId?: string) => {
      if (action === "delete") {
        if (!impact?.eligible) throw new Error("Refresh the preview first.");
        const result = await api.deleteEverywhere({ ...input, confirmation: impact.confirmation });
        return `Deleted ${numberOf(result.deleted, "item")} and removed ${numberOf(result.removedSaves, "save")}.`;
      }
      if (action === "remove") {
        const result = await api.changeSaves({ ...input, action });
        return `Removed ${numberOf(result.changed, "save")} from ${board.title}.`;
      }
      const target = destinations?.find((b) => b.id === destinationId);
      if (!target) throw new Error("Choose another board.");
      const result = await api.changeSaves({ ...input, action, destinationId: target.id });
      const existing = result.existing ? ` ${result.existing} already there.` : "";
      return `${action === "move" ? "Moved" : "Copied"} ${numberOf(result.changed, "save")} to ${target.title}.${existing}`;
    },
    onSuccess: () => {
      invalidate();
      void qc.invalidateQueries({ queryKey: ["item"] });
      void qc.invalidateQueries({ queryKey: ["facets"] });
      void refreshSaved(saves.map((s) => s.itemId));
      router.refresh();
    },
  });
  const busy = writing || (action === "delete" && preview.result === null);
  const error = write.error ?? (preview.result instanceof Error ? preview.result : transfer ? boards.error : null);
  // A refused transfer is safe to retry. A connection failure may have happened after the commit.
  const retryTransfer = transfer && !boards.error && write.error instanceof ApiError &&
    write.error.status >= 400 && write.error.status < 500;
  const blocked = busy || (!!error && !retryTransfer);
  const count = numberOf(saves.length, "save");
  const title = action === "delete"
    ? !error && impact?.eligible ? `Delete ${numberOf(impact.eligible, "item")} everywhere?` : "Delete everywhere"
    : action === "remove" ? `Remove ${count} from ${board.title}?`
    : `${action === "move" ? "Move" : "Copy"} ${count} to…`;

  function submit(destination?: string) {
    if (blocked) return;
    // Per-call callbacks only run while this board's dialog is still mounted.
    setWriting(true);
    write.mutate(destination, {
      onError: () => setWriting(false),
      onSuccess: (message) => {
        showToast({ message });
        close();
        clearSelection();
      },
    });
  }

  return (
    <SaveDialogFrame title={title} busy={writing} close={close}>
      {transfer ? (
        <>
          <p>{action === "move" ? `Remove from ${board.title} after saving.` : `Keep the saves on ${board.title} too.`} Existing saves won’t be duplicated.</p>
          {boards.isPending ? <p role="status">Loading boards…</p> : null}
          {!error && destinations?.length === 0 ? <p className="mt-3">No other writable boards.</p> : null}
          <ul className="mt-3 max-h-72 overflow-y-auto" aria-label="Destination boards">
            {destinations?.map((b) => {
              const parent = boards.data?.find((p) => p.id === b.parentId);
              return (
                <li key={b.id}>
                  <button type="button" className="min-h-11 w-full rounded-lg px-3 text-left text-white hover:bg-gray-900 disabled:opacity-40"
                    disabled={blocked} onClick={() => submit(b.id)}>
                    {parent ? <span className="text-muted-foreground">{parent.title} / </span> : null}{b.title}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : action === "remove" ? (
        <>
          <p>The items stay in your library and on every other board.</p>
          {saves.length === 1 && saves[0]?.part ? <p className="mt-2">Only the saved part “{saves[0].part}” will be removed.</p> : null}
          <button type="button" disabled={busy || !!error} onClick={() => submit()} className={cn(button, "mt-4 w-full bg-white text-black hover:bg-gray-200")}>Remove</button>
        </>
      ) : impact && !error ? (
        <>
          {impact.eligible ? (
            <>
              <p>This permanently deletes the items from your library and removes all their saves, including parts, from {numberOf(impact.boards.length, "board")}.</p>
              <ul aria-label="Affected boards" tabIndex={0} className="my-3 max-h-60 overflow-y-auto">
                {impact.boards.map((b) => (
                  <li key={b.id} className="flex justify-between gap-3 border-b border-white/[.06] py-2 text-white">
                    <span>{b.title}</span><span className="shrink-0 tabular-nums">{numberOf(b.count, "save")}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : <p>Nothing in this selection can be deleted.</p>}
          <p>{impact.skipped} skipped. Library originals and items selected only by part stay in your library.</p>
          <button type="button" disabled={!impact.eligible || busy} onClick={() => submit()}
            className={cn(button, "mt-4 w-full bg-destructive text-black hover:bg-rose-400")}>Delete everywhere</button>
        </>
      ) : null}
      {busy ? <p role="status" className="mt-2">{writing ? "Working…" : "Checking affected boards…"}</p> : null}
      {error ? (
        <>
          <p role="alert" className="mt-3 text-rose-300">{error instanceof ApiError ? error.message
            : transfer && boards.error ? "Could not load boards."
            : preview.result instanceof Error ? "Could not check what would be deleted."
            : "Could not verify the result. Refresh the board before trying again."}</p>
          {transfer && boards.error ? (
            <button type="button" className={button} disabled={boards.isFetching} onClick={() => void boards.refetch()}>Try again</button>
          ) : null}
          {action === "delete" ? (
            <button type="button" className={button} disabled={busy} onClick={() => { write.reset(); void preview.load(saves); }}>Refresh preview</button>
          ) : null}
          <button type="button" className={button} disabled={busy} onClick={refresh}>Refresh board</button>
        </>
      ) : null}
    </SaveDialogFrame>
  );
}

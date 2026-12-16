"use client";

import { BATCH_SAVES_MAX, type ItemSummary, type Save } from "@stash/schema";
import { SquareMousePointer } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { SetupAction } from "@/agent-ui/setup/SetupAction";
import { cn } from "@/lib/cn";
import { useInvalidateLibrary } from "../queries";
import { SaveButton } from "../SaveToBoard";
import { clearSelection, toggleSelectMode, useSelection } from "../stores";
import { BoardSelectionContext, selectSaves, useBoardSaves, type SourceBoard } from "./board-saves";
import { BatchDialog, SaveDialogFrame, useDeletePreview, type Batch } from "./BatchDialog";

const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-3 font-medium hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";
const actions = [["move", "Move"], ["copy", "Copy"], ["remove", "Remove"], ["delete", "Delete…"]] as const;

export function BoardSelection({ board, items, partial, children }: {
  board: SourceBoard;
  items: ItemSummary[];
  partial: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const invalidate = useInvalidateLibrary();
  const sel = useSelection();
  const selected = sel.saves ?? [];
  const preview = useDeletePreview(board, items);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [picker, setPicker] = useState<ItemSummary | null>(null);
  const query = useBoardSaves(board.id, sel.active);
  const byItem = useMemo(() => {
    const map = new Map<string, Save[]>();
    for (const save of query.data ?? []) {
      const list = map.get(save.itemId) ?? [];
      list.push(save);
      map.set(save.itemId, list);
    }
    return map;
  }, [query.data]);
  const loaded = useMemo(() => items.flatMap((item) => byItem.get(item.id) ?? []), [items, byItem]);
  const selectedIds = new Set(selected.map((s) => s.id));
  const current = useMemo(() => new Map(loaded.map((s) => [s.id, s])), [loaded]);
  const stale = items.some((item) => !byItem.has(item.id)) || selected.some((save) => {
    const entry = current.get(save.id);
    return entry?.itemId !== save.itemId || entry.part !== save.part || entry.boardId !== save.boardId;
  });
  const ready = !query.isFetching && !query.isError && !stale;
  const all = loaded.length > 0 && selected.length === loaded.length;
  const scope = partial || loaded.length !== query.data?.length ? "loaded" : "all";
  const overLimit = selected.length > BATCH_SAVES_MAX;

  function openBatch(action: Batch["action"], saves: readonly Save[]) {
    if (batch) return;
    if (action === "delete") void preview.load(saves);
    setBatch({ action, saves });
  }

  function closeBatch() {
    preview.reset();
    setBatch(null);
  }

  function refresh() {
    closeBatch();
    if (sel.active) selectSaves([]);
    invalidate();
    router.refresh();
  }

  function choose(item: ItemSummary) {
    if (!ready || batch) return;
    const entries = byItem.get(item.id);
    if (!entries?.length) return;
    if (entries.length > 1) setPicker(item);
    else selectSaves(sel.ids.includes(item.id) ? selected.filter((s) => s.itemId !== item.id) : [...selected, entries[0]!]);
  }

  const controls = (
    <>
      {sel.active && ready ? (
        <button type="button" disabled={!loaded.length} className={cn(button, "text-sm text-white")} onClick={() => selectSaves(all ? [] : loaded)}>
          {all ? "Clear all" : `Select ${scope} ${loaded.length}`}
        </button>
      ) : null}
      <button type="button" aria-pressed={sel.active} aria-keyshortcuts="M" onClick={toggleSelectMode}
        className={cn(button, "bg-gray-900 text-sm text-white aria-pressed:bg-white aria-pressed:text-black")}>
        <SquareMousePointer aria-hidden className="size-4" />{sel.active ? "Done" : "Select"}
      </button>
    </>
  );

  return (
    <BoardSelectionContext.Provider value={{
      source: { ...board, remove: (save) => openBatch("remove", [save]) },
      controls, byItem, selectedIds, choose,
    }}>
      {children}
      {sel.active ? (
        <div className="pb-56 sm:pb-36 lg:pb-20">
          <div data-testid="selection-bar" role="group" aria-label="Board selection"
            className="fixed bottom-4 left-1/2 z-40 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-[28px] border border-white/[.06] bg-gray-950 p-1.5 text-sm text-white shadow-2xl sm:bottom-6 [&_button]:min-h-11">
            {query.isFetching ? <span role="status" className="px-3">Loading saves…</span> : !ready ? (
              <>
                <span role="alert" className="px-3">{query.isError ? "Could not load saves." : "The board changed."}</span>
                <button className={button} onClick={refresh}>Refresh board</button>
              </>
            ) : (
              <>
                <span aria-live="polite" className="px-3 tabular-nums">{selected.length} selected</span>
                {overLimit ? <span role="alert">Choose up to {BATCH_SAVES_MAX} saves at a time.</span> : null}
                {selected.length ? (
                  <>
                    <div className="flex flex-wrap justify-center">
                      {actions.map(([action, label]) => (
                        <button type="button" key={action} className={cn(button, action === "delete" && "text-rose-300")}
                          aria-label={action === "delete" ? "Delete everywhere" : label}
                          disabled={overLimit} aria-disabled={overLimit || !!batch} onClick={() => openBatch(action, selected)}>
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex gap-1 max-sm:[&>div]:static">
                      <SelectionAgentActions itemIds={sel.ids} />
                    </div>
                    {!overLimit && <SetupAction picks={selected.map(({ id, itemId, part }) => ({ itemId, part, sourceSaveId: id }))} />}
                    {!overLimit ? <SaveButton itemIds={[...sel.ids]} wholeItems={selected.some((s) => !!s.part)} onDone={clearSelection} /> : null}
                  </>
                ) : null}
              </>
            )}
            <button type="button" data-testid="selection-cancel" onClick={clearSelection} className={cn(button, "text-muted-foreground hover:text-white")}>Cancel</button>
          </div>
        </div>
      ) : null}
      {picker ? (
        <EntryPicker item={picker} entries={byItem.get(picker.id) ?? []} selected={selected} close={() => setPicker(null)} />
      ) : null}
      {batch ? (
        <BatchDialog board={board} batch={batch} preview={preview} refresh={refresh} close={closeBatch} />
      ) : null}
    </BoardSelectionContext.Provider>
  );
}

function EntryPicker({ item, entries, selected, close }: {
  item: ItemSummary; entries: Save[]; selected: readonly Save[]; close: () => void;
}) {
  const [checked, setChecked] = useState(() => new Set(selected.map((s) => s.id)));
  function apply() {
    selectSaves([...selected.filter((s) => s.itemId !== item.id), ...entries.filter((s) => checked.has(s.id))]);
    close();
  }
  return (
    <SaveDialogFrame title={`Choose saves for ${item.title || item.id}`} close={close}>
      {entries.map((entry) => (
        <label key={entry.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 hover:bg-gray-900">
          <input type="checkbox" className="size-4 shrink-0 accent-brand" checked={checked.has(entry.id)}
            onChange={(e) => {
              const next = new Set(checked);
              if (e.target.checked) next.add(entry.id);
              else next.delete(entry.id);
              setChecked(next);
            }} />
          {entry.part || "Whole item"}
        </label>
      ))}
      <button type="button" className={cn(button, "mt-3 w-full bg-white text-black hover:bg-gray-200")} onClick={apply}>Apply selection</button>
    </SaveDialogFrame>
  );
}

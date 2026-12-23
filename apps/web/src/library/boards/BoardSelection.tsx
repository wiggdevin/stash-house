"use client";
import { BATCH_SAVES_MAX, type ItemSummary, type Save } from "@stash/schema";
import { SquareMousePointer } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { SetupAction } from "@/agent-ui/setup/SetupAction";
import { cn } from "@/lib/cn";
import { useInvalidateLibrary } from "../queries";
import { SelectionCanvas } from "../SelectionCanvas";
import { SaveButton } from "../SaveToBoard";
import { clearSelection, toggleSelectMode, useSelection } from "../stores";
import { BatchDialog, SaveDialogFrame, useDeletePreview, type Batch } from "./BatchDialog";
import { BoardSelectionContext, selectSaves, useBoardSaves, type SourceBoard } from "./board-saves";

const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-3 font-medium hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";
const actions = [["move", "Move"], ["copy", "Copy"], ["remove", "Remove"], ["delete", "Delete…"]] as const;

export function BoardSelection({ board, items, partial, children }: { board: SourceBoard; items: ItemSummary[]; partial: boolean; children: ReactNode }) {
  const router = useRouter(), invalidate = useInvalidateLibrary(), sel = useSelection(), selected = sel.saves ?? [];
  const preview = useDeletePreview(board, items);
  const [batch, setBatch] = useState<Batch | null>(null), [picker, setPicker] = useState<ItemSummary | null>(null);
  const query = useBoardSaves(board.id, sel.active);
  const byItem = useMemo(() => {
    const map = new Map<string, Save[]>();
    for (const s of query.data ?? []) (map.get(s.itemId) ?? (map.set(s.itemId, []), map.get(s.itemId)!)).push(s);
    return map;
  }, [query.data]);
  const loaded = useMemo(() => items.flatMap((i) => byItem.get(i.id) ?? []), [items, byItem]);
  const selectedIds = new Set(selected.map((s) => s.id)), current = useMemo(() => new Map(loaded.map((s) => [s.id, s])), [loaded]);
  const stale = items.some((i) => !byItem.has(i.id)) || selected.some((s) => { const e = current.get(s.id); return e?.itemId !== s.itemId || e.part !== s.part || e.boardId !== s.boardId; });
  const ready = !query.isFetching && !query.isError && !stale, all = loaded.length > 0 && selected.length === loaded.length;
  const scope = partial || loaded.length !== query.data?.length ? "loaded" : "all", overLimit = selected.length > BATCH_SAVES_MAX;

  const openBatch = (action: Batch["action"], saves: readonly Save[]) => { if (!batch) { if (action === "delete") void preview.load(saves); setBatch({ action, saves }); } };
  const closeBatch = () => { preview.reset(); setBatch(null); };
  const refresh = () => { closeBatch(); if (sel.active) selectSaves([]); invalidate(); router.refresh(); };
  const choose = (item: ItemSummary) => {
    const entries = ready && !batch ? byItem.get(item.id) : null;
    if (!entries?.length) return;
    if (entries.length > 1) setPicker(item);
    else selectSaves(sel.ids.includes(item.id) ? selected.filter((s) => s.itemId !== item.id) : [...selected, entries[0]!]);
  };
  const controls = (
    <>
      {sel.active && ready && <button type="button" disabled={!loaded.length} className={cn(button, "text-sm text-white")} onClick={() => selectSaves(all ? [] : loaded)}>{all ? "Clear all" : `Select ${scope} ${loaded.length}`}</button>}
      <button type="button" aria-pressed={sel.active} aria-keyshortcuts="M" onClick={toggleSelectMode} className={cn(button, "bg-gray-900 text-sm text-white aria-pressed:bg-white aria-pressed:text-black")}><SquareMousePointer aria-hidden className="size-4" />{sel.active ? "Done" : "Select"}</button>
    </>
  );

  return (
    <BoardSelectionContext.Provider value={{ source: { ...board, remove: (save) => openBatch("remove", [save]) }, controls, byItem, selectedIds, choose }}>
      {children}
      {sel.active && (
        <div className="pb-80 sm:pb-60 lg:pb-44">
          <div data-testid="selection-bar" role="group" aria-label="Board selection" className="fixed bottom-24 left-1/2 z-40 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-[28px] border border-white/[.06] bg-gray-950 p-1.5 text-sm text-white shadow-2xl [&_button]:min-h-11 [&_button]:min-w-11">
            {query.isFetching ? <span role="status" className="px-3">Loading saves…</span> : !ready ? (
              <><span role="alert" className="px-3">{query.isError ? "Could not load saves." : "The board changed."}</span><button className={button} onClick={refresh}>Refresh board</button></>
            ) : (
              <>
                <span aria-live="polite" className="px-3 tabular-nums">{selected.length} selected</span>
                {overLimit && <span role="alert">Choose up to {BATCH_SAVES_MAX} saves at a time.</span>}
                {selected.length > 0 && (
                  <>
                    <div className="flex flex-wrap justify-center">
                      {actions.map(([action, label]) => <button type="button" key={action} className={cn(button, action === "delete" && "text-rose-300")} aria-label={action === "delete" ? "Delete everywhere" : label} disabled={overLimit} aria-disabled={overLimit || !!batch} onClick={() => openBatch(action, selected)}>{label}</button>)}
                    </div>
                    <div className="flex gap-1 max-sm:[&>div]:static"><SelectionAgentActions itemIds={sel.ids} /></div>
                    {!overLimit && <SetupAction picks={selected.map(({ id, itemId, part }) => ({ itemId, part, sourceSaveId: id }))} />}
                    {!overLimit && <SaveButton itemIds={[...sel.ids]} wholeItems={selected.some((s) => !!s.part)} onDone={clearSelection} />}
                  </>
                )}
              </>
            )}
            {selected.length > 0 && !overLimit && (
              <SelectionCanvas title={board.title.trim().slice(0, 200) || "Board selection"} disabled={!ready || !!batch}
                picks={(query.data ?? []).filter((save) => selectedIds.has(save.id))} retain={selectSaves} />
            )}
            <button type="button" data-testid="selection-cancel" onClick={clearSelection} className={cn(button, "text-muted-foreground hover:text-white")}>Cancel</button>
          </div>
        </div>
      )}
      {picker && <EntryPicker item={picker} entries={byItem.get(picker.id) ?? []} selected={selected} close={() => setPicker(null)} />}
      {batch && <BatchDialog board={board} batch={batch} preview={preview} refresh={refresh} close={closeBatch} />}
    </BoardSelectionContext.Provider>
  );
}

function EntryPicker({ item, entries, selected, close }: { item: ItemSummary; entries: Save[]; selected: readonly Save[]; close: () => void }) {
  const [checked, setChecked] = useState(() => new Set(selected.map((s) => s.id)));
  return (
    <SaveDialogFrame title={`Choose saves for ${item.title || item.id}`} close={close}>
      {entries.map((entry) => (
        <label key={entry.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 hover:bg-gray-900">
          <input type="checkbox" className="size-4 shrink-0 accent-brand" checked={checked.has(entry.id)} onChange={(e) => { const n = new Set(checked); if (e.target.checked) n.add(entry.id); else n.delete(entry.id); setChecked(n); }} />{entry.part || "Whole item"}
        </label>
      ))}
      <button type="button" className={cn(button, "mt-3 w-full bg-white text-black hover:bg-gray-200")} onClick={() => { selectSaves([...selected.filter((s) => s.itemId !== item.id), ...entries.filter((s) => checked.has(s.id))]); close(); }}>Apply selection</button>
    </SaveDialogFrame>
  );
}

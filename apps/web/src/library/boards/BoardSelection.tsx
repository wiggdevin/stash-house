"use client";
import { BATCH_SAVES_MAX, type ItemSummary, type Save } from "@stash/schema";
import { ArrowRightLeft, CircleMinus, Copy, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Button, Row } from "@/ui";
import { useInvalidateLibrary } from "../queries";
import { SelectionActions, SelectionBar } from "../SelectionBar";
import { SelectionCanvas } from "../SelectionCanvas";
import { SaveButton } from "../SaveToBoard";
import { useSelection } from "../stores";
import { BatchDialog, SaveDialogFrame, useDeletePreview, type Batch } from "./BatchDialog";
import { BoardSelectionContext, selectSaves, useBoardSaves, type SourceBoard } from "./board-saves";

const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-3 font-medium hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";
const actions = [["move", "Move", ArrowRightLeft], ["copy", "Copy", Copy], ["remove", "Remove", CircleMinus]] as const;

export function BoardSelection({ board, items, partial, children }: { board: SourceBoard; items: ItemSummary[]; partial: boolean; children: ReactNode }) {
  const router = useRouter(), invalidate = useInvalidateLibrary(), sel = useSelection(), selected = sel.saves ?? [];
  const preview = useDeletePreview(board, items);
  const [dialog, setDialog] = useState<Batch | "canvas" | null>(null), [picker, setPicker] = useState<ItemSummary | null>(null);
  const batch = dialog === "canvas" ? null : dialog;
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

  const selectAll = () => { if (ready && loaded.length) selectSaves(loaded); };
  const notice = query.isFetching ? undefined
    : !ready ? (query.isError ? "Could not load saves." : "The board changed.")
    : overLimit ? `Choose up to ${BATCH_SAVES_MAX} saves at a time.` : undefined;

  const openBatch = (action: Batch["action"], saves: readonly Save[]) => { if (!dialog) { if (action === "delete") void preview.load(saves); setDialog({ action, saves }); } };
  const closeBatch = () => { preview.reset(); setDialog(null); };
  const setCanvasOpen = (open: boolean) => {
    if (!batch) setDialog(open ? "canvas" : null);
  };
  const refresh = () => { closeBatch(); if (sel.active) selectSaves([]); invalidate(); router.refresh(); };
  const choose = (item: ItemSummary) => {
    const entries = ready && !dialog ? byItem.get(item.id) : null;
    if (!entries?.length) return;
    if (entries.length > 1) setPicker(item);
    else selectSaves(sel.ids.includes(item.id) ? selected.filter((s) => s.itemId !== item.id) : [...selected, entries[0]!]);
  };

  return (
    <BoardSelectionContext.Provider value={{ source: { ...board, remove: (save) => openBatch("remove", [save]) }, byItem, selectedIds, choose }}>
      {children}
      {sel.active && (
        <SelectionBar label="Board selection" count={ready ? selected.length : undefined} notice={notice} selectAll={selectAll}>
          {query.isFetching ? <span role="status" className="px-3">Loading saves…</span> : !ready ? (
            <Button variant="quiet" size="lg" className="px-3 text-sm" onClick={refresh}>Refresh board</Button>
          ) : (
            <Button variant="quiet" size="lg" className={cn("whitespace-nowrap px-2 text-sm sm:px-3", scope === "loaded" && !all && "max-sm:px-1 max-sm:text-xs max-sm:tracking-tight")}
              disabled={!loaded.length}
              aria-label={all ? "Clear all" : `Select ${scope} ${loaded.length}`} onClick={all ? () => selectSaves([]) : selectAll}>
              {all ? "Clear all" : `Select ${scope}`}
            </Button>
          )}
          {selected.length > 0 && (
            <SelectionActions itemIds={sel.ids} unavailable={!ready}
              picks={overLimit || !ready ? undefined : selected.map(({ id, itemId, part }) => ({ itemId, part, sourceSaveId: id }))}
              boardActions={<>
                {!overLimit && <SaveButton selection="menu" itemIds={[...sel.ids]} wholeItems={selected.some(s => !!s.part)} />}
                {actions.map(([action, label, Icon]) => (
                  <Row key={action} aria-haspopup="dialog" disabled={overLimit} aria-disabled={overLimit || !!batch} onClick={() => openBatch(action, selected)}>
                    <Icon aria-hidden className="size-4" />{label}
                  </Row>
                ))}
              </>}
              destructive={<Row className="text-destructive" aria-haspopup="dialog" disabled={overLimit} aria-disabled={overLimit || !!batch} onClick={() => openBatch("delete", selected)}>
                <Trash2 aria-hidden className="size-4" />Delete everywhere
              </Row>}>
              {!overLimit && <SelectionCanvas variant="primary" title={board.title.trim().slice(0, 200) || "Board selection"} disabled={!ready}
                dialog={{ open: dialog === "canvas", setOpen: setCanvasOpen }}
                picks={(query.data ?? []).filter(save => selectedIds.has(save.id))} retain={selectSaves} />}
            </SelectionActions>
          )}
        </SelectionBar>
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

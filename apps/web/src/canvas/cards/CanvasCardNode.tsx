"use client";
import { addCardRow, getCard, LOCAL, removeCardRow, setCardFields, setCardRow } from "@stash/doc";
import { CARD_LIMITS, cardLabel, cardRowKey, cardRows, type CanvasCardNode as Card } from "@stash/schema";
import { Check, ListChecks, Plus, StickyNote, X } from "lucide-react";
import { memo, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { Handles } from "@/canvas/Handles";
import { SelectionRing } from "@/canvas/SelectionRing";
import type { Handle } from "@/canvas/resize";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";
import { composing, scaledSize } from "@/canvas/utils";
import { Button } from "@/ui";

const CARD_CHIP_PX = 140, CARD_LABEL_PX = 64;

function Field({ value, commit, multiline = false, readOnly, label, placeholder, maxLength, className, testId, inputRef, onEmptyBackspace }: {
  value: string; commit: (next: string) => void; multiline?: boolean; readOnly: boolean; label: string; placeholder: string; maxLength: number; className: string; testId: string;
  inputRef?: (el: HTMLInputElement | HTMLTextAreaElement | null) => void; onEmptyBackspace?: () => void;
}) {
  const [draft, setDraftState] = useState<string | null>(null), draftRef = useRef<string | null>(null), latest = useRef({ value, commit });
  latest.current = { value, commit };
  const setDraft = (next: string | null) => { draftRef.current = next; setDraftState(next); };
  const save = () => { const d = draftRef.current; setDraft(null); if (d !== null && d !== value) commit(d); };
  useEffect(() => () => { const d = draftRef.current; if (d !== null && d !== latest.current.value) latest.current.commit(d); }, []);
  const shown = draft ?? value;
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (composing(e)) return;
    if (e.key === "Escape") { e.preventDefault(); setDraft(null); e.currentTarget.blur(); }
    else if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); e.currentTarget.blur(); }
    else if (e.key === "Backspace" && shown === "" && onEmptyBackspace) { e.preventDefault(); onEmptyBackspace(); }
  };
  const common = {
    "data-testid": testId, "aria-label": label, placeholder, maxLength, readOnly, value: shown,
    onChange: (e: { currentTarget: { value: string } }) => setDraft(e.currentTarget.value), onBlur: save, onKeyDown,
    className: `-mx-1 min-w-0 bg-transparent px-1 outline-none placeholder:text-muted-foreground focus-visible:rounded-media focus-visible:ring-1 focus-visible:ring-brand read-only:cursor-default ${className}`,
  };
  return multiline ? <textarea ref={inputRef} {...common} /> : <input ref={inputRef} type="text" {...common} />;
}

export const CanvasCardNode = memo(function CanvasCardNode({ doc, card, zoom, selected, handles, edit, onPointerDown, onResizeDown }: {
  doc: Y.Doc; card: Card; zoom: number; selected: boolean; handles: boolean; edit: (what: string, fn: () => void) => void;
  onPointerDown: (e: ReactPointerEvent, id: string) => void; onResizeDown: (e: ReactPointerEvent, id: string, handle: Handle) => void;
}) {
  const scroll = useEdgeFadeY<HTMLDivElement>(), { w, h } = scaledSize(card), chip = w * zoom < CARD_CHIP_PX;
  const label = cardLabel(card), known = card.cardKind === "note" || card.cardKind === "checklist", rows = card.cardKind === "checklist" ? cardRows(card) : [], locked = card.locked, KindIcon = card.cardKind === "note" ? StickyNote : ListChecks;
  const focusRow = useRef<string | null>(null), rowInputs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  useEffect(() => { const el = focusRow.current ? rowInputs.current.get(focusRow.current) : undefined; if (el) { focusRow.current = null; el.focus(); } });
  const write = (what: string, fn: () => void, rowId?: string) => { if (!doc.isDestroyed) { const now = getCard(doc, card.id); if (now && (!rowId || cardRowKey(rowId) in now)) edit(what, fn); } };

  return (
    <div data-testid={`canvas-card-${card.id}`} data-card-id={card.id} data-card-kind={card.cardKind} data-selected={selected || undefined} data-lod={chip ? "chip" : "card"}
      role="group" aria-label={label} aria-roledescription={card.cardKind === "checklist" ? "checklist card" : "note card"} tabIndex={0}
      onPointerDown={(e) => onPointerDown(e, card.id)} className="absolute select-none focus-visible:outline-none"
      style={{ left: card.left - w / 2, top: card.top - h / 2, width: w, height: h, transform: card.angle ? `rotate(${card.angle}deg)` : undefined, cursor: locked ? "default" : "grab" }}>
      <section data-testid="canvas-card-body" className="flex size-full flex-col overflow-hidden rounded-card bg-raised text-foreground inner-rim">
        {chip ? (
          <p className="grid shrink-0 origin-top-left place-items-center p-1 text-center text-xs text-muted-foreground" style={{ width: w * zoom, height: h * zoom, transform: `scale(${1 / zoom})` }}>
            {w * zoom >= CARD_LABEL_PX && <span className="max-w-full truncate">{label}</span>}
          </p>
        ) : !known ? (
          <p className="grid size-full place-items-center p-3 text-center text-xs text-muted-foreground">This card needs a newer version of the app.</p>
        ) : (
          <>
            <header className="flex shrink-0 items-center gap-2 px-3 pt-5 pb-1">
              <KindIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <Field testId="canvas-card-title" label="Card title" placeholder={card.cardKind === "note" ? "Untitled note" : "Untitled checklist"} value={card.title} maxLength={CARD_LIMITS.title} readOnly={locked} className={`flex-1 py-1 text-sm font-medium text-white ${locked ? "" : "cursor-grab focus:cursor-text"}`} commit={(title) => write("Edit card", () => setCardFields(doc, card.id, { title }, LOCAL))} />
              {rows.length > 0 && <span data-testid="canvas-card-progress" className="shrink-0 text-xs text-muted-foreground tabular-nums">{rows.filter((r) => r.done).length}/{rows.length}</span>}
            </header>
            {card.cardKind === "note" ? (
              <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="flex min-h-0 flex-1 touch-pan-y flex-col overflow-auto overscroll-contain px-3 pb-3">
                <Field testId="canvas-card-body-text" label="Note text" placeholder="Write a note" multiline value={card.body ?? ""} maxLength={CARD_LIMITS.body} readOnly={locked} className="min-h-16 flex-1 resize-none py-1 text-xs text-foreground" commit={(body) => write("Edit card", () => setCardFields(doc, card.id, { body }, LOCAL))} />
              </div>
            ) : (
              <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="min-h-0 flex-1 touch-pan-y overflow-auto overscroll-contain px-1 pb-2">
                <ul className="flex flex-col" aria-label="Rows">
                  {rows.map((r) => (
                    <li key={r.id} data-testid={`canvas-card-row-${r.id}`} data-done={r.done || undefined} className="group flex min-h-8 items-center">
                      <Button variant="quiet" size="sm" role="checkbox" aria-checked={r.done} aria-label={`${r.done ? "Untick" : "Tick"} ${r.text || "row"}`} data-testid={`canvas-card-tick-${r.id}`} disabled={locked}
                        onClick={() => edit(r.done ? "Untick row" : "Tick row", () => setCardRow(doc, card.id, r.id, { done: !r.done }, LOCAL))}
                        className="w-8 p-0 focus-visible:-outline-offset-2 disabled:cursor-default disabled:opacity-100">
                        <span className={`grid size-4 place-items-center rounded-media border ${r.done ? "border-transparent bg-brand text-paper" : "border-gray-500"}`}>
                          {r.done && <Check className="size-3" strokeWidth={3} aria-hidden />}
                        </span>
                      </Button>
                      <Field testId={`canvas-card-row-text-${r.id}`} label="Row text" placeholder="List item" value={r.text} maxLength={CARD_LIMITS.rowText} readOnly={locked} className={`flex-1 py-1 text-xs ${r.done ? "text-muted-foreground line-through" : "text-foreground"}`}
                        inputRef={(el) => { if (el) rowInputs.current.set(r.id, el); else rowInputs.current.delete(r.id); }}
                        commit={(text) => write("Edit row", () => setCardRow(doc, card.id, r.id, { text }, LOCAL), r.id)}
                        onEmptyBackspace={locked ? undefined : () => edit("Delete row", () => removeCardRow(doc, card.id, r.id, LOCAL))} />
                      {!locked && <Button variant="quiet" size="sm" icon={X} aria-label={`Delete ${r.text || "row"}`} data-testid={`canvas-card-delete-${r.id}`} onClick={() => edit("Delete row", () => removeCardRow(doc, card.id, r.id, LOCAL))}
                        className="w-8 p-0 focus-visible:-outline-offset-2 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100" />}
                    </li>
                  ))}
                </ul>
                {!locked && rows.length < CARD_LIMITS.rows && <Button variant="quiet" size="sm" icon={Plus} data-testid="canvas-card-add-row" className="w-full justify-start gap-2 px-2 focus-visible:-outline-offset-2 text-muted-foreground"
                  onClick={() => edit("Add row", () => { focusRow.current = addCardRow(doc, card.id, { text: "" }, LOCAL); })}>Add row</Button>}
              </div>
            )}
          </>
        )}
      </section>
      {selected && <SelectionRing width={2 / zoom} className="rounded-card" />}
      {selected && handles && !locked && <Handles zoom={zoom} label={`Resize ${label}`} testId={(hd) => (hd === "se" ? `canvas-card-resize-${card.id}` : `canvas-card-resize-${card.id}-${hd}`)} onDown={(e, hd) => onResizeDown(e, card.id, hd)} />}
    </div>
  );
});

"use client";
import { addCardRow, getCard, LOCAL, removeCardRow, setCardFields, setCardRow } from "@stash/doc";
import { CARD_LIMITS, cardLabel, cardRowKey, cardRows, type CanvasCardNode as Card } from "@stash/schema";
import { Check, Plus, X } from "lucide-react";
import { memo, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";
import { Handles } from "@/canvas/Handles";
import type { Handle } from "@/canvas/resize";
import { fadeMaskY, useEdgeFadeY } from "@/canvas/useEdgeFade";

const CARD_CHIP_PX = 140;

interface CanvasCardNodeProps {
  doc: Y.Doc;
  card: Card;
  zoom: number;
  selected: boolean;
  handles: boolean;
  edit: (what: string, fn: () => void) => void;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onResizeDown: (e: ReactPointerEvent, id: string, handle: Handle) => void;
}

function Field({ value, commit, multiline = false, readOnly, label, placeholder, maxLength, className, testId, inputRef, onEmptyBackspace }: {
  value: string; commit: (next: string) => void; multiline?: boolean; readOnly: boolean; label: string;
  placeholder: string; maxLength: number; className: string; testId: string;
  inputRef?: (el: HTMLInputElement | HTMLTextAreaElement | null) => void; onEmptyBackspace?: () => void;
}) {
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const setDraft = (next: string | null) => { draftRef.current = next; setDraftState(next); };
  const save = () => {
    const d = draftRef.current;
    setDraft(null);
    if (d !== null && d !== value) commit(d);
  };
  const latest = useRef({ value, commit });
  latest.current = { value, commit };
  useEffect(() => () => {
    const d = draftRef.current;
    if (d !== null && d !== latest.current.value) latest.current.commit(d);
  }, []);
  const shown = draft ?? value;
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); setDraft(null); e.currentTarget.blur(); }
    else if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); e.currentTarget.blur(); }
    else if (e.key === "Backspace" && shown === "" && onEmptyBackspace) { e.preventDefault(); onEmptyBackspace(); }
  };
  const common = {
    "data-testid": testId, "aria-label": label, placeholder, maxLength, readOnly, value: shown,
    onChange: (e: { currentTarget: { value: string } }) => setDraft(e.currentTarget.value),
    onBlur: save, onKeyDown,
    className: `min-w-0 bg-transparent outline-none placeholder:text-gray-500 focus-visible:rounded-sm focus-visible:ring-1 focus-visible:ring-[rgb(var(--brand))] read-only:cursor-default ${className}`,
  };
  return multiline ? <textarea ref={inputRef} {...common} /> : <input ref={inputRef} type="text" {...common} />;
}

function CanvasCardNodeImpl({ doc, card, zoom, selected, handles, edit, onPointerDown, onResizeDown }: CanvasCardNodeProps) {
  const scroll = useEdgeFadeY<HTMLDivElement>();
  const w = card.width * (card.scaleX || 1), h = card.height * (card.scaleY || 1);
  const chip = w * zoom < CARD_CHIP_PX;
  const label = cardLabel(card);
  const known = card.cardKind === "note" || card.cardKind === "checklist";
  const rows = card.cardKind === "checklist" ? cardRows(card) : [];
  const locked = card.locked;
  const focusRow = useRef<string | null>(null);
  const rowInputs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  useEffect(() => {
    const el = focusRow.current ? rowInputs.current.get(focusRow.current) : undefined;
    if (el) { focusRow.current = null; el.focus(); }
  });
  const write = (what: string, fn: () => void, rowId?: string) => {
    if (doc.isDestroyed) return;
    const now = getCard(doc, card.id);
    if (!now || (rowId && !(cardRowKey(rowId) in now))) return;
    edit(what, fn);
  };

  return (
    <div
      data-testid={`canvas-card-${card.id}`} data-card-id={card.id} data-card-kind={card.cardKind}
      data-selected={selected || undefined} data-lod={chip ? "chip" : "card"}
      role="group" aria-label={label} aria-roledescription={card.cardKind === "checklist" ? "checklist card" : "note card"}
      tabIndex={0} onPointerDown={(e) => onPointerDown(e, card.id)}
      className="absolute select-none focus-visible:outline-none"
      style={{
        left: card.left - w / 2, top: card.top - h / 2, width: w, height: h,
        transform: card.angle ? `rotate(${card.angle}deg)` : undefined, cursor: locked ? "default" : "grab",
      }}
    >
      <section
        data-testid="canvas-card-body"
        className="flex size-full flex-col overflow-hidden rounded-xl border border-gray-800 bg-gray-900 text-gray-200"
        style={{ boxShadow: selected ? `0 0 0 ${2 / zoom}px rgb(var(--brand))` : undefined }}
      >
        {chip ? (
          <p className="grid size-full place-items-center p-2 text-center text-xs text-muted-foreground">{label}</p>
        ) : !known ? (
          <p className="grid size-full place-items-center p-3 text-center text-xs text-muted-foreground">This card needs a newer version of the app.</p>
        ) : (
          <>
            <header className="flex shrink-0 items-center gap-2 px-3 pt-3 pb-1">
              <span className="shrink-0 text-[11px] leading-4 font-medium text-muted-foreground uppercase">{card.cardKind === "note" ? "Note" : "Checklist"}</span>
              {rows.length ? (
                <span data-testid="canvas-card-progress" className="ml-auto shrink-0 text-[11px] leading-4 text-muted-foreground tabular-nums">
                  {rows.filter((r) => r.done).length}/{rows.length}
                </span>
              ) : null}
            </header>
            <Field
              testId="canvas-card-title" label="Card title" placeholder="Untitled" value={card.title} maxLength={CARD_LIMITS.title}
              readOnly={locked} className="mx-3 shrink-0 py-1 text-sm font-medium text-white"
              commit={(title) => write("Edit card", () => setCardFields(doc, card.id, { title }, LOCAL))}
            />
            {card.cardKind === "note" ? (
              <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="flex min-h-0 flex-1 touch-pan-y flex-col overflow-auto overscroll-contain px-3 pb-3">
                <Field
                  testId="canvas-card-body-text" label="Note text" placeholder="Write a note" multiline value={card.body ?? ""}
                  maxLength={CARD_LIMITS.body} readOnly={locked} className="min-h-16 flex-1 resize-none py-1 text-xs text-gray-300"
                  commit={(body) => write("Edit card", () => setCardFields(doc, card.id, { body }, LOCAL))}
                />
              </div>
            ) : (
              <div ref={scroll.ref} data-panel-scroll style={fadeMaskY(scroll.fade)} className="min-h-0 flex-1 touch-pan-y overflow-auto overscroll-contain px-2 pb-2">
                <ul className="flex flex-col" aria-label="Rows">
                  {rows.map((r) => (
                    <li key={r.id} data-testid={`canvas-card-row-${r.id}`} data-done={r.done || undefined} className="group flex min-h-8 items-center gap-2 rounded-[10px] px-1 hover:bg-gray-800/60">
                      <button
                        type="button" role="checkbox" aria-checked={r.done} aria-label={`${r.done ? "Untick" : "Tick"} ${r.text || "row"}`}
                        data-testid={`canvas-card-tick-${r.id}`} disabled={locked}
                        onClick={() => edit(r.done ? "Untick row" : "Tick row", () => setCardRow(doc, card.id, r.id, { done: !r.done }, LOCAL))}
                        className={`grid size-4 shrink-0 place-items-center rounded-[4px] border outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:cursor-default ${
                          r.done ? "border-transparent bg-[rgb(var(--brand))] text-white" : "border-gray-600 bg-transparent"
                        }`}
                      >
                        {r.done ? <Check className="size-3" strokeWidth={3} aria-hidden /> : null}
                      </button>
                      <Field
                        testId={`canvas-card-row-text-${r.id}`} label="Row text" placeholder="List item" value={r.text} maxLength={CARD_LIMITS.rowText}
                        readOnly={locked} className={`flex-1 py-1 text-xs ${r.done ? "text-muted-foreground line-through" : "text-gray-200"}`}
                        inputRef={(el) => { if (el) rowInputs.current.set(r.id, el); else rowInputs.current.delete(r.id); }}
                        commit={(text) => write("Edit row", () => setCardRow(doc, card.id, r.id, { text }, LOCAL), r.id)}
                        onEmptyBackspace={locked ? undefined : () => edit("Delete row", () => removeCardRow(doc, card.id, r.id, LOCAL))}
                      />
                      {!locked && (
                        <button
                          type="button" aria-label={`Delete ${r.text || "row"}`} data-testid={`canvas-card-delete-${r.id}`}
                          onClick={() => edit("Delete row", () => removeCardRow(doc, card.id, r.id, LOCAL))}
                          className="grid size-6 shrink-0 place-items-center rounded-full text-gray-500 opacity-0 outline-none group-hover:opacity-100 hover:text-gray-200 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-white/40 pointer-coarse:opacity-100"
                        >
                          <X className="size-3.5" aria-hidden />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                {!locked && rows.length < CARD_LIMITS.rows && (
                  <button
                    type="button" data-testid="canvas-card-add-row"
                    onClick={() => edit("Add row", () => { focusRow.current = addCardRow(doc, card.id, { text: "" }, LOCAL); })}
                    className="mt-0.5 flex min-h-8 w-full items-center gap-2 rounded-[10px] px-1 text-xs text-muted-foreground outline-none hover:bg-gray-800/60 hover:text-gray-200 focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    <Plus className="size-4" aria-hidden />
                    Add row
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>
      {selected && handles && !locked ? (
        <Handles
          zoom={zoom} label={`Resize ${label}`}
          testId={(hd) => (hd === "se" ? `canvas-card-resize-${card.id}` : `canvas-card-resize-${card.id}-${hd}`)}
          onDown={(e, hd) => onResizeDown(e, card.id, hd)}
        />
      ) : null}
    </div>
  );
}

export const CanvasCardNode = memo(CanvasCardNodeImpl);

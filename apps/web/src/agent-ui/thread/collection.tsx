"use client";
import { appPath, PICKED_REFS_MAX, PickedRefsSchema, type ConversationRef } from "@stash/schema";
import { ArrowUpRight, Check, Loader2, X } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { CanvasPick, StartCanvasReceipt } from "@/canvas";
import { fadeMask, useEdgeFade } from "@/canvas/useEdgeFade";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { useAgentCapabilities } from "../capabilities";
import { entryKeys, readEntry, writeEntry } from "../generation-history";
import { refreshReferences, type ChatSession } from "../store";
import { SavePicker } from "./SavePicker";

const PICK_STORAGE = "stash.chat.picks.v1", STORAGE = "stash.chat.canvas.v2";
interface CanvasHistory { receipt: StartCanvasReceipt; url: string | null; action: "start" | "add"; readyAtStart: number[]; }
const historySchema = z.object({
  receipt: z.looseObject({
    operationId: z.string(), workspaceId: z.string(), mode: z.enum(["open", "google"]),
    grid: z.object({ left: z.number(), top: z.number(), columns: z.number() }).nullable(),
    version: z.literal(2), registered: z.boolean(), title: z.string().max(200),
    canvasId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    picks: z.array(z.looseObject({ nodeId: z.string(), slot: z.number(), itemId: z.string(), part: z.string().nullable(), state: z.enum(["placed", "failed", "unconfirmed"]) })),
  }),
  url: z.string().nullable(), action: z.enum(["start", "add"]), readyAtStart: z.array(z.number().int().positive()),
});
const markerSchema = z.object({ pending: z.literal(true), title: z.string().max(200), at: z.number() });
type Outcome = { canvas: CanvasHistory | null; error: string };
const inFlight = new Map<string, Promise<Outcome>>();

function readCanvas(value: unknown): CanvasHistory | null {
  const parsed = historySchema.safeParse(value);
  if (!parsed.success) return null;
  const { url, receipt } = parsed.data;
  return url && url !== appPath(`/canvas/${receipt.canvasId}`) ? null : parsed.data;
}

export function forgetCollection(scope: string, id: string) {
  for (const key of new Set([...entryKeys(PICK_STORAGE), ...entryKeys(STORAGE), ...inFlight.keys()])) {
    try {
      const parts = JSON.parse(key);
      if (!Array.isArray(parts) || parts[0] !== appPath("/") || parts[2] !== scope || parts[3] !== id) continue;
      inFlight.delete(key); writeEntry(PICK_STORAGE, key, null); writeEntry(STORAGE, key, null);
    } catch { /* ignore */ }
  }
}

function loadCanvas(key: string | null) {
  const value = key ? readEntry(STORAGE, key) : null, call = key ? inFlight.get(key) : undefined;
  return { key, canvas: readCanvas(value), call, pending: !call && markerSchema.safeParse(value).success, error: "" };
}

function useCanvasHistory(key: string | null, ready: number[]) {
  const [state, setState] = useState(() => loadCanvas(key));
  if (key !== state.key) setState(loadCanvas(key));
  const { call } = state;
  useEffect(() => {
    if (!call) return;
    let active = true;
    void call.then((outcome) => { if (active) setState((prev) => (prev.call === call ? { ...prev, ...outcome, call: undefined } : prev)); });
    return () => { active = false; };
  }, [call]);

  const startAnyway = () => { if (key && state.pending && !inFlight.has(key)) { writeEntry(STORAGE, key, null); setState({ ...state, pending: false }); } };
  function place(picks: CanvasPick[], destination: { title: string } | { action: "start" | "add"; receipt: StartCanvasReceipt }) {
    if (!key || state.pending || call || inFlight.has(key)) return;
    const previous = "receipt" in destination ? destination.receipt : undefined;
    const action = "action" in destination ? destination.action : "start";
    const title = "title" in destination ? destination.title : destination.receipt.title;
    const readyAtStart = previous && state.canvas ? state.canvas.readyAtStart : ready;
    if (!previous) writeEntry(STORAGE, key, { pending: true, title, at: Date.now() });
    const operation: Promise<Outcome> = (async () => {
      let canvas = state.canvas;
      try {
        const { startCanvasWithPicks, addPicksToCanvas, StartCanvasError } = await import("@/canvas");
        try {
          const result = action === "add" && previous ? await addPicksToCanvas(previous.canvasId, picks, previous) : await startCanvasWithPicks({ title, picks, ...(previous && { receipt: previous }) });
          canvas = { action, receipt: result.receipt, url: result.url, readyAtStart };
        } catch (e) {
          if (e instanceof StartCanvasError) canvas = { action, receipt: e.receipt, url: e.receipt.registered ? appPath(`/canvas/${e.receipt.canvasId}`) : null, readyAtStart };
          throw e;
        }
        return { canvas, error: "" };
      } catch (e) { return { canvas, error: e instanceof Error ? e.message : "Could not reach the canvas." }; }
    })();
    inFlight.set(key, operation);
    setState({ ...state, call: operation, error: "" });
    void operation.then(({ canvas }) => { if (inFlight.get(key) === operation) { writeEntry(STORAGE, key, canvas); inFlight.delete(key); } });
  }
  return { ...state, busy: !!call, place, startAnyway };
}

export function useCollection(session: ChatSession) {
  const { openActorKey, authorityKey } = useAgentCapabilities();
  const { references, scope } = session;
  const conversationId = session.thread === "ready" && session.op?.kind !== "open" ? session.conversationId : null;
  const key = conversationId ? JSON.stringify([appPath("/"), openActorKey ?? authorityKey, session.key, conversationId]) : null;
  const ready = references?.refs.filter((r) => r.kind === "result" && r.status === "ready" && r.itemId) ?? [];
  const history = useCanvasHistory(key, ready.map((r) => r.n));
  type Preview = { items: ConversationRef[]; adding: boolean };
  const load = () => {
    const parsed = key && PickedRefsSchema.safeParse(readEntry(PICK_STORAGE, key));
    return { key, picked: parsed && parsed.success ? parsed.data : [], confirm: null as Preview | null };
  };
  const [state, setState] = useState(load);
  if (key !== state.key) setState(load());
  const select = (numbers: number[]) => { if (!key) return; writeEntry(PICK_STORAGE, key, numbers.length ? numbers : null); setState({ key, picked: numbers, confirm: null }); };
  return {
    ...history, ready, references, picked: state.picked, select, confirm: state.confirm,
    preview: (items: ConversationRef[] | null, adding = false) => setState((prev) => ({ ...prev, confirm: items ? { items: [...items].sort((a, b) => a.n - b.n), adding } : null })),
    refresh: () => { if (conversationId) void refreshReferences(scope, conversationId); },
  };
}
export const Collection = createContext<ReturnType<typeof useCollection> | null>(null);

const pill = "inline-flex min-h-8 items-center justify-center gap-1 rounded-full px-2.5 text-xs font-medium text-gray-300 hover:bg-gray-800 hover:text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white/70 disabled:opacity-40 max-sm:min-h-11 pointer-coarse:min-h-11";
const primary = cn(pill, "bg-white text-black hover:bg-gray-200 hover:text-black");
const startLabel = "Start a new canvas with these";
const toPicks = (items: ConversationRef[]): CanvasPick[] => items.flatMap(({ itemId, part, status }) => (status === "ready" && itemId ? [{ itemId, part }] : []));

export function NumberBadge({ reference }: { reference?: ConversationRef }) {
  const collection = useContext(Collection);
  if (!collection?.key || !reference) return null;
  const { n, status } = reference, { picked, select } = collection, selected = picked.includes(n);
  const reason = selected ? "" : status !== "ready" || !reference.itemId ? (status === "failed" ? "Failed" : "Pending") : picked.length >= PICKED_REFS_MAX ? `Pick up to ${PICKED_REFS_MAX}` : "";
  return (
    <button type="button" aria-label={`Pick number ${n}`} title={reason || (selected ? "Remove pick" : "Pick")} aria-pressed={selected} aria-disabled={!!reason}
      onClick={() => { if (!reason) select(selected ? picked.filter((p) => p !== n) : [...picked, n]); }}
      className="absolute top-0 left-0 z-10 flex h-9 min-w-9 items-center justify-start rounded-full px-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11">
      <span className={cn("inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium tabular-nums backdrop-blur-md transition-colors duration-over", selected ? "bg-white text-black" : "bg-black/70 text-white ring-1 ring-inset ring-white/15", reason && "text-gray-400")}>
        <span aria-hidden className={cn("grid size-3.5 place-items-center rounded-full", !selected && "border border-current/60")}>{selected && <Check className="size-3.5" strokeWidth={2.5} />}</span>{n}
      </span>
    </button>
  );
}

export function StartWithReply({ items }: { items: ConversationRef[] }) {
  const c = useContext(Collection);
  if (!c?.key || !items.length) return null;
  if (c.picked.length || c.confirm || c.busy || c.pending) return <span aria-hidden className="h-8 max-sm:h-11 pointer-coarse:h-11" />;
  return items.length > PICKED_REFS_MAX
    ? <p className="text-xs text-gray-400">Pick up to {PICKED_REFS_MAX} items to start a canvas.</p>
    : <button type="button" className={cn(pill, "self-start bg-gray-800/60")} onClick={() => c.preview(items)}>{startLabel}</button>;
}

export function CollectionBar({ title }: { title: string }) {
  const { canvas, ready, busy, pending, startAnyway, error, place, picked, references, confirm, preview, select } = useContext(Collection)!;
  const [saving, setSaving] = useState<string[] | null>(null);
  const save = useRef<HTMLButtonElement>(null), section = useRef<HTMLElement>(null), reduced = !!useReducedMotion();
  const receipt = canvas?.receipt, target = receipt?.registered ? receipt : null, failed = receipt?.picks.filter((p) => p.state !== "placed") ?? [];
  const refs = references?.refs ?? [], pickedItems = picked.flatMap((n) => refs.find((r) => r.n === n) ?? []), items = toPicks(pickedItems), unavailable = items.length !== picked.length;
  const later = canvas && target ? ready.filter((r) => !canvas.readyAtStart.includes(r.n) && !target.picks.some((p) => p.itemId === r.itemId)) : [];
  const close = () => { const dock = section.current?.closest("aside"); preview(null); requestAnimationFrame(() => dock?.querySelector<HTMLElement>('[data-testid="agent-composer"]')?.focus({ preventScroll: true })); };
  const closeSave = () => { setSaving(null); requestAnimationFrame(() => save.current?.focus()); };
  if (!picked.length && !canvas && !confirm && !busy && !pending && !error && !saving) return null;
  return (
    <section ref={section} aria-label="Chat picks" className="flex max-h-[75%] shrink-0 flex-col gap-1 overflow-y-auto overscroll-contain border-t border-gray-800 px-3 py-2 text-xs text-gray-300">
      {busy ? <p role="status" className="flex items-center gap-2 py-2"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" />Placing items…</p>
        : confirm ? <Confirm items={confirm.items} title={confirm.adding && target ? target.title : title} adding={confirm.adding} close={close} submit={(name) => { close(); void place(toPicks(confirm.items), confirm.adding && target ? { action: "add", receipt: target } : { title: name }); }} />
        : saving ? (
          <div className="flex min-h-0 items-start justify-between gap-1">
            <SavePicker newOnly itemIds={saving} label={`${saving.length} picks`} reduced={reduced} onClose={closeSave} />
            <button type="button" aria-label="Close board picker" className={pill} onClick={closeSave}><X className="size-4" /></button>
          </div>
        ) : (
          <>
            {picked.length > 0 && (
              <>
                <div className="flex shrink-0 items-center gap-1"><span className="text-gray-400">Picked</span><PickChips /><button type="button" className={pill} onClick={() => select([])}>Clear</button></div>
                {unavailable && <p role="status">Remove unavailable picks to place or save the rest.</p>}
                <div className="flex flex-wrap items-center gap-1">
                  {!pending && <button type="button" disabled={unavailable} className={primary} onClick={() => preview(pickedItems)}>{startLabel}</button>}
                  {target && <button type="button" disabled={unavailable} className={pill} onClick={() => preview(pickedItems, true)}>Add to canvas…</button>}
                  <button ref={save} type="button" disabled={unavailable} className={pill} onClick={() => setSaving(items.map((p) => p.itemId))}>Save to a new board</button>
                </div>
              </>
            )}
            {pending && (
              <div className="flex flex-wrap items-center gap-1">
                <p role="alert" className="w-full text-amber-200">A canvas start may not have finished. Check your canvases before you start again.</p>
                <Link href="/canvas" className={pill}>View canvases</Link>
                <button type="button" className={pill} onClick={startAnyway}>Start anyway</button>
              </div>
            )}
            {canvas && receipt && (
              <div className="flex flex-wrap items-center gap-1">
                <p role="status" className="mr-auto min-w-0 break-words text-gray-200">Canvas ‘{receipt.title}’: {receipt.picks.length - failed.length} placed{failed.length ? `, ${failed.length} failed` : ""}</p>
                {canvas.url && <Link href={canvas.url} className={pill}>Open canvas<ArrowUpRight className="size-3.5" aria-hidden /></Link>}
                {failed.length > 0 && <button type="button" className={pill} onClick={() => void place(failed.slice(0, PICKED_REFS_MAX).map(({ itemId, part }) => ({ itemId, part })), canvas)}>Retry failed</button>}
              </div>
            )}
            {target && later.map((r) => (
              <button type="button" key={r.n} className={cn(pill, "self-start break-all")} onClick={() => void place(toPicks([r]), { action: "add", receipt: target })}>Add number {r.n} to ‘{target.title}’</button>
            ))}
          </>
        )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}

function PickChips() {
  const { picked, select } = useContext(Collection)!, { ref, fade, update } = useEdgeFade<HTMLDivElement>();
  useEffect(() => { if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth; update(); }, [picked.length, ref, update]);
  return (
    <div ref={ref} style={fadeMask(fade)} className="flex min-w-0 flex-1 scroll-px-6 items-center gap-1 overflow-x-auto">
      {picked.map((n, i) => (
        <div key={n} className="flex shrink-0 items-center gap-1">
          {i > 0 && <span aria-hidden>·</span>}
          <button type="button" aria-label={`Remove number ${n}`} className={cn(pill, "bg-gray-800 tabular-nums text-white")} onClick={() => select(picked.filter((p) => p !== n))}>{n}<X className="size-3 text-gray-400" aria-hidden /></button>
        </div>
      ))}
    </div>
  );
}

function Confirm({ items, title, adding, submit, close }: { items: ConversationRef[]; title: string; adding: boolean; submit: (name: string) => void; close: () => void }) {
  const [name, setName] = useState(title), form = useRef<HTMLFormElement>(null);
  useEffect(() => { form.current?.querySelector<HTMLElement>("input, button")?.focus(); }, []);
  return (
    <form data-testid="canvas-confirm" ref={form} aria-label={adding ? "Add to canvas" : "Start a new canvas"} className="flex flex-col gap-2"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } }}
      onSubmit={(e) => { e.preventDefault(); if (name.trim()) submit(name.trim()); }}>
      {adding ? <p className="break-all text-sm text-white">Add to ‘{title}’</p> : (
        <label className="flex flex-col gap-1 text-gray-400">Canvas title
          <input maxLength={200} value={name} onChange={(e) => setName(e.target.value)} className="h-9 rounded-xl bg-gray-800/60 px-3 text-sm text-white focus-visible:outline-2 focus-visible:outline-white/60 max-sm:h-11" />
        </label>
      )}
      <ol aria-label="Items to place" className="flex flex-wrap gap-1">
        {items.map((r) => <li key={r.n} className="inline-flex items-center gap-1 rounded-full bg-gray-800 px-2 py-1 tabular-nums text-white"><Check className="size-3" aria-hidden />{r.n}<span className="text-gray-400">{r.kind}</span></li>)}
      </ol>
      <div className="flex justify-end gap-1">
        <button type="button" className={pill} onClick={close}>Cancel</button>
        <button type="submit" className={primary} disabled={!name.trim()}>{adding ? "Add" : "Start"}</button>
      </div>
    </form>
  );
}

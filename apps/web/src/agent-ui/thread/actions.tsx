"use client";
import { appPath, type Board, type ToolResultItem } from "@stash/schema";
import { Check, Plus } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { cn } from "@/lib/cn";
import { api } from "@/library/api-client";
import { useInvalidateLibrary, useUserBoards } from "@/library/queries";
import { EO, REDUCED } from "../dock/motion";
import { onEscape } from "../shared";
import type { ResultCardItem } from "./ResultCard";
import { ResultCards } from "./ResultCards";
import { Row, Button } from "@/ui";
import { Gallery } from "./Gallery";
import { keepPlaced } from "../keep-placed";
import { markSaved, refreshSaved, savedTo, useHydrateSaved, useSaved } from "./saved";

export interface ResultCardActions { place?: (item: ResultCardItem) => Promise<void> | void; hover?: (item: ResultCardItem | null) => void; }
export const ResultCardActionsContext = createContext<ResultCardActions>({});

export function SavePicker({ itemIds, newOnly = false, label, reduced, onClose }: { itemIds: readonly string[]; newOnly?: boolean; label: string; reduced: boolean; onClose: () => void }) {
  const boards = useUserBoards(), saved = useSaved(), invalidate = useInvalidateLibrary();
  const [query, setQuery] = useState(""), [created, setCreated] = useState<Board | null>(null), [busy, setBusy] = useState<string | null>(null), [status, setStatus] = useState(""), [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null), rootRef = useRef<HTMLDivElement>(null), idsKey = itemIds.join("\n");
  useEffect(() => { rootRef.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" }); searchRef.current?.focus({ preventScroll: true }); }, [reduced]);
  useEffect(() => { void refreshSaved(idsKey.split("\n")); }, [idsKey]);
  const list = useMemo(() => { const all = boards.data ?? [], q = query.trim().toLowerCase(); return q ? all.filter((b) => b.title.toLowerCase().includes(q)) : all; }, [boards.data, query]);
  useEffect(() => { if (status || error) rootRef.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" }); }, [status, error, list.length, reduced]);
  const save = async (board: Board) => {
    if (board.origin !== "user" || busy || savedTo(saved, board.id, itemIds)) return;
    setBusy(board.id); setError(null);
    try { await api.save(board.id, [...itemIds], null); markSaved(board.id, itemIds); setStatus(`Saved to ${board.title}.`); invalidate(); }
    catch (e) { setError(`Could not save to ${board.title}: ${e instanceof Error ? e.message : String(e)}`); } finally { setBusy(null); }
  };
  const exact = list.some((b) => b.title.toLowerCase() === query.trim().toLowerCase());
  const create = async (e: FormEvent) => {
    e.preventDefault(); const title = query.trim();
    if (!title || busy) return;
    if (exact) { const match = list.find((b) => b.title.toLowerCase() === title.toLowerCase()); if (!newOnly && match) void save(match); return; }
    setBusy("new"); setError(null);
    try { const board = await api.createBoard({ title }); if (newOnly) setCreated(board); setQuery(""); setBusy(null); await save(board); }
    catch (err) { setError(`Could not create ${title}: ${err instanceof Error ? err.message : String(err)}`); setBusy(null); }
  };
  return (
    <motion.div ref={rootRef} role="dialog" aria-label={`Save ${label} to a board`} data-testid="agent-save-picker" onKeyDown={onEscape(onClose)}
      initial={{ opacity: 0, y: reduced ? 0 : -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: reduced ? 0 : -4, transition: reduced ? REDUCED : { duration: 0.15, ease: EO } }} transition={reduced ? REDUCED : { duration: 0.18, ease: EO }}
      className="w-60 max-w-full scroll-mb-3 overflow-hidden rounded-card bg-raised p-1.5 shadow-2xl ring-1 ring-white/5 max-sm:w-full">
      {created ? (!status && <Button variant="quiet" type="button" disabled={!!busy} className="min-h-11 rounded-control px-3 text-sm text-white focus-visible:outline-2" onClick={() => void save(created)}>{busy ? "Saving…" : "Retry saving"}</Button>) : (
        <form onSubmit={create}>
          <input ref={searchRef} data-testid="agent-save-search" aria-label={newOnly ? "New board name" : "Find or name a board"} placeholder={newOnly ? "New board name" : "Find or create a board"} value={query} onChange={(e) => setQuery(e.target.value)} className="h-9 w-full rounded-row bg-transparent px-2 text-sm text-gray-200 placeholder:text-gray-500 focus:outline-none focus-visible:bg-white/5 max-sm:h-11" />
          {!newOnly && (
            <ul aria-label="Your boards" className="max-h-[288px] overflow-y-auto">
              {boards.isPending && <li className="px-2.5 py-2 text-sm text-gray-400">Loading boards…</li>}
              {!boards.isPending && !list.length && !query.trim() && <li className="px-2.5 py-2 text-sm text-gray-400">No boards yet. Type a name to make one.</li>}
              {list.map((b) => { const done = savedTo(saved, b.id, itemIds); return <li key={b.id} className="py-px"><Row data-testid="agent-save-board" data-board-title={b.title} aria-label={done ? `Saved to ${b.title}` : `Save to ${b.title}`} aria-disabled={done || !!busy} onClick={() => void save(b)} className={cn("flex h-[38px] w-full items-center justify-between gap-2 rounded-row px-2.5 text-left text-sm text-white transition-colors duration-100 hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none max-sm:h-11", b.parentId && "pl-6")}><span className="truncate">{b.title}</span>{done ? <Check aria-hidden className="size-4 shrink-0" /> : busy === b.id ? <span className="text-xs text-gray-400">Saving…</span> : null}</Row></li>; })}
            </ul>
          )}
          {newOnly && exact && <p className="px-2 text-xs text-gray-400">You already have a board with this name.</p>}
          {query.trim() && !exact && <Button variant="quiet" type="submit" data-testid="agent-save-new" disabled={!!busy} className="mt-1 flex h-[38px] w-full items-center gap-2 rounded-row bg-white/5 px-2.5 text-sm text-white transition-colors duration-150 hover:bg-white/10 disabled:opacity-50 max-sm:h-11"><Plus aria-hidden className="size-4" /><span className="truncate">New board “{query.trim()}”</span></Button>}
        </form>
      )}
      {error && <p role="alert" className="px-2.5 text-xs text-destructive">{error}</p>}
      <p role="status" aria-live="polite" className="min-h-0 px-2.5 text-xs text-gray-400 empty:hidden">{!error && status}</p>
    </motion.div>
  );
}

/** `made`: the items are results made here, so placing one also saves it to the library. */
export function useThreadActions(made = false) {
  const { place, hover } = useContext(ResultCardActionsContext), reduced = !!useReducedMotion();
  const [error, setError] = useState<string | null>(null), [picking, setPicking] = useState<{ ids: string[]; label: string } | null>(null), opener = useRef<HTMLElement | null>(null);
  const pick = (ids: string[], label: string) => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setPicking((p) => (p && p.ids.join() === ids.join() ? null : { ids, label })); };
  const closePicker = () => { setPicking(null); (opener.current?.closest<HTMLElement>('[role="gridcell"]') ?? opener.current)?.focus(); };
  const placeItems = place ? async (items: readonly ResultCardItem[]) => { setError(null); for (const item of items) try { await place(item); await keepPlaced(item.itemId, made); } catch (e) { setError(`Could not place ${item.title || "the item"}: ${e instanceof Error ? e.message : String(e)}`); return; } } : undefined;
  const feedback = <><AnimatePresence initial={false}>{picking && <SavePicker key={picking.ids.join()} itemIds={picking.ids} label={picking.label} reduced={reduced} onClose={closePicker} />}</AnimatePresence>{error && <p role="alert" data-testid="agent-result-error" className="text-xs text-destructive">{error}</p>}</>;
  return { placeItems, pick, hover, reduced, feedback };
}

export function ToolResultCards({ items, label }: { items: readonly ToolResultItem[]; label: string }) {
  const { placeItems, pick, hover, reduced, feedback } = useThreadActions(), saved = useSaved();
  let router: ReturnType<typeof useRouter> | null = null;
  try { router = useRouter(); } catch { /* outside Next router */ }
  const open = (item: ResultCardItem) => { const href = appPath(`/i/${encodeURIComponent(item.itemId)}`); if (router) router.push(href, { scroll: false }); else window.location.assign(href); };
  useHydrateSaved(items.map((it) => it.itemId));
  const savedIds = useMemo(() => new Set(items.filter((it) => saved.has(it.itemId)).map((it) => it.itemId)), [items, saved]);
  return (
    <div className="flex flex-col gap-stack">
      <ResultCards items={items} reduced={reduced} label={label} onPlace={placeItems ? (item) => void placeItems([item]) : undefined} onOpen={open} onHover={hover} onPlaceAll={placeItems && items.length > 1 ? placeItems : undefined} onSave={(item) => pick([item.itemId], item.title || "the item")} onSaveAll={items.length > 1 ? (all) => pick(all.map((it) => it.itemId), `${all.length} items`) : undefined} savedIds={savedIds} />
      {items.length > 1 && <Gallery items={items} open={open} />}
      {feedback}
    </div>
  );
}

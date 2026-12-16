import type { ItemSummary } from "@stash/schema";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { placeInGroups, type AddSelection, type Progress } from "./placement";
import { allMatches, type TrayQuery } from "./query";
import { rangeSelected, toggleSelected } from "./selection";

/** The raw search belongs to the scope too. Typing cancels a job before the debounced query changes. */
export function useTraySelection(
  scope: string,
  order: string[],
  total: number,
  known: Map<string, ItemSummary>,
  onAdd: (item: ItemSummary) => void,
  onAddSelection?: AddSelection,
) {
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [matches, setMatches] = useState<string[] | null>(null);
  const active = useRef<AbortController | null>(null);
  const last = useRef({ scope, order, total });

  function clear(notice = "") {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setMessage(notice);
    setSelected([]);
    setMatches(null);
  }
  useLayoutEffect(() => () => {
    active.current?.abort("tray-closed");
    active.current = null;
  }, []);

  useEffect(() => {
    if (!message || busy || selected.length) return;
    const timer = setTimeout(() => setMessage(""), 6000);
    return () => clearTimeout(timer);
  }, [message, busy, selected.length]);

  // A refetch can replace a page under the same key (for instance, a star toggled on Favorites).
  // Appending more of the same ordered results is safe.
  useLayoutEffect(() => {
    const prev = last.current;
    last.current = { scope, order, total };
    if (prev.scope !== scope) {
      clear(active.current ? "Results changed. Stopped." : "");
      return;
    }
    if (!active.current && !selected.length) return;
    if (prev.total !== total || prev.order.some((id, i) => order[i] !== id) ||
        (matches && order.some((id, i) => matches[i] !== id))) {
      clear("Results changed. Select again.");
    }
  }, [scope, order, total, matches, selected]);

  function select(id: string, shift: boolean) {
    if (active.current) return;
    setMessage("");
    setSelected((sel) => shift ? rangeSelected(sel, id, order) : toggleSelected(sel, id));
  }

  const allSelected = !!selected.length && (matches !== null || order.length === total) &&
    selected.length === (matches ?? order).length;

  async function selectAll(query: TrayQuery, onSeen: (items: ItemSummary[]) => void, refresh: () => void) {
    if (active.current) return;
    if (allSelected) return clear();
    const job = active.current = new AbortController();
    setBusy(true);
    const report = (count: number) => setMessage(`Selecting ${count} of ${total}`);
    report(0);
    try {
      const result = await allMatches(query, order, total, job.signal, report);
      if (job.signal.aborted) return;
      if (!result) {
        clear("Results changed. Select again.");
        refresh();
        return;
      }
      const ids = result.items.map((s) => s.id);
      for (const item of result.items) known.set(item.id, item);
      onSeen(result.items);
      setMatches(ids);
      setSelected(ids);
      setMessage(result.duplicates ? `${result.duplicates} repeated ${result.duplicates === 1 ? "ID" : "IDs"} ignored` : "");
    } catch {
      if (!job.signal.aborted) setMessage("Could not load all matches. Try again.");
    } finally {
      if (active.current === job) {
        active.current = null;
        setBusy(false);
        if (job.signal.aborted) setMessage("Selection stopped.");
      }
    }
  }

  async function addAll() {
    if (active.current || !selected.length) return;
    const list = selected.map((id) => known.get(id)).filter((s): s is ItemSummary => !!s);
    if (list.length !== selected.length) return clear("Some items are unavailable. Select again.");
    const job = active.current = new AbortController();
    setBusy(true);
    let state: Progress = { added: 0, skipped: 0, left: list.length };
    const report = (next: Progress) => {
      state = next;
      setMessage(`${next.added} of ${list.length} added${next.skipped ? ` · ${next.skipped} skipped` : ""}`);
    };
    report(state);
    try {
      // Standalone trays retain the original synchronous, per-item onAdd contract.
      const remaining = onAddSelection ? await onAddSelection(list, job, report) :
        await placeInGroups(list, job.signal, report, async (group) => {
          for (const s of group) onAdd(s);
          return { added: group.map((s) => s.id) };
        });
      if (active.current !== job) return;
      if (job.signal.reason === "undo") return clear("Canvas history changed. Add stopped.");
      if (job.signal.reason === "workspace") return clear("Workspace changed. Add stopped.");
      setSelected(remaining);
      setMatches(null);
      const summary = [`${state.added} added`, state.skipped && `${state.skipped} skipped`, state.left && `${state.left} left`].filter(Boolean);
      setMessage(summary.join(" · "));
    } catch {
      if (active.current === job) clear("Add stopped. Check the canvas before retrying.");
    } finally {
      if (active.current === job) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return { selected, allSelected, select, selectAll, addAll, busy, message, setMessage, clear, stop: () => active.current?.abort() };
}

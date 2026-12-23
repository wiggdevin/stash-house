import { appPath, PICKED_REFS_MAX, type Board, type InspirationCollection, type InspirationResult } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { markSaved } from "@/agent-ui/thread/saved";
import type { StartCanvasReceipt } from "@/canvas";
import { api, ApiError, call } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { acceptsSaves } from "@/library/types";

const saved = z.object({ itemId: z.string().min(1), already: z.boolean() });
type Destination = "library" | "canvas" | Board;
type Report = { destination: Destination; failed: InspirationResult[]; message: string; href?: string; receipt?: StartCanvasReceipt };

function failureMessage(reasons: string[]) {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    const line = reason.replace(/\s+/g, " ").trim();
    if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const mostCommon = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  return `${reasons.length} failed · ${mostCommon || "Could not save this time"}`;
}

const saveError = (err: unknown) => err instanceof ApiError ? err.message : "Could not save to library";

export function useCollectionActions(collection: InspirationCollection) {
  const invalidate = useInvalidateLibrary(), client = useQueryClient();
  const workspace = appPath("/");
  const [progress, setProgress] = useState("");
  // Failed card saves show first. The last bulk report waits behind them with its Retry and link.
  const [bulk, setBulk] = useState<Report>(), [cards, setCards] = useState<Report>();
  const report = cards ?? bulk;
  const [saving, setSaving] = useState(new Set<number>());
  const singles = useRef(new Map<number, AbortController>());
  const errors = useRef(new Map<number, { row: InspirationResult; reason: string }>());
  const active = useRef<AbortController | null>(null);
  const canvasId = useRef<string | undefined>(undefined);

  useLayoutEffect(() => () => {
    active.current?.abort();
    for (const controller of singles.current.values()) controller.abort();
    singles.current.clear();
  }, []);

  function refresh() {
    invalidate();
    void client.invalidateQueries({ queryKey: ["inspiration"], exact: true });
  }

  // Keep one source of truth for links, including changes from background refetches.
  function updateIds(changes: Map<number, string | null>) {
    const queryKey = ["inspiration", collection.id];
    // A collection refresh started before the save can still carry the old link.
    void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData<InspirationCollection>(queryKey, (old) => old && ({
      ...old, results: old.results.map((r) => changes.has(r.index) ? { ...r, savedItemId: changes.get(r.index) ?? null } : r),
    }));
  }
  const save = (index: number, signal: AbortSignal) =>
    call(appPath(`/api/inspiration/${collection.id}/${index}/save`), saved, { method: "POST", signal });

  async function saveOne(row: InspirationResult) {
    const { index } = row;
    if (active.current || singles.current.has(index) || row.savedItemId) return;
    const controller = new AbortController();
    singles.current.set(index, controller);
    setSaving(new Set(singles.current.keys()));
    errors.current.delete(index);
    try {
      const { itemId } = await save(index, controller.signal);
      if (controller.signal.aborted || workspace !== appPath("/")) return;
      updateIds(new Map([[index, itemId]]));
      refresh();
    } catch (err) {
      if (!controller.signal.aborted && workspace === appPath("/")) errors.current.set(index, { row, reason: saveError(err) });
    } finally {
      singles.current.delete(index);
      if (!controller.signal.aborted && workspace === appPath("/")) {
        setSaving(new Set(singles.current.keys()));
        const failed = [...errors.current.values()];
        // Card saves also resolve failures left by a bulk save to the library.
        setBulk((last) => last?.destination === "library" ? undefined : last);
        setCards(failed.length ? {
          destination: "library", failed: failed.map((f) => f.row), message: failureMessage(failed.map((f) => f.reason)),
        } : undefined);
      }
    }
  }

  function dismiss() {
    errors.current.clear();
    if (cards) setCards(undefined);
    else setBulk(undefined);
  }

  async function run(destination: Destination, rows: InspirationResult[], retry = false) {
    if (active.current || singles.current.size || !rows.length || (typeof destination !== "string" && !acceptsSaves(destination))) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && workspace === appPath("/");
    active.current = controller;
    // A retry of failed card saves leaves the waiting bulk report in place.
    const waiting = retry && cards ? bulk : undefined;
    let receipt = retry ? report?.receipt : undefined;
    errors.current.clear();
    setCards(undefined);
    setBulk(waiting);
    const resolved = new Map<number, string>(), done = new Set<string>();
    const failures = new Map<number, string>(), placementErrors = new Map<string, string>();
    let cursor = 0, completed = 0, href: string | undefined, destinationError = "";
    let wrote = false;
    controller.signal.addEventListener("abort", () => { if (wrote) refresh(); }, { once: true });
    setProgress(`Saving 0 of ${rows.length}…`);

    async function worker() {
      while (current() && cursor < rows.length) {
        const { index, savedItemId } = rows[cursor++]!;
        // Retry revalidates even previously saved IDs. A deleted library item gets a new ID.
        if (savedItemId && !retry) resolved.set(index, savedItemId);
        else {
          try {
            const result = await save(index, controller.signal);
            if (!current()) return;
            wrote = true;
            resolved.set(index, result.itemId);
            updateIds(new Map([[index, result.itemId]]));
          } catch (err) { failures.set(index, saveError(err)); }
        }
        if (current()) setProgress(`Saving ${++completed} of ${rows.length}…`);
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
      if (!current()) return;
      // Keep collection order even when downloads finish out of order or two finds resolve to one item.
      const targets = [...new Set(rows.flatMap((r) => resolved.get(r.index) ?? []))];
      if (!targets.length) return;
      if (destination === "library") {
        for (const id of targets) done.add(id);
      } else if (destination === "canvas") {
        setProgress("Adding to canvas…");
        const { addPicksToCanvas, startCanvasWithPicks, StartCanvasError } = await import("@/canvas");
        for (const p of receipt?.picks ?? []) if (p.state === "placed") done.add(p.itemId);
        const remaining = targets.filter((id) => !done.has(id));
        while (current() && remaining.length) {
          setProgress(`Adding to canvas · ${targets.length - remaining.length} of ${targets.length}…`);
          const picks = remaining.splice(0, PICKED_REFS_MAX).map((itemId) => ({ itemId }));
          try {
            receipt = (canvasId.current
              ? await addPicksToCanvas(canvasId.current, picks, receipt)
              : await startCanvasWithPicks({ title: collection.brief.slice(0, 200), picks, receipt })).receipt;
          } catch (err) {
            if (!(err instanceof StartCanvasError)) throw err;
            receipt = err.receipt;
            for (const p of picks) placementErrors.set(p.itemId, err.message);
          }
          if (!current()) return;
          if (receipt.registered) canvasId.current = receipt.canvasId;
          for (const p of receipt.picks) {
            if (p.state === "placed") done.add(p.itemId);
            else if (p.reason && !placementErrors.has(p.itemId)) placementErrors.set(p.itemId, p.reason);
          }
        }
      } else {
        setProgress("Saving to board…");
        href = `/b/${encodeURIComponent(destination.id)}`;
        const saves = await api.save(destination.id, targets);
        if (!current()) {
          if (saves.length) refresh();
          return;
        }
        for (const s of saves) {
          if (s.boardId === destination.id && s.part === null && targets.includes(s.itemId)) done.add(s.itemId);
        }
        markSaved(destination.id, [...done]);
      }
    } catch (err) {
      destinationError = err instanceof Error ? err.message : "";
    } finally {
      active.current = null;
      if (current()) {
        setProgress("");
        if (destination === "canvas" && receipt?.registered) href = `/canvas/${receipt.canvasId}`;
        const failed = rows.filter((r) => !done.has(resolved.get(r.index) ?? ""));
        const count = rows.length - failed.length;
        const parts = [`${count} ${destination === "canvas" ? "placed" : destination === "library" ? "saved" : "saved to board"}`];
        if (resolved.size > count) {
          // Record the library outcome before discarding IDs rejected by the destination.
          const rejected = failed.filter((r) => resolved.has(r.index));
          const previous = retry ? 0 : rejected.filter((r) => r.savedItemId).length;
          if (previous) parts.unshift(`${previous} previously saved`);
          if (resolved.size > previous) parts.unshift(`${resolved.size - previous} saved to library`);
          updateIds(new Map(rejected.map((r) => [r.index, null])));
        }
        if (failed.length) parts.push(failureMessage(failed.map(({ index }) =>
          failures.get(index) ?? placementErrors.get(resolved.get(index) ?? "") ?? destinationError)));
        if (destination === "library") for (const row of failed) errors.current.set(row.index, { row, reason: failures.get(row.index) ?? "" });
        const next = { destination, failed, message: parts.join(" · "), href, receipt };
        if (!waiting) setBulk(next);
        else if (failed.length) setCards(next);
        refresh();
      } else if (wrote && !controller.signal.aborted) refresh();
    }
  }
  return { saving, saveOne, progress, report, run, dismiss };
}

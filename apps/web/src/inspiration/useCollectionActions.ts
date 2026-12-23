import { appPath, PICKED_REFS_MAX, type Board, type InspirationCollection, type InspirationResult } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { markSaved } from "@/agent-ui/thread/saved";
import type { StartCanvasReceipt } from "@/canvas";
import { api, call } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { acceptsSaves } from "@/library/types";

const saved = z.object({ itemId: z.string().min(1), already: z.boolean() });
type Destination = "library" | "canvas" | Board;
type Report = { destination: Destination; failed: InspirationResult[]; completed: number; href?: string };

export function useCollectionActions(collection: InspirationCollection) {
  const invalidate = useInvalidateLibrary(), client = useQueryClient();
  const workspace = appPath("/");
  const [ids, setIds] = useState(() => new Map(collection.results.flatMap((r) => r.savedItemId ? [[r.index, r.savedItemId] as const] : [])));
  const [progress, setProgress] = useState("");
  const [report, setReport] = useState<Report>();
  const active = useRef<AbortController | null>(null);
  const receipt = useRef<StartCanvasReceipt | undefined>(undefined);
  const memberships = useRef(new Map<string, Set<string>>());

  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  async function run(destination: Destination, rows: InspirationResult[]) {
    if (active.current || !rows.length || (typeof destination !== "string" && !acceptsSaves(destination))) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && workspace === appPath("/");
    active.current = controller;
    setReport(undefined);
    const resolved = new Map(ids), done = new Set<string>();
    let cursor = 0, completed = 0, href: string | undefined;
    setProgress(`Saving 0 of ${rows.length}…`);

    async function worker() {
      while (current() && cursor < rows.length) {
        const { index } = rows[cursor++]!;
        if (!resolved.has(index)) {
          try {
            const result = await call(appPath(`/api/inspiration/${collection.id}/${index}/save`), saved, { method: "POST", signal: controller.signal });
            if (!current()) return;
            resolved.set(index, result.itemId);
            setIds(new Map(resolved));
          } catch { /* Leave this index unresolved for retry. */ }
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
        for (const p of receipt.current?.picks ?? []) if (p.state === "placed") done.add(p.itemId);
        const remaining = targets.filter((id) => !done.has(id));
        while (current() && remaining.length) {
          setProgress(`Adding to canvas · ${targets.length - remaining.length} of ${targets.length}…`);
          const picks = remaining.splice(0, PICKED_REFS_MAX).map((itemId) => ({ itemId }));
          const previous = receipt.current;
          try {
            receipt.current = (previous?.registered
              ? await addPicksToCanvas(previous.canvasId, picks, previous)
              : await startCanvasWithPicks({ title: collection.brief.slice(0, 200), picks, receipt: previous })).receipt;
          } catch (err) {
            if (!(err instanceof StartCanvasError)) throw err;
            receipt.current = err.receipt;
          }
          if (!current()) return;
          for (const p of receipt.current.picks) if (p.state === "placed") done.add(p.itemId);
        }
      } else {
        setProgress("Saving to board…");
        href = `/b/${encodeURIComponent(destination.id)}`;
        const members = memberships.current.get(destination.id) ?? new Set<string>();
        for (const id of targets) if (members.has(id)) done.add(id);
        const missing = targets.filter((id) => !done.has(id));
        if (missing.length) {
          const saves = await api.save(destination.id, missing);
          if (!current()) return;
          for (const s of saves) {
            if (s.boardId === destination.id && s.part === null && missing.includes(s.itemId)) {
              members.add(s.itemId);
              done.add(s.itemId);
            }
          }
          memberships.current.set(destination.id, members);
          markSaved(destination.id, [...done]);
        }
      }
    } catch { /* Only confirmed writes count. Retry with the same destination and saved IDs. */ }
    finally {
      if (active.current === controller) {
        active.current = null;
        setProgress("");
        if (current()) {
          if (destination === "canvas" && receipt.current?.registered) href = `/canvas/${receipt.current.canvasId}`;
          const failed = rows.filter((r) => !done.has(resolved.get(r.index) ?? ""));
          setReport({ destination, failed, completed: rows.length - failed.length, href });
          invalidate();
          void client.invalidateQueries({ queryKey: ["inspiration"], exact: true });
        }
      }
    }
  }
  return { ids, progress, report, run, dismiss: () => setReport(undefined) };
}

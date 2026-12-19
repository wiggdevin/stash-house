import { appPath, HttpUrlSchema, MADE_BOARD_ID, type Board } from "@stash/schema";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { StartCanvasReceipt } from "@/canvas";
import { api } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { markSaved, useSaved } from "./thread/saved";
import type { TurnPart } from "./thread";

const webUrl = HttpUrlSchema.pipe(z.string().refine((raw) => {
  const url = new URL(raw);
  return url.protocol === "https:" && !url.username && !url.password;
}));
// Mirror the shared research contract until it is exported on main.
const sourceId = z.enum(["url", "web", "inspo", "awwwards", "21st"]);
const provenance = z.object({
  source: sourceId, query: z.string().max(500).nullable(),
  pageUrl: HttpUrlSchema.nullable(), retrievedAt: z.iso.datetime(),
  alsoFoundIn: z.array(sourceId).max(sourceId.options.length).optional(),
});
const row = z.object({
  id: z.string().regex(/^rr_[0-9a-f]{16}$/).optional(),
  provenance: provenance.optional(), savable: z.boolean().optional(),
  url: webUrl, title: z.string(), source: z.string(), snippet: z.string().optional(),
  imageUrl: webUrl.pipe(z.string().refine((raw) => {
    const { hostname, pathname } = new URL(raw);
    return hostname.includes(".") && !/(?:\.local|\.localhost|\.\d+)\.?$/i.test(hostname) && !/\.svgz?$/i.test(pathname);
  })).optional().catch(undefined), tags: z.array(z.string()).optional(),
});
export type ResearchResult = z.infer<typeof row>;

// Older tool results only have a count. Never reconstruct URLs from the
// assistant's prose or repeat an external search when opening a conversation.
export function researchOf(part: Extract<TurnPart, { kind: "tool" }>) {
  if (part.name !== "research_web" || part.status !== "ok" || !("research" in part)) return null;
  const parsed = z.object({ results: z.array(z.unknown()).max(50), warnings: z.array(z.string()).default([]) }).safeParse(part.research);
  if (!parsed.success) return null;
  const results = new Map<string, ResearchResult>();
  for (const value of parsed.data.results) {
    const r = row.safeParse(value);
    if (r.success && !results.has(r.data.url)) results.set(r.data.url, r.data);
  }
  return { results: [...results.values()], warnings: parsed.data.warnings };
}

const savedItem = z.object({ item: z.object({ id: z.string().min(1).max(200) }) });
async function saveResult(result: ResearchResult, signal: AbortSignal) {
  const response = await fetch(appPath("/api/agent/research"), {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: JSON.stringify({
      action: "save", url: result.url, resultId: result.id, provenance: result.provenance,
      title: result.title.trim().slice(0, 200) || undefined,
      tags: result.tags?.map((tag) => tag.trim().slice(0, 60)).filter(Boolean).slice(0, 30),
      notes: [result.source, result.snippet].filter(Boolean).join("\n").slice(0, 2000),
    }),
  });
  if (!response.ok) throw new Error("Could not save this reference.");
  return savedItem.parse(await response.json()).item.id;
}

export type ResearchAction = "save" | "place" | Board;
type Report = { action: ResearchAction; failed: ResearchResult[]; total: number };

export function useResearchActions(canvasId?: string) {
  const invalidate = useInvalidateLibrary(), boards = useSaved();
  const [ids, setIds] = useState(new Map<string, string>());
  const [receipt, setReceipt] = useState<StartCanvasReceipt>();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false), active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const placed = new Set(receipt?.picks.filter((p) => p.state === "placed").map((p) => p.itemId));

  async function run(action: ResearchAction, results: ResearchResult[]) {
    if (active.current || !results.length || results.some((r) => r.savable === false)) return;
    if (typeof action !== "string" && (action.origin !== "user" || action.id === MADE_BOARD_ID)) return;
    const controller = new AbortController(), workspace = appPath("/");
    active.current = controller;
    const current = () => !controller.signal.aborted && workspace === appPath("/");
    setBusy(true);
    setReport(undefined);
    const saved = new Map(ids);
    const done = new Set<string>();
    try {
      for (const result of results) {
        if (!current()) return;
        if (saved.has(result.url)) continue;
        try { saved.set(result.url, await saveResult(result, controller.signal)); }
        catch { /* Keep the missing URL retryable and continue with the rest. */ }
      }
      if (!current()) return;
      setIds(saved);
      // Several URLs can resolve to the same library item. Submit it only once.
      const targets = new Set(results.flatMap((r) => saved.get(r.url) ?? []));

      if (action === "place") {
        for (const id of targets) if (placed.has(id)) done.add(id);
        const picks = [...targets].filter((id) => !placed.has(id)).map((itemId) => ({ itemId }));
        if (picks.length) {
          const { addPicksToCanvas, startCanvasWithPicks, StartCanvasError } = await import("@/canvas");
          if (!current()) return;
          let next: StartCanvasReceipt;
          try {
            const target = canvasId ?? (receipt?.registered ? receipt.canvasId : undefined);
            next = (target ? await addPicksToCanvas(target, picks, receipt)
              : await startCanvasWithPicks({ title: "Web references", picks, receipt })).receipt;
          } catch (err) {
            if (!(err instanceof StartCanvasError)) throw err;
            next = err.receipt;
          }
          if (!current()) return;
          setReceipt(next);
          for (const p of next.picks) if (p.state === "placed" && targets.has(p.itemId)) done.add(p.itemId);
        }
      } else if (action !== "save") {
        for (const id of targets) if (boards.get(id)?.has(action.id)) done.add(id);
        const missing = [...targets].filter((id) => !done.has(id));
        if (missing.length) {
          const saves = await api.save(action.id, missing);
          if (!current()) return;
          const confirmed = saves.filter((s) => s.boardId === action.id && s.part === null && targets.has(s.itemId)).map((s) => s.itemId);
          markSaved(action.id, confirmed);
          for (const id of confirmed) done.add(id);
        }
      } else {
        for (const id of targets) done.add(id);
      }
    } catch {
      // Failed requests leave only unconfirmed targets outstanding.
    } finally {
      active.current = null;
      if (current()) {
        const failed = results.filter((r) => !done.has(saved.get(r.url) ?? ""));
        setReport({ action, failed, total: done.size + failed.length });
        setBusy(false);
        invalidate();
      }
    }
  }
  return { run, busy, report, ids, receipt, placed, clearReport: () => setReport(undefined) };
}

import { appPath, HttpUrlSchema, MADE_BOARD_ID, type Board } from "@stash/schema";
import { useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import type { StartCanvasReceipt } from "@/canvas";
import { api } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { markSaved } from "./thread/saved";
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
  // Deliberately omit imageUrl. Research has no app-served thumbnail yet.
  tags: z.array(z.string()).optional(),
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

export function useResearchActions(inWorkspace: () => boolean, canvasId?: string) {
  const invalidate = useInvalidateLibrary();
  const memberships = useRef(new Map<string, Set<string>>());
  const [ids, setIds] = useState(new Map<string, string>());
  const [receipt, setReceipt] = useState<StartCanvasReceipt>();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false), active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  const placed = new Set(receipt?.picks.filter((p) => p.state === "placed").map((p) => p.itemId));

  async function run(action: ResearchAction, results: ResearchResult[]) {
    if (active.current || !inWorkspace() || !results.length || results.some((r) => r.savable === false)) return;
    if (typeof action !== "string" && (action.origin !== "user" || action.id === MADE_BOARD_ID)) return;
    const controller = new AbortController();
    active.current = controller;
    const current = () => active.current === controller && !controller.signal.aborted && inWorkspace();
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
        const members = memberships.current.get(action.id) ?? new Set<string>();
        for (const id of targets) if (members.has(id)) done.add(id);
        const missing = [...targets].filter((id) => !done.has(id));
        if (missing.length) {
          const saves = await api.save(action.id, missing);
          if (!current()) return;
          const confirmed = saves.filter((s) => s.boardId === action.id && s.part === null && targets.has(s.itemId)).map((s) => s.itemId);
          markSaved(action.id, confirmed);
          for (const id of confirmed) { members.add(id); done.add(id); }
          memberships.current.set(action.id, members);
        }
      } else {
        for (const id of targets) done.add(id);
      }
    } catch {
      // Failed requests leave only unconfirmed targets outstanding.
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
        if (inWorkspace()) {
          const failed = results.filter((r) => !done.has(saved.get(r.url) ?? ""));
          setReport({ action, failed, total: done.size + failed.length });
          invalidate();
        }
      }
    }
  }
  return { run, busy, report, ids, receipt, placed, clearReport: () => setReport(undefined) };
}

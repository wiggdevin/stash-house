"use client";
import { getFrame, layerSourceFor, type LayerSourceItem } from "@stash/doc";
import { appPath, mediaUrl, type LivePanelNode, type MediaRef } from "@stash/schema";
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { PanelAnswer } from "@/genui/host";
import { STORYBOARD_INTENTS, type StoryboardIntentName } from "@/genui/intents";
import { StoryboardContext, type StillChoice, type StoryboardHost, type StoryboardStatus } from "@/genui/lib/storyboard/host";
import { readStoryboardPanel, storyboardFrameIds, storyboardProgram } from "@/genui/lib/storyboard/source";
import { usePicks } from "../picks";
import { coverageFlags } from "./coverage";
import type { StoryboardIntentCtx } from "./intents";
import { useBoard } from "./store";

const StoryboardRenderer = lazy(() => import("@/genui/lib/storyboard/library"));
const NO_DOC = new Y.Doc();
const loading = <p className="text-xs text-muted-foreground">Preparing panel…</p>;

function useNamedMake(doc: Y.Doc | null, ids: readonly string[]): string | null {
  const key = ids.join(",");
  const sub = useCallback((l: () => void) => { if (!doc) return () => {}; doc.on("update", l); return () => doc.off("update", l); }, [doc]);
  const get = useCallback(() => {
    if (!doc || !key) return null;
    for (const id of key.split(",")) { const f = getFrame(doc, id); if (f?.makeType === "storyboard" && f.makeId) return f.makeId; }
    return null;
  }, [doc, key]);
  return useSyncExternalStore(sub, get, () => null);
}

function usePickItems(canvasId: string | null, on: boolean) {
  const picks = usePicks(canvasId ?? "");
  const [items, setItems] = useState<ReadonlyMap<string, LayerSourceItem | null>>(new Map());
  const ids = on ? [...new Set(picks.map((p) => p.itemId))].join(",") : "";
  useEffect(() => {
    if (!ids) return;
    const c = new AbortController();
    void Promise.all(ids.split(",").map(async (id) => {
      const r = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`), { signal: c.signal }).catch(() => null);
      const j = (await r?.json().catch(() => null)) as { item?: LayerSourceItem } | null;
      return [id, j?.item?.id === id ? j.item : null] as const;
    })).then((rows) => !c.signal.aborted && setItems(new Map(rows)));
    return () => c.abort();
  }, [ids]);
  return useMemo(() => {
    const loaded: { item: LayerSourceItem; part: string | null }[] = [], choices: StillChoice[] = [];
    if (!on) return { loaded, choices, pending: false };
    let pending = false;
    const local = (m: MediaRef | undefined | null) => (m && m.root !== "remote" ? mediaUrl(m) : null);
    for (const p of picks) {
      const item = items.get(p.itemId), part = p.part ?? null;
      if (item === undefined) { pending = true; continue; }
      if (!item) { choices.push({ itemId: p.itemId, part, title: p.itemId, thumb: null, why: "This item could not be loaded." }); continue; }
      const src = layerSourceFor(item, part);
      const thumb = local(item.cover?.media) ?? (typeof src !== "string" && src.mediaKind === "image" ? local(src.media) : null);
      choices.push({ itemId: item.id, part, title: item.title ?? "", thumb, why: typeof src === "string" ? src : null });
      if (typeof src !== "string") loaded.push({ item, part });
    }
    return { loaded, choices, pending };
  }, [on, picks, items]);
}

export function StoryboardPanelHost({
  doc, canvasId, source, program, focusNodes, locked = false, pinned = false,
}: { doc: Y.Doc | null; canvasId: string | null; source: string; program: string; focusNodes?: (ids: readonly string[]) => void; locked?: boolean; pinned?: boolean }) {
  const answer = useContext(PanelAnswer);
  const panel = useMemo(() => readStoryboardPanel(source), [source]);
  const named = useMemo(() => (panel ? storyboardFrameIds(panel) : []), [panel]);
  const makeId = useNamedMake(doc, named);
  const raw = useBoard(doc ?? NO_DOC, doc ? makeId : null);
  const { loaded, choices, pending } = usePickItems(canvasId, panel?.root === "ShotStillPicker");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StoryboardStatus | null>(null);
  const seq = useRef(0);
  const board = makeId && raw.shots.length ? { makeId, ...raw } : null;
  const missing = !doc ? "Open the canvas this storyboard is on to see its shots." : !board ? "The shots this panel names are not on this canvas." : null;
  const say = (tone: StoryboardStatus["tone"], text: string) => setStatus({ tone, text, seq: ++seq.current });

  const host: StoryboardHost = {
    board, missing, named: board ? named.filter((id) => raw.shots.some((s) => s.id === id)) : [],
    flags: board && panel?.root === "CoverageFlags" ? coverageFlags(board.shots) : [],
    picks: choices, picksLoading: pending, canAnswer: !!answer,
    answerWhy: answer ? null : pinned ? "Open chat to make these shots." : "Wait for the reply to finish.",
    busy, status,
    act(name: StoryboardIntentName, payload: Record<string, unknown>) {
      if (busy) return;
      if (locked) return say("error", "This panel is locked. Unlock it first.");
      if (name !== "storyboard.create" && (!doc || !board)) return say("error", missing ?? "This board is not here.");
      const ctx: StoryboardIntentCtx = { doc: doc as Y.Doc, makeId: board?.makeId ?? "", answer: answer ?? undefined, focus: focusNodes ? (ids) => focusNodes(ids) : undefined, picks: loaded };
      const r = STORYBOARD_INTENTS[name](payload, ctx);
      if (r instanceof Promise) { setBusy(true); void r.then((x) => say(x.ok ? "ok" : "error", x.ok ? x.status : x.reason)).finally(() => setBusy(false)); }
      else say(r.ok ? "ok" : "error", r.ok ? r.status : r.reason);
    },
  };
  return <StoryboardContext.Provider value={host}><Suspense fallback={loading}><StoryboardRenderer program={program} /></Suspense></StoryboardContext.Provider>;
}

export function StoryboardLivePanel({ doc, canvasId, panel, focusNodes }: { doc: Y.Doc; canvasId: string | null; panel: LivePanelNode; focusNodes?: (ids: readonly string[]) => void }) {
  const program = storyboardProgram(panel.source);
  return program
    ? <StoryboardPanelHost doc={doc} canvasId={canvasId} source={panel.source} program={program} focusNodes={focusNodes} locked={panel.locked} pinned />
    : <p className="text-xs text-muted-foreground">This panel needs a newer version of the app.</p>;
}

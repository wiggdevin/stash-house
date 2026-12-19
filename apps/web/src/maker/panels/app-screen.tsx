"use client";
import { LOCAL } from "@stash/doc";
import { appPath, mediaUrl, type MediaRef } from "@stash/schema";
import { Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BrokenLinks, FlowMap, LinkPicker, ReferenceShortlist, ScreenStates, SECONDARY, type RefItem } from "@/genui/lib/app/parts";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { FootBar } from "@/maker-canvas/panel-slot";
import { splitStateName, type AppState } from "../app/flow";
import { appIntents, type AppIntentCtx } from "../app/intents";
import { useFlow } from "../app/use-flow";
import { Group } from "../brand/ui";
import { addPick, usePicks } from "../picks";
import type { MakerPanel, MakerPanelProps } from "../types";
import { ExportStatus, MakePanelShell, postMakeExport } from "./shared";

function usePickItems(ids: readonly string[]): ReadonlyMap<string, RefItem> {
  const [items, setItems] = useState<ReadonlyMap<string, RefItem>>(new Map());
  const key = ids.join(",");
  useEffect(() => {
    const c = new AbortController();
    Promise.all((key ? key.split(",") : []).map(async (id): Promise<RefItem | null> => {
      const r = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`), { signal: c.signal }).catch(() => null);
      const it = ((await r?.json().catch(() => null)) as { item?: { id: string; kind: string; title?: string; cover?: { media?: MediaRef; width?: number; height?: number } | null } } | null)?.item;
      if (!it) return null;
      const m = it.cover?.media;
      return { id: it.id, kind: it.kind, title: it.title ?? "", cover: m && m.root !== "remote" ? mediaUrl(m) : null, width: it.cover?.width ?? null, height: it.cover?.height ?? null };
    })).then((all) => !c.signal.aborted && setItems(new Map(all.filter((x): x is RefItem => !!x).map((x) => [x.id, x]))));
    return () => c.abort();
  }, [key]);
  return items;
}

function Flow({ canvasId, doc, frame, selectedNodeIds, focusNodes, makeId }: MakerPanelProps & { makeId: string }) {
  const flow = useFlow(doc, makeId);
  const picks = usePicks(canvasId);
  const items = usePickItems(useMemo(() => picks.map((p) => p.itemId), [picks]));
  const [status, setStatus] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const screen = flow.screens.find((s) => s.id === frame.id) ?? frame;
  const kids = flow.kids.get(screen.id) ?? [];
  const node = selectedNodeIds.length === 1 ? (kids.find((n) => n.id === selectedNodeIds[0]) ?? null) : null;
  const outLinks = useMemo(() => { const m = new Map<string, number>(); flow.links.forEach((l) => m.set(l.fromFrameId, (m.get(l.fromFrameId) ?? 0) + 1)); return m; }, [flow.links]);
  const base = splitStateName(screen.name).base;
  const have = new Set<AppState>(flow.screens.map((s) => splitStateName(s.name)).filter((s) => s.base === base && s.state).map((s) => s.state!));
  const ctx: AppIntentCtx = {
    doc, canvasId, makeId, focus: focusNodes ? (ids) => focusNodes(ids) : undefined,
    exportFlow: async (format, scale) => { const r = await postMakeExport(makeId, "app/flow-sheet", "flow sheet", { format, scale }); const text = `Flow sheet ready (${format.toUpperCase()})`; setStatus({ text, url: r.url }); return text; },
  };
  const report = (r: { ok: true; status: string } | { ok: false; reason: string }) => setStatus(r.ok ? { text: r.status } : { text: r.reason, error: true });
  const clearBroken = () => {
    let cleared = 0; const blocked: string[] = [];
    doc.transact(() => {
      for (const link of flow.broken) {
        if (appIntents["app.link"]({ nodeId: link.nodeId, toFrameId: null }, ctx).ok) cleared++;
        else {
          const source = flow.screens.find((f) => f.id === link.frameId);
          const layer = flow.kids.get(link.frameId)?.find((n) => n.id === link.nodeId);
          blocked.push(source?.locked ? `“${source.name}”` : `“${layer?.name || "Layer"}” on “${source?.name || "Screen"}”`);
        }
      }
    }, LOCAL);
    const unlock = blocked.length ? ` Unlock ${[...new Set(blocked)].join(", ")} to clear the remaining ${blocked.length === 1 ? "link" : "links"}.` : "";
    setStatus({ text: `Cleared ${cleared} broken ${cleared === 1 ? "link" : "links"}.${unlock}`, error: blocked.length > 0 });
  };
  const exportFlow = async (format: "png" | "pdf") => {
    setBusy(format); setStatus({ text: "Rendering the flow sheet…" });
    const r = await appIntents["app.exportFlow"]({ format, scale: 1 }, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };
  const n = flow.screens.length;
  return (
    <div data-testid="app-flow" data-screens={n}>
      <Group label={`Flow · ${n} ${n === 1 ? "screen" : "screens"} · ${flow.links.length} ${flow.links.length === 1 ? "link" : "links"}`}>
        <FlowMap screens={flow.screens} kids={flow.kids} current={screen.id} links={outLinks} onFocus={focusNodes ? (id) => report(appIntents["app.focusScreen"]({ frameId: id }, ctx)) : undefined} />
        <BrokenLinks count={flow.broken.length} onClear={clearBroken} />
      </Group>
      <Group label="Link"><LinkPicker node={node} screens={flow.screens} from={screen} onLink={(to) => node && report(appIntents["app.link"]({ nodeId: node.id, toFrameId: to }, ctx))} /></Group>
      <Group label={`States of ${base}`}><ScreenStates have={have} disabled={!!screen.locked} onAdd={(state) => report(appIntents["app.addState"]({ frameId: screen.id, state }, ctx))} /></Group>
      <ItemDrop label="Screen references" onItems={(refs) => refs.forEach((item) => addPick(canvasId, { itemId: item.id, part: null, role: "component" }))}>
        <Group label="References"><ReferenceShortlist picks={picks.slice(-6)} items={items} busy={busy} onPlace={(item) => { setBusy(item.id); report(appIntents["app.placeReference"]({ frameId: screen.id, item }, ctx)); setBusy(null); }} /></Group>
      </ItemDrop>
      <FootBar doc={doc} inPlace="sticky -bottom-4 -mx-4 -mb-4" className="flex flex-wrap items-center gap-2 border-t border-white/[.06] bg-[#151515] px-4 pt-3 pb-4">
        <button type="button" data-testid="app-play" className={cn(PANEL_BUTTON, "inline-flex items-center gap-1.5")} disabled={!n} onClick={() => report(appIntents["app.play"]({}, ctx))}><Play aria-hidden className="size-3.5" fill="currentColor" /> Play flow</button>
        <button type="button" data-testid="app-export" aria-busy={busy === "png" || undefined} disabled={busy === "png" || busy === "pdf"} className={SECONDARY} onClick={() => void exportFlow("png")}>{busy === "png" ? "Exporting…" : "Export flow sheet"}</button>
        <button type="button" data-testid="app-export-pdf" aria-label="Export flow sheet as PDF" disabled={busy === "png" || busy === "pdf"} className={SECONDARY} onClick={() => void exportFlow("pdf")}>{busy === "pdf" ? "…" : "PDF"}</button>
        <ExportStatus status={status} testId="app-status" link={status?.url && <ScopedAnchor href={status.url} target="_blank" rel="noreferrer" data-testid="app-sheet-link" className="text-[#fdfdfd] inline-flex items-center underline underline-offset-2 max-sm:min-h-11 pointer-coarse:min-h-11 max-sm:px-2 pointer-coarse:px-2">Open</ScopedAnchor>} />
      </FootBar>
    </div>
  );
}

export const Panel: MakerPanel = (props) => (
  <MakePanelShell key={props.frame.makeId ?? props.frame.id} props={props} testId="maker-panel-app-screen" title="App screens" prefix="app" fallback="This flow could not start." starting="Starting the flow…">
    {(makeId) => <Flow {...props} makeId={makeId} />}
  </MakePanelShell>
);

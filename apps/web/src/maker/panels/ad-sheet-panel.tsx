"use client";
import { getFrame, getLivePanel, LOCAL, setFrameMake, setLivePanelState } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import { AdSpecSchema, AdTemplateIdSchema, type AdTemplateId } from "@stash/schema";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import { dispatchIntent } from "@/genui/intents";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import { readAdSheet } from "@/genui/lib/ad/source";
import { applyPlan } from "../brand/apply";
import { readAd } from "../brand/read";
import { kitsOnCanvas, planAd, type AdInputs } from "../brand/use-ad";
import { useDocTick } from "../clip/ui";
import { makeActionsApi } from "../make-actions-api";
import { AdRenderer, fillTiles, previewTiles } from "./ad-sheet";

type SheetStyle = { colors: string; fontItemId: string; fonts: FontOption[] };
export const AUTO_STYLE: SheetStyle = { colors: "auto", fontItemId: "auto", fonts: [] };

export function adSheetBlock(doc: Y.Doc | null, frameId: string | null, pinned: boolean): string | null {
  if (!doc) return "Open a canvas to compare these layouts.";
  const frame = frameId ? getFrame(doc, frameId) : null;
  if (!frame) return pinned ? (frameId ? "Its frame was deleted" : "No ad frame to apply to") : "Select an ad frame to compare these layouts.";
  if (frame.makeType !== "ad") return pinned ? "These layouts apply to ad frames only" : "Select an ad frame to compare these layouts.";
  return frame.locked ? "This frame is locked. Unlock it to apply a layout." : null;
}

const panelBlock = (doc: Y.Doc, id: string | null | undefined) => {
  if (!id) return null;
  const p = getLivePanel(doc, id);
  return !p ? "This panel was removed." : p.locked ? "The panel is locked." : null;
};

export async function sheetStyle(doc: Y.Doc, frameId: string): Promise<SheetStyle> {
  const makeId = getFrame(doc, frameId)?.makeId;
  const make = makeId ? await makeActionsApi.get(makeId) : null;
  const spec = make?.makeType === "ad" ? AdSpecSchema.safeParse(make.spec) : null;
  if (!make || !spec?.success) return AUTO_STYLE;
  const kit = spec.data.brandMakeId ? kitsOnCanvas(doc).find((k) => k.makeId === spec.data.brandMakeId) : undefined;
  if (spec.data.brandMakeId && !kit) throw new Error("This ad's brand kit is no longer on this canvas. Restore the kit frame, or pick other colours in the ad panel and update the ad.");
  const palette = kit ? undefined : make.madeFrom.find((m) => m.role === "palette")?.itemId;
  const { family, fontItemId } = spec.data.font;
  return { colors: kit ? `kit:${kit.frameId}` : palette ? `item:${palette}` : "auto", fontItemId: fontItemId ?? "auto", fonts: fontItemId ? [{ itemId: fontItemId, family }] : [] };
}

const sheetInputs = (doc: Y.Doc, frameId: string, headline: string, style: Pick<SheetStyle, "colors" | "fontItemId"> = AUTO_STYLE): AdInputs => {
  const on = readAd(doc, frameId);
  return { headline, subline: on.subline, cta: on.cta, templateId: on.templateId, backgroundItemId: on.backgroundItemId, componentItemIds: on.componentItemIds, colors: style.colors, fontItemId: style.fontItemId };
};

export function AdSheetPanel({ doc, frameId, canvasId, source, program, pinned = false, panelId = null }: { doc: Y.Doc; frameId: string | null; canvasId: string | null; source: string; program: string; pinned?: boolean; panelId?: string | null }) {
  useDocTick(doc);
  const props = useMemo(() => readAdSheet(source), [source]);
  const frame = frameId ? getFrame(doc, frameId) : null;
  const adFrame = frame?.makeType === "ad" ? frame : null;
  const [tiles, setTiles] = useState<ReadonlyMap<AdTemplateId, AdSheetTile>>(new Map());
  const [busy, setBusy] = useState<AdTemplateId | null>(null);
  const [applied, setApplied] = useState<{ frameId: string; templateId: AdTemplateId } | null>(null);
  const [status, setStatus] = useState("");
  const running = useRef(false);
  const [fid, tw, th] = [adFrame?.id ?? null, adFrame?.width, adFrame?.height];
  const onFrame = fid ? readAd(doc, fid) : null;
  const content = onFrame ? JSON.stringify([onFrame.subline, onFrame.cta, onFrame.backgroundItemId, onFrame.componentItemIds]) : "";

  useEffect(() => {
    if (!props) return void setTiles(new Map());
    if (!fid || !tw || !th) return void setTiles(fillTiles(props.templates, { status: "error", message: "No frame" }));
    let live = true;
    setTiles(fillTiles(props.templates, { status: "loading" }));
    sheetStyle(doc, fid)
      .then((style) => previewTiles(doc, { source, inputs: sheetInputs(doc, fid, props.headline, style) }, props.templates, { width: tw, height: th }, style.fonts))
      .then(({ tiles }) => live && setTiles(tiles))
      .catch(() => live && setTiles(fillTiles(props.templates, { status: "error", message: "No preview" })));
    return () => { live = false; };
  }, [doc, source, props, fid, tw, th, content]);

  const adLayout = (templateId: AdTemplateId) => {
    if (!props || !fid) return;
    const target = fid;
    running.current = true; setBusy(templateId);
    void (async () => {
      try {
        if (!getFrame(doc, target)?.makeId && !canvasId) throw new Error("Open the canvas this frame is on to apply a layout.");
        const style = await sheetStyle(doc, target);
        const p = await planAd(doc, canvasId ?? "", { id: target }, { ...sheetInputs(doc, target, props.headline, style), templateId }, style.fonts);
        const stop = panelBlock(doc, panelId) ?? adSheetBlock(doc, target, pinned);
        if (stop) throw new Error(stop);
        let kept = 0;
        doc.transact(() => {
          if (p.newMake && p.makeId) setFrameMake(doc, target, p.makeId, LOCAL);
          kept = applyPlan(doc, target, "ad.", p.background, p.plan).kept;
          if (panelId) setLivePanelState(doc, panelId, { appliedFrameId: target, appliedTemplate: templateId }, LOCAL);
        }, LOCAL);
        if (!panelId) setApplied({ frameId: target, templateId });
        setStatus(`Applied to “${getFrame(doc, target)?.name ?? "the frame"}”. Cmd+Z undoes it.${kept ? ` ${kept} locked node${kept === 1 ? "" : "s"} kept.` : ""}`);
      } catch (e) { setStatus(e instanceof Error ? e.message : "The layout could not be applied."); }
      finally { running.current = false; setBusy(null); }
    })();
  };

  const pState = panelId ? getLivePanel(doc, panelId)?.state : undefined;
  const parsedT = AdTemplateIdSchema.safeParse(pState?.appliedTemplate);
  const curApplied = panelId ? (parsedT.success && typeof pState?.appliedFrameId === "string" ? { frameId: pState.appliedFrameId, templateId: parsedT.data } : null) : applied;
  const host: AdSheetHost = {
    target: adFrame ? { name: adFrame.name, width: adFrame.width, height: adFrame.height } : null,
    tiles, busy, blocked: panelBlock(doc, panelId) ?? adSheetBlock(doc, frameId, pinned),
    applied: curApplied?.frameId === fid ? curApplied.templateId : null,
    status: status || "One click applies a layout to this frame.",
    apply(templateId) {
      if (running.current || !props?.templates.includes(templateId)) return;
      const stop = panelBlock(doc, panelId);
      if (stop) return void setStatus(stop);
      try { setStatus(dispatchIntent({ kind: "apply_ad_layout", templateId }, { doc, frameId: fid, answer: null, adLayout })); }
      catch (e) { setStatus(e instanceof Error ? e.message : "The layout could not be applied."); }
    },
  };

  return <AdSheetContext.Provider value={host}><Suspense fallback={<p className="text-xs text-muted-foreground">Preparing panel…</p>}><AdRenderer program={program} /></Suspense></AdSheetContext.Provider>;
}

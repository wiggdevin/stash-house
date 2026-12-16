"use client";
/**
 * An ad contact sheet outside the ad maker panel (slice 2x): in a chat turn (the agent's `AdContactSheet`) it acts on
 * the selected ad frame; pinned on the canvas it acts on the frame it is bound to. Previews come from the frame's
 * current ad (`readAd`, and its make's colours and font: `sheetStyle`) with the sheet's headline, and never write. A tile click goes through the closed
 * `apply_ad_layout` intent, then the ad panel's own plan and apply steps (origin local-user, locked nodes kept).
 */
import { getFrame, getLivePanel, LOCAL, setFrameMake, setLivePanelState } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import { AdSpecSchema, AdTemplateIdSchema, type AdTemplateId } from "@stash/schema";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import { dispatchIntent } from "@/genui/intents";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import { readAdSheet } from "@/genui/lib/ad/source";
import { applyPlan } from "../brand/apply";
import { readAd } from "../brand/read";
import { kitsOnCanvas, planAd, type AdInputs } from "../brand/use-ad";
import { makeActionsApi } from "../make-actions-api";
import { previewTiles, useDocTick } from "./ad-sheet";

const AdRenderer = lazy(() => import("@/genui/lib/ad/library"));
const loading = <p className="text-xs text-muted-foreground">Preparing panel…</p>;

/** Why the sheet cannot apply to this frame now, or null. Never an id. */
export function adSheetBlock(doc: Y.Doc | null, frameId: string | null, pinned: boolean): string | null {
  if (!doc) return "Open a canvas to compare these layouts.";
  const frame = frameId ? getFrame(doc, frameId) : null;
  if (!frame) return pinned ? (frameId ? "Its frame was deleted" : "No ad frame to apply to") : "Select an ad frame to compare these layouts.";
  if (frame.makeType !== "ad") return pinned ? "These layouts apply to ad frames only" : "Select an ad frame to compare these layouts.";
  if (frame.locked) return "This frame is locked. Unlock it to apply a layout.";
  return null;
}

/** Why a pinned sheet must not apply now (its panel was locked or removed), or null. */
export function panelBlock(doc: Y.Doc, panelId: string | null | undefined): string | null {
  if (!panelId) return null;
  const p = getLivePanel(doc, panelId);
  if (!p) return "This panel was removed.";
  return p.locked ? "The panel is locked." : null;
}

/** The layout a pinned sheet last applied, from its shared panel state (every peer sees the same), or null. */
export function sharedApplied(doc: Y.Doc, panelId: string | null | undefined): { frameId: string; templateId: AdTemplateId } | null {
  const state = panelId ? getLivePanel(doc, panelId)?.state : undefined;
  const t = AdTemplateIdSchema.safeParse(state?.appliedTemplate);
  return t.success && typeof state?.appliedFrameId === "string" ? { frameId: state.appliedFrameId, templateId: t.data } : null;
}

export type SheetStyle = { colors: string; fontItemId: string; fonts: FontOption[] };
export const AUTO_STYLE: SheetStyle = { colors: "auto", fontItemId: "auto", fonts: [] };

/**
 * The colours and font the frame's ad was made with, read from its make's spec (the nodes do not say which kit they
 * came from), so a layout change keeps them (audit 2026-12-15). "auto" for an ad with no make or no spec. Throws when
 * the make cannot be read, or when the ad's brand kit frame is no longer on this canvas: a layout without the kit would
 * drop it from the stored ad (review round 1, WARN 6).
 */
export async function sheetStyle(doc: Y.Doc, frameId: string): Promise<SheetStyle> {
  const makeId = getFrame(doc, frameId)?.makeId;
  const make = makeId ? await makeActionsApi.get(makeId) : null;
  const spec = make?.makeType === "ad" ? AdSpecSchema.safeParse(make.spec) : null;
  if (!make || !spec?.success) return AUTO_STYLE;
  const kit = spec.data.brandMakeId ? kitsOnCanvas(doc).find((k) => k.makeId === spec.data.brandMakeId) : undefined;
  if (spec.data.brandMakeId && !kit) throw new Error("This ad's brand kit is no longer on this canvas. Restore the kit frame, or pick other colours in the ad panel and update the ad.");
  const palette = kit ? undefined : make.madeFrom.find((m) => m.role === "palette")?.itemId;
  const { family, fontItemId } = spec.data.font;
  return {
    colors: kit ? `kit:${kit.frameId}` : palette ? `item:${palette}` : "auto",
    fontItemId: fontItemId ?? "auto",
    fonts: fontItemId ? [{ itemId: fontItemId, family }] : [],
  };
}

/** The ad panel inputs for one frame: what is on it now, with the sheet's headline and the ad's style. */
export function sheetInputs(doc: Y.Doc, frameId: string, headline: string, style: Pick<SheetStyle, "colors" | "fontItemId"> = AUTO_STYLE): AdInputs {
  const on = readAd(doc, frameId);
  return { headline, subline: on.subline, cta: on.cta, templateId: on.templateId, backgroundItemId: on.backgroundItemId, componentItemIds: on.componentItemIds, colors: style.colors, fontItemId: style.fontItemId };
}

export function AdSheetPanel({
  doc,
  frameId,
  canvasId,
  source,
  program,
  pinned = false,
  panelId = null,
}: {
  doc: Y.Doc;
  frameId: string | null;
  canvasId: string | null;
  source: string;
  program: string;
  pinned?: boolean;
  /** The pinned live panel: its lock is checked before an apply and its state holds the applied layout. */
  panelId?: string | null;
}) {
  useDocTick(doc);
  const props = useMemo(() => readAdSheet(source), [source]);
  const frame = frameId ? getFrame(doc, frameId) : null;
  const adFrame = frame?.makeType === "ad" ? frame : null;
  const blocked = panelBlock(doc, panelId) ?? adSheetBlock(doc, frameId, pinned);
  const [tiles, setTiles] = useState<ReadonlyMap<AdTemplateId, AdSheetTile>>(new Map());
  const [busy, setBusy] = useState<AdTemplateId | null>(null);
  const [applied, setApplied] = useState<{ frameId: string; templateId: AdTemplateId } | null>(null);
  const [status, setStatus] = useState("");
  const running = useRef(false);
  const fid = adFrame?.id ?? null;
  const tw = adFrame?.width;
  const th = adFrame?.height;
  // The frame's ad content the previews are built from (read each render), so an edit draws them again (audit 2026-12-15).
  // The layout is left out: each tile sets its own.
  const onFrame = fid ? readAd(doc, fid) : null;
  const content = onFrame ? JSON.stringify([onFrame.subline, onFrame.cta, onFrame.backgroundItemId, onFrame.componentItemIds]) : "";

  useEffect(() => {
    if (!props) return void setTiles(new Map());
    // No frame to draw for: say so on each tile instead of a preview that never arrives.
    if (!fid || !tw || !th) return void setTiles(new Map(props.templates.map((t) => [t, { status: "error", message: "No frame" }] as const)));
    let live = true;
    setTiles(new Map(props.templates.map((t) => [t, { status: "loading" }] as const)));
    sheetStyle(doc, fid)
      .then((style) => previewTiles(doc, { source, inputs: sheetInputs(doc, fid, props.headline, style) }, props.templates, { width: tw, height: th }, style.fonts))
      .then(({ tiles }) => live && setTiles(tiles))
      .catch(() => live && setTiles(new Map(props.templates.map((t) => [t, { status: "error", message: "No preview" }] as const))));
    return () => {
      live = false;
    };
  }, [doc, source, props, fid, tw, th, content]);

  const adLayout = (templateId: AdTemplateId) => {
    if (!props || !fid) return;
    const target = fid;
    running.current = true;
    setBusy(templateId);
    void (async () => {
      try {
        const f = getFrame(doc, target);
        if (!f?.makeId && !canvasId) throw new Error("Open the canvas this frame is on to apply a layout.");
        const style = await sheetStyle(doc, target);
        const p = await planAd(doc, canvasId ?? "", { id: target }, { ...sheetInputs(doc, target, props.headline, style), templateId }, style.fonts);
        // The panel or the frame may have been locked while the plan was on its way (review 2z W5).
        const stop = panelBlock(doc, panelId) ?? adSheetBlock(doc, target, pinned);
        if (stop) throw new Error(stop);
        let kept = 0;
        // One transaction: the layout and the shared "applied" mark land (and undo) together (review 2z W6).
        doc.transact(() => {
          if (p.newMake && p.makeId) setFrameMake(doc, target, p.makeId, LOCAL);
          kept = applyPlan(doc, target, "ad.", p.background, p.plan).kept;
          if (panelId) setLivePanelState(doc, panelId, { appliedFrameId: target, appliedTemplate: templateId }, LOCAL);
        }, LOCAL);
        if (!panelId) setApplied({ frameId: target, templateId });
        setStatus(`Applied to “${getFrame(doc, target)?.name ?? "the frame"}”. Cmd+Z undoes it.${kept ? ` ${kept} locked node${kept === 1 ? "" : "s"} kept.` : ""}`);
      } catch (e) {
        setStatus(e instanceof Error ? e.message : "The layout could not be applied.");
      } finally {
        running.current = false;
        setBusy(null);
      }
    })();
  };

  const host: AdSheetHost = {
    target: adFrame ? { name: adFrame.name, width: adFrame.width, height: adFrame.height } : null,
    tiles,
    blocked,
    busy,
    applied: ((a) => (a && a.frameId === fid ? a.templateId : null))(panelId ? sharedApplied(doc, panelId) : applied),
    status: status || "One click applies a layout to this frame.",
    apply(templateId) {
      if (running.current || !props?.templates.includes(templateId)) return;
      const stop = panelBlock(doc, panelId);
      if (stop) return void setStatus(stop);
      try {
        setStatus(dispatchIntent({ kind: "apply_ad_layout", templateId }, { doc, frameId: fid, answer: null, adLayout }));
      } catch (e) {
        setStatus(e instanceof Error ? e.message : "The layout could not be applied.");
      }
    },
  };

  return (
    <AdSheetContext.Provider value={host}>
      <Suspense fallback={loading}>
        <AdRenderer program={program} />
      </Suspense>
    </AdSheetContext.Provider>
  );
}

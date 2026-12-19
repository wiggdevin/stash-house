"use client";
import { getFrame } from "@stash/doc";
import { buildAdSpec, composeAd, defaultTemplate } from "@stash/maker/ad";
import type { FontOption } from "@stash/maker/brand";
import { BrandKitSpecSchema, type AdTemplateId, type FrameNode } from "@stash/schema";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { PanelBoundary } from "@/genui/PanelBoundary";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import { adLibraryId, adProgram, adSheetSource, adVersion, readAdSheet } from "@/genui/lib/ad/source";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { loadSources } from "../brand/data";
import { kitEdit, onKitEdits } from "../brand/kit-edits";
import { kitsOnCanvas, type AdInputs, type ComparedKit, type useAd } from "../brand/use-ad";
import { useDocTick } from "../clip/ui";
import { makeActionsApi } from "../make-actions-api";

export type SheetProposal = { seq: number; libraryId: string; version: number; source: string; frameId: string; frameName: string; inputs: AdInputs; applied: AdTemplateId | null };
const sheets = new Map<string, SheetProposal>();
const listeners = new Map<string, Set<() => void>>();
let seq = 0;
const emit = (id: string) => listeners.get(id)?.forEach((fn) => fn());
export const getSheet = (id: string): SheetProposal | null => sheets.get(id) ?? null;
export function proposeSheet(id: string, sheet: Omit<SheetProposal, "seq" | "applied">): SheetProposal {
  const next = { ...sheet, inputs: { ...sheet.inputs, componentItemIds: [...sheet.inputs.componentItemIds] }, seq: ++seq, applied: null };
  sheets.set(id, next); emit(id); return next;
}
export function markApplied(id: string, sheetSeq: number, templateId: AdTemplateId): void {
  const cur = sheets.get(id);
  if (cur?.seq === sheetSeq) { sheets.set(id, { ...cur, applied: templateId }); emit(id); }
}
export const clearSheet = (id: string): void => { if (sheets.delete(id)) emit(id); };
const useSheet = (id: string) => useSyncExternalStore(
  (fn) => { const set = listeners.get(id) ?? new Set(); set.add(fn); listeners.set(id, set); return () => set.delete(fn); },
  () => getSheet(id), () => null,
);

export const AdRenderer = lazy(() => import("@/genui/lib/ad/library"));
const KIT_EDIT_HINT = "Use Save to make on the kit before comparing layouts.";
export const fillTiles = (templates: readonly AdTemplateId[], tile: AdSheetTile): ReadonlyMap<AdTemplateId, AdSheetTile> => new Map(templates.map((t) => [t, tile] as const));
const hasKitEdits = (doc: Y.Doc, colors: string) => colors.startsWith("kit:") && !!getFrame(doc, colors.slice(4))?.makeId && !!kitEdit(doc, colors.slice(4));

export const sheetTemplates = (frame: { width: number; height: number }): AdTemplateId[] =>
  [...new Set(([defaultTemplate(true, frame), "overlay", "split", "inset", "poster"] as AdTemplateId[]).filter((t) => !(frame.width / frame.height >= 3 && t === "overlay")))].slice(0, 3);

export function sheetBlock(doc: Y.Doc, sheet: Pick<SheetProposal, "frameId" | "frameName">, selectedFrameId: string): string | null {
  const target = getFrame(doc, sheet.frameId);
  if (!target) return `“${sheet.frameName}” is gone, so this sheet cannot apply. Compare layouts again for this frame.`;
  if (target.id !== selectedFrameId) return `Made for “${target.name}”. Select that frame to apply, or compare layouts for this one.`;
  return target.locked ? "This frame is locked. Unlock it to apply a layout." : null;
}

export async function previewTiles(doc: Y.Doc, sheet: Pick<SheetProposal, "inputs" | "source">, templates: readonly AdTemplateId[], frame: { width: number; height: number }, fonts: readonly FontOption[]) {
  const { inputs } = sheet;
  const kit = inputs.colors.startsWith("kit:") ? (kitsOnCanvas(doc).find((k) => `kit:${k.frameId}` === inputs.colors) ?? null) : null;
  let comparedKit: ComparedKit | undefined;
  if (kit?.makeId) {
    const saved = await makeActionsApi.get(kit.makeId);
    const spec = BrandKitSpecSchema.safeParse(saved?.spec);
    if (saved?.makeType !== "brand-kit" || !spec.success) throw new Error("The saved kit is unavailable.");
    comparedKit = { makeId: saved.id, rev: saved.rev, spec: spec.data };
  }
  const paletteItemId = inputs.colors.startsWith("item:") ? inputs.colors.slice(5) : null;
  const font = inputs.fontItemId === "auto" ? null : (fonts.find((f) => f.itemId === inputs.fontItemId) ?? null);
  const loaded = await loadSources([inputs.backgroundItemId, ...inputs.componentItemIds, paletteItemId].filter((x): x is string => !!x));
  const src = (id: string | null) => (id ? (loaded.sources.find((s) => s.id === id) ?? null) : null);
  const pal = src(paletteItemId);
  const tiles = new Map<AdTemplateId, AdSheetTile>();
  for (const templateId of templates) {
    try {
      const { spec } = buildAdSpec({
        frame, headline: readAdSheet(sheet.source)?.headline ?? inputs.headline, subline: inputs.subline.trim(), cta: inputs.cta.trim(), templateId,
        background: src(inputs.backgroundItemId), components: inputs.componentItemIds.flatMap((id) => src(id) ?? []),
        palette: pal ? { itemId: pal.id, colors: pal.swatches?.map((w) => w.hex) ?? pal.colors } : null,
        brand: comparedKit ?? (kit ? { makeId: kit.makeId, spec: kit.spec } : null), font,
      });
      tiles.set(templateId, { status: "ready", layout: composeAd(spec, frame) });
    } catch { tiles.set(templateId, { status: "error", message: "No preview" }); }
  }
  return { tiles, comparedKit };
}

export function AdSheet({ canvasId, doc, frame, inputs, fonts, ad, onApplied }: { canvasId: string; doc: Y.Doc; frame: FrameNode; inputs: AdInputs; fonts: readonly FontOption[]; ad: Pick<ReturnType<typeof useAd>, "compose" | "busy" | "error">; onApplied?: (templateId: AdTemplateId) => void }) {
  useDocTick(doc);
  const sheet = useSheet(canvasId);
  const program = sheet ? adProgram(sheet.source) : null;
  const props = useMemo(() => (sheet ? readAdSheet(sheet.source) : null), [sheet]);
  const templates = useMemo(() => props?.templates ?? [], [props]);
  const target = sheet ? getFrame(doc, sheet.frameId) : null;
  const [tiles, setTiles] = useState<ReadonlyMap<AdTemplateId, AdSheetTile>>(new Map());
  const [comparison, setComparison] = useState<{ seq: number; kit?: ComparedKit } | null>(null);
  const [pending, setPending] = useState<{ seq: number; templateId: AdTemplateId } | null>(null);
  const [status, setStatus] = useState("");
  const applying = useRef(false);
  const headline = inputs.headline.trim();
  const kitDirty = useSyncExternalStore(onKitEdits, () => hasKitEdits(doc, inputs.colors), () => false);
  const sheetKitDirty = useSyncExternalStore(onKitEdits, () => !!sheet && hasKitEdits(doc, sheet.inputs.colors), () => false);
  const canCompare = !!headline && !!inputs.backgroundItemId && !kitDirty;
  const [tw, th] = [target?.width, target?.height];

  useEffect(() => {
    setComparison(null);
    if (!sheet || !program || !tw || !th || sheetKitDirty) return void setTiles(new Map());
    let live = true;
    setTiles(fillTiles(templates, { status: "loading" }));
    previewTiles(doc, sheet, templates, { width: tw, height: th }, fonts)
      .then(({ tiles, comparedKit }) => live && (setTiles(tiles), setComparison({ seq: sheet.seq, kit: comparedKit })))
      .catch(() => live && setTiles(fillTiles(templates, { status: "error", message: "No preview" })));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.seq, program, tw, th, fonts, sheetKitDirty]);

  useEffect(() => {
    if (!pending || ad.busy) return;
    applying.current = false;
    if (ad.error) setStatus(ad.error);
    else { markApplied(canvasId, pending.seq, pending.templateId); onApplied?.(pending.templateId); setStatus(""); }
    setPending(null);
  }, [pending, ad.busy, ad.error, canvasId, onApplied]);

  const compare = () => {
    if (!canCompare || hasKitEdits(doc, inputs.colors)) return;
    const source = adSheetSource(headline, sheetTemplates(frame));
    if (!adProgram(source)) return void setStatus("This headline cannot be shown in a contact sheet.");
    setStatus("");
    proposeSheet(canvasId, { libraryId: adLibraryId, version: adVersion, source, frameId: frame.id, frameName: frame.name, inputs: { ...inputs, headline } });
  };

  const host: AdSheetHost = {
    target: target ? { name: target.name, width: target.width, height: target.height } : null,
    tiles, busy: pending?.templateId ?? null, applied: sheet?.applied ?? null,
    blocked: sheet ? sheetBlock(doc, sheet, frame.id) ?? (sheetKitDirty ? KIT_EDIT_HINT : null) : "Nothing to apply.",
    status: status || (sheet?.applied ? `Applied to “${target?.name ?? sheet.frameName}”. Cmd+Z undoes it.` : "One click applies a layout to this frame."),
    apply(templateId) {
      if (!sheet || !props || applying.current || ad.busy || comparison?.seq !== sheet.seq || tiles.get(templateId)?.status !== "ready") return;
      const reason = sheetBlock(doc, sheet, frame.id) ?? (hasKitEdits(doc, sheet.inputs.colors) ? KIT_EDIT_HINT : null);
      if (reason) return void setStatus(reason);
      applying.current = true; setPending({ seq: sheet.seq, templateId }); setStatus("");
      void ad.compose({ ...sheet.inputs, headline: props.headline, templateId }, fonts, comparison.kit);
    },
  };

  return (
    <div data-testid="ad-sheet" className="space-y-2">
      <button type="button" data-testid="ad-sheet-compare" className={PANEL_BUTTON} disabled={!canCompare} onClick={compare}>
        {sheet && sheet.frameId === frame.id ? "Compare again" : "Compare layouts"}
      </button>
      {!canCompare && <p data-testid="ad-sheet-hint" className="text-xs text-muted-foreground">{kitDirty ? KIT_EDIT_HINT : headline ? "Pick a Background to compare three layouts." : "Write a headline to compare layouts."}</p>}
      {sheet && (program ? (
        <section data-testid="agent-generated-block" data-library={sheet.libraryId} data-version={sheet.version} data-sheet-frame={sheet.frameId === frame.id ? "selected" : "other"} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
          <AdSheetContext.Provider value={host}>
            <PanelBoundary library="ad" resetKey={`${sheet.seq}`}>
              <Suspense fallback={<p className="text-xs text-muted-foreground">Preparing panel…</p>}><AdRenderer key={sheet.seq} program={program} /></Suspense>
            </PanelBoundary>
          </AdSheetContext.Provider>
        </section>
      ) : (
        <p data-testid="ad-sheet-unavailable" className="text-xs text-muted-foreground">
          Contact sheet unavailable. <button type="button" data-testid="ad-sheet-rebuild" className="underline max-sm:min-h-11" disabled={!canCompare} onClick={compare}>Rebuild</button>
        </p>
      ))}
      {status && !sheet && <p role="status" className="text-xs text-muted-foreground">{status}</p>}
    </div>
  );
}

"use client";
/**
 * Ad contact sheet (slice 2B): the same headline in three ad layouts for the frame it was made for, drawn by the ad
 * surface's closed OpenUI library (`genui/lib/ad`). One click applies one layout through the ad panel's own compose
 * step (`useAd().compose`: the existing maker ops, origin local-user, one undo step, locked nodes kept). A sheet is
 * bound to its frame when it is made; with another frame selected it stays visible and says it cannot apply there.
 * Previews are pure (`buildAdSpec` + `composeAd` in the browser): they never create a make or call a route that writes.
 */
import { getFrame } from "@stash/doc";
import { buildAdSpec, composeAd, defaultTemplate, type AdLayout } from "@stash/maker/ad";
import type { FontOption } from "@stash/maker/brand";
import { BrandKitSpecSchema, type AdTemplateId, type FrameNode } from "@stash/schema";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { PanelBoundary } from "@/genui/PanelBoundary";
import type * as Y from "yjs";
import { AdSheetContext, type AdSheetHost, type AdSheetTile } from "@/genui/lib/ad/host";
import { adLibraryId, adProgram, adSheetSource, adVersion, readAdSheet } from "@/genui/lib/ad/source";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { loadSources } from "../brand/data";
import { kitEdit, onKitEdits } from "../brand/kit-edits";
import { kitsOnCanvas, type AdInputs, type ComparedKit, type useAd } from "../brand/use-ad";
import { makeActionsApi } from "../make-actions-api";
import { markApplied, proposeSheet, useSheet, type SheetProposal } from "./ad-sheet-store";

const AdRenderer = lazy(() => import("@/genui/lib/ad/library"));
const primary = PANEL_BUTTON;
const KIT_EDIT_HINT = "Use Save to make on the kit before comparing layouts.";

function hasKitEdits(doc: Y.Doc, colors: string) {
  if (!colors.startsWith("kit:")) return false;
  const kit = getFrame(doc, colors.slice(4));
  return !!kit?.makeId && !!kitEdit(doc, kit.id);
}

/** Three different layouts for the frame shape: its default first. Overlay draws as split on 3:1 banners, so it is left out there. */
export function sheetTemplates(frame: { width: number; height: number }): AdTemplateId[] {
  const banner = frame.width / frame.height >= 3;
  const order: AdTemplateId[] = [defaultTemplate(true, frame), "overlay", "split", "inset", "poster"];
  return [...new Set(order.filter((t) => !(banner && t === "overlay")))].slice(0, 3);
}

/** Why the sheet cannot apply to the selected frame now, or null when it can. Checked again inside apply. */
export function sheetBlock(doc: Y.Doc, sheet: Pick<SheetProposal, "frameId" | "frameName">, selectedFrameId: string): string | null {
  const target = getFrame(doc, sheet.frameId);
  if (!target) return `“${sheet.frameName}” is gone, so this sheet cannot apply. Compare layouts again for this frame.`;
  if (target.id !== selectedFrameId) return `Made for “${target.name}”. Select that frame to apply, or compare layouts for this one.`;
  if (target.locked) return "This frame is locked. Unlock it to apply a layout.";
  return null;
}

/** One preview per template for the sheet's frame, from the inputs captured with the sheet. Never writes. */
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
  const ids = [inputs.backgroundItemId, ...inputs.componentItemIds, paletteItemId].filter((x): x is string => !!x);
  const loaded = await loadSources(ids);
  const src = (id: string | null) => (id ? (loaded.sources.find((s) => s.id === id) ?? null) : null);
  const pal = src(paletteItemId);
  const tiles = new Map<AdTemplateId, AdSheetTile>();
  for (const templateId of templates) {
    try {
      const { spec } = buildAdSpec({
        frame,
        headline: readAdSheet(sheet.source)?.headline ?? inputs.headline,
        subline: inputs.subline.trim(),
        cta: inputs.cta.trim(),
        templateId,
        background: src(inputs.backgroundItemId),
        components: inputs.componentItemIds.flatMap((id) => src(id) ?? []),
        palette: pal ? { itemId: pal.id, colors: pal.swatches?.map((w) => w.hex) ?? pal.colors } : null,
        brand: comparedKit ?? (kit ? { makeId: kit.makeId, spec: kit.spec } : null),
        font,
      });
      const layout: AdLayout = composeAd(spec, frame);
      tiles.set(templateId, { status: "ready", layout });
    } catch {
      tiles.set(templateId, { status: "error", message: "No preview" });
    }
  }
  return { tiles, comparedKit };
}

/** Re-render on every doc change, so a deleted, renamed or locked target updates the sheet at once. */
export function useDocTick(doc: Y.Doc) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    doc.on("update", bump);
    return () => doc.off("update", bump);
  }, [doc]);
}

export function AdSheet({
  canvasId,
  doc,
  frame,
  inputs,
  fonts,
  ad,
  onApplied,
}: {
  canvasId: string;
  doc: Y.Doc;
  frame: FrameNode;
  inputs: AdInputs;
  fonts: readonly FontOption[];
  ad: Pick<ReturnType<typeof useAd>, "compose" | "busy" | "error">;
  /** Hears the layout a click applied, so the panel's next Update keeps it (audit 2026-12-15). */
  onApplied?: (templateId: AdTemplateId) => void;
}) {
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
  const tw = target?.width;
  const th = target?.height;

  useEffect(() => {
    setComparison(null);
    if (!sheet || !program || !tw || !th || sheetKitDirty) return void setTiles(new Map());
    let live = true;
    setTiles(new Map(templates.map((t) => [t, { status: "loading" }] as const)));
    previewTiles(doc, sheet, templates, { width: tw, height: th }, fonts)
      .then(({ tiles, comparedKit }) => {
        if (!live) return;
        setTiles(tiles);
        setComparison({ seq: sheet.seq, kit: comparedKit });
      })
      .catch(() => live && setTiles(new Map(templates.map((t) => [t, { status: "error", message: "No preview" }] as const))));
    return () => {
      live = false;
    };
    // Refresh the previews when the linked kit is saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.seq, program, tw, th, fonts, sheetKitDirty]);

  // The compose step reports through useAd's busy and error; settle the click when it finishes.
  useEffect(() => {
    if (!pending || ad.busy) return;
    applying.current = false;
    if (ad.error) setStatus(ad.error);
    else {
      markApplied(canvasId, pending.seq, pending.templateId);
      onApplied?.(pending.templateId);
      setStatus("");
    }
    setPending(null);
  }, [pending, ad.busy, ad.error, canvasId, onApplied]);

  const compare = () => {
    if (!canCompare || hasKitEdits(doc, inputs.colors)) return;
    const templatesFor = sheetTemplates(frame);
    const source = adSheetSource(headline, templatesFor);
    if (!adProgram(source)) return void setStatus("This headline cannot be shown in a contact sheet.");
    setStatus("");
    proposeSheet(canvasId, { libraryId: adLibraryId, version: adVersion, source, frameId: frame.id, frameName: frame.name, inputs: { ...inputs, headline } });
  };

  const blocked = sheet ? sheetBlock(doc, sheet, frame.id) ?? (sheetKitDirty ? KIT_EDIT_HINT : null) : "Nothing to apply.";
  const apply = (templateId: AdTemplateId) => {
    // The guard runs here, not only on the button: a sheet for another frame, a gone or locked frame, a second
    // click while one compose runs, or a layout that is not on this sheet does nothing.
    if (!sheet || !props || applying.current || ad.busy || comparison?.seq !== sheet.seq || tiles.get(templateId)?.status !== "ready") return;
    const reason = sheetBlock(doc, sheet, frame.id) ?? (hasKitEdits(doc, sheet.inputs.colors) ? KIT_EDIT_HINT : null);
    if (reason) return void setStatus(reason);
    applying.current = true;
    setPending({ seq: sheet.seq, templateId });
    setStatus("");
    void ad.compose({ ...sheet.inputs, headline: props.headline, templateId }, fonts, comparison.kit);
  };

  const host: AdSheetHost = {
    target: target ? { name: target.name, width: target.width, height: target.height } : null,
    tiles,
    blocked,
    busy: pending?.templateId ?? null,
    applied: sheet?.applied ?? null,
    status: status || (sheet?.applied ? `Applied to “${target?.name ?? sheet.frameName}”. Cmd+Z undoes it.` : "One click applies a layout to this frame."),
    apply,
  };

  return (
    <div data-testid="ad-sheet" className="space-y-2">
      <button type="button" data-testid="ad-sheet-compare" className={primary} disabled={!canCompare} onClick={compare}>
        {sheet && sheet.frameId === frame.id ? "Compare again" : "Compare layouts"}
      </button>
      {!canCompare ? (
        <p data-testid="ad-sheet-hint" className="text-xs text-muted-foreground">
          {kitDirty ? KIT_EDIT_HINT : headline ? "Pick a Background to compare three layouts." : "Write a headline to compare layouts."}
        </p>
      ) : null}
      {sheet ? (
        program ? (
          <section
            data-testid="agent-generated-block"
            data-library={sheet.libraryId}
            data-version={sheet.version}
            data-sheet-frame={sheet.frameId === frame.id ? "selected" : "other"}
            className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200"
          >
            <AdSheetContext.Provider value={host}>
              <PanelBoundary library="ad" resetKey={`${sheet.seq}`}>
                <Suspense fallback={<p className="text-xs text-muted-foreground">Preparing panel…</p>}>
                  <AdRenderer key={sheet.seq} program={program} />
                </Suspense>
              </PanelBoundary>
            </AdSheetContext.Provider>
          </section>
        ) : (
          <p data-testid="ad-sheet-unavailable" className="text-xs text-muted-foreground">
            Contact sheet unavailable.{" "}
            <button type="button" data-testid="ad-sheet-rebuild" className="underline max-sm:min-h-11" disabled={!canCompare} onClick={compare}>
              Rebuild
            </button>
          </p>
        )
      ) : null}
      {status && !sheet ? (
        <p role="status" className="text-xs text-muted-foreground">
          {status}
        </p>
      ) : null}
    </div>
  );
}

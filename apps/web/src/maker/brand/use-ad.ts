"use client";
import { getFrame, LOCAL, listFrames, setFrameMake } from "@stash/doc";
import { AD_MAX_COMPONENTS, buildAdSpec, composeAd } from "@stash/maker/ad";
import type { FontOption } from "@stash/maker/brand";
import { NodePlanListSchema, type AdComposeInput, type AdSpec, type AdTemplateId, type BrandKitSpec, type FrameNode, type NodePlan } from "@stash/schema";
import { useCallback, useState } from "react";
import type * as Y from "yjs";
import { applyPlan, planProblem } from "./apply";
import { RouteFailure, brandKitRoute, commitAdSpecs, createMake, loadSources, type MakeState } from "./data";
import { kitSpecFromFrame } from "./read";

export type AdInputs = {
  headline: string; subline: string; cta: string; templateId: AdTemplateId | null;
  backgroundItemId: string | null; componentItemIds: string[]; colors: string; fontItemId: string;
};
export type ComparedKit = { makeId: string; rev: number; spec: BrandKitSpec };
export type AdPlan = {
  background: string; plan: NodePlan[]; notes: string[]; makeId: string | null; newMake: boolean;
  templateId: AdTemplateId; commit: { makeId: string; compose: AdComposeInput; spec: AdSpec } | null;
};

export const kitsOnCanvas = (doc: Y.Doc) =>
  listFrames(doc).flatMap((f) => {
    const spec = f.makeType === "brand-kit" ? kitSpecFromFrame(doc, f) : null;
    return spec ? [{ frameId: f.id, makeId: f.makeId, spec }] : [];
  });

const message = (e: unknown) => (e instanceof RouteFailure && e.status === 404 ? `${e.message}.` : e instanceof Error ? e.message : "Something went wrong.");

export async function planAd(
  doc: Y.Doc, canvasId: string, frame: Pick<FrameNode, "id">, input: AdInputs, fonts: readonly FontOption[],
  opts: { make?: MakeState | null; onMake?: (m: MakeState) => void; persist?: boolean; comparedKit?: ComparedKit } = {},
): Promise<AdPlan> {
  const headline = input.headline.trim();
  if (!headline) throw new Error("Write a headline first.");
  const f = getFrame(doc, frame.id);
  if (!f) throw new Error("The frame is gone.");
  const kit = input.colors.startsWith("kit:") ? (kitsOnCanvas(doc).find((k) => `kit:${k.frameId}` === input.colors) ?? null) : null;
  if (input.colors.startsWith("kit:") && !kit) throw new Error("That brand kit frame no longer holds a kit.");
  if (opts.comparedKit && opts.comparedKit.makeId !== kit?.makeId) throw new Error("The kit changed. Compare layouts again.");
  const paletteItemId = input.colors.startsWith("item:") ? input.colors.slice(5) : null;
  const font = input.fontItemId === "auto" ? null : (fonts.find((x) => x.itemId === input.fontItemId) ?? null);
  const m: MakeState = f.makeId ? { makeId: f.makeId } : (opts.make ?? (await createMake(canvasId, f, headline)));
  opts.onMake?.(m);
  const base = { headline, subline: input.subline.trim(), cta: input.cta.trim(), ...(input.templateId ? { templateId: input.templateId } : {}) };
  let spec: AdSpec, out: string[], commit: AdPlan["commit"] = null;
  if (m.makeId && (!kit || kit.makeId)) {
    const compose: AdComposeInput = {
      width: f.width, height: f.height, ...base, componentItemIds: input.componentItemIds.slice(0, 6),
      ...(input.backgroundItemId ? { backgroundItemId: input.backgroundItemId } : {}),
      ...(paletteItemId ? { paletteItemId } : {}), ...(kit?.makeId ? { brandMakeId: kit.makeId } : {}), ...(font ? { fontItemId: font.itemId } : {}),
    };
    const persist = opts.persist ?? true;
    const r = await brandKitRoute(m.makeId, { action: "compose-ad", ...compose, ...(persist ? {} : { persist: false }) }, opts.comparedKit?.rev);
    spec = r.spec; out = r.notes;
    if (!persist) commit = { makeId: m.makeId, compose, spec: r.spec };
  } else {
    const loaded = await loadSources([input.backgroundItemId, ...input.componentItemIds, paletteItemId].filter((x): x is string => !!x));
    const src = (id: string | null) => (id ? (loaded.sources.find((s) => s.id === id) ?? null) : null), pal = src(paletteItemId);
    const built = buildAdSpec({
      frame: f, ...base, background: src(input.backgroundItemId), components: input.componentItemIds.flatMap((id) => src(id) ?? []),
      palette: pal ? { itemId: pal.id, colors: pal.swatches?.map((w) => w.hex) ?? pal.colors } : null,
      brand: opts.comparedKit ?? (kit ? { makeId: kit.makeId, spec: kit.spec } : null), font,
    });
    spec = built.spec;
    out = [...(loaded.missing.length ? [`${loaded.missing.length} pick${loaded.missing.length === 1 ? " is" : "s are"} no longer in the library and were skipped.`] : []), ...built.notes];
  }
  const { background, plan } = composeAd(spec, f);
  return { background, plan: NodePlanListSchema.parse(plan), notes: out, makeId: m.makeId, newMake: !!m.makeId && f.makeId !== m.makeId, templateId: spec.templateId, commit };
}

const adMost = (input: AdInputs): NodePlan[] =>
  ["ad.headline", ...(input.subline.trim() ? ["ad.subline"] : []), ...(input.cta.trim() ? ["ad.cta.pill", "ad.cta"] : []),
    ...(input.backgroundItemId ? ["ad.background", "ad.scrim"] : []), ...input.componentItemIds.slice(0, AD_MAX_COMPONENTS).map((_, i) => `ad.component.${i}`)].map((slot) => ({ slot }) as NodePlan);
const sentence = (s: string) => (s === "the frame is locked" ? "The frame is locked. Unlock it first." : `${s[0]!.toUpperCase()}${s.slice(1)}.`);

export function useAd({ doc, canvasId, frame }: { doc: Y.Doc; canvasId: string; frame: FrameNode }) {
  const [busy, setBusy] = useState(false), [notes, setNotes] = useState<string[]>([]), [error, setError] = useState<string | null>(null);
  const [make, setMake] = useState<MakeState | null>(frame.makeId ? { makeId: frame.makeId } : null);
  const [composedTemplate, setComposedTemplate] = useState<AdTemplateId | null>(null), frameId = frame.id;

  const compose = useCallback(async (input: AdInputs, fonts: readonly FontOption[], comparedKit?: ComparedKit) => {
    if (!input.headline.trim()) return void setError("Write a headline first.");
    const pre = planProblem(doc, frameId, "ad.", adMost(input));
    if (pre) return void setError(sentence(pre));
    setBusy(true); setError(null);
    try {
      const p = await planAd(doc, canvasId, { id: frameId }, input, fonts, { make, onMake: setMake, comparedKit, persist: false });
      const problem = planProblem(doc, frameId, "ad.", p.plan);
      if (problem) return void setError(sentence(problem));
      if (p.commit) await commitAdSpecs([p.commit]);
      const late = planProblem(doc, frameId, "ad.", p.plan);
      if (late) return void setError(`${sentence(late)}${p.commit ? " The ad brief was saved; compose again to draw it." : ""}`);
      if (p.newMake && p.makeId) setFrameMake(doc, frameId, p.makeId, LOCAL);
      const { kept } = applyPlan(doc, frameId, "ad.", p.background, p.plan);
      setComposedTemplate(p.templateId);
      setNotes([...p.notes, ...(kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : [])]);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }, [doc, canvasId, frameId, make]);

  return { busy, notes, error, make, composedTemplate, compose };
}

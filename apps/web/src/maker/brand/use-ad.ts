"use client";
import { appPath } from "@stash/schema";
/**
 * Ad panel state and the compose step. Compose resolves the chosen picks, colours and font, builds the ad spec
 * (on the server when the frame has a make and every input is a library item or a saved kit, which also stores spec
 * and madeFrom; in the browser otherwise) and lays it out on the frame in one undo step.
 */
import { getFrame, LOCAL, listFrames, setFrameMake } from "@stash/doc";
import { AD_MAX_COMPONENTS, buildAdSpec, composeAd } from "@stash/maker/ad";
import type { FontOption } from "@stash/maker/brand";
import { MakeResponseSchema, NodePlanListSchema, type AdComposeInput, type AdSpec, type AdTemplateId, type BrandKitSpec, type FrameNode, type NodePlan } from "@stash/schema";
import { useCallback, useState } from "react";
import type * as Y from "yjs";
import { applyPlan, planProblem } from "./apply";
import { RouteFailure, brandKitRoute, commitAdSpecs, loadSources, type MakeState } from "./data";
import { kitSpecFromFrame } from "./read";

export type AdInputs = {
  headline: string;
  subline: string;
  cta: string;
  /** null = the composer picks one for the frame shape. */
  templateId: AdTemplateId | null;
  backgroundItemId: string | null;
  componentItemIds: string[];
  /** "auto", `kit:<frameId>` (a brand-kit frame on this canvas) or `item:<itemId>` (a picked item's colours). */
  colors: string;
  /** "auto" (the kit's display face or Inter) or a font-family item id. */
  fontItemId: string;
};

export type KitChoice = { frameId: string; makeId: string | null; spec: BrandKitSpec };
export type ComparedKit = { makeId: string; rev: number; spec: BrandKitSpec };

/** Brand-kit frames on this canvas that hold a kit, newest last. */
export function kitsOnCanvas(doc: Y.Doc): KitChoice[] {
  return listFrames(doc).flatMap((f) => {
    if (f.makeType !== "brand-kit") return [];
    const spec = kitSpecFromFrame(doc, f);
    return spec ? [{ frameId: f.id, makeId: f.makeId, spec }] : [];
  });
}

const message = (e: unknown) => (e instanceof RouteFailure && e.status === 404 ? `${e.message}.` : e instanceof Error ? e.message : "Something went wrong.");

export type AdPlan = {
  background: string;
  plan: NodePlan[];
  notes: string[];
  /** The frame's make, or null when this build cannot make one (then the spec was built in the browser). */
  makeId: string | null;
  /** True when `makeId` is not linked to the frame yet: the caller links it (`setFrameMake`) in its own write. */
  newMake: boolean;
  templateId: AdTemplateId;
  /**
   * With `persist: false`: what POST /api/makes/ad-specs needs to store this plan's spec later (null when the spec was
   * built in the browser, which stores nothing).
   */
  commit: { makeId: string; compose: AdComposeInput; spec: AdSpec } | null;
};

/** POST /api/makes for a frame with no make. Unlike `ensureMake` it never writes the doc. */
async function createMake(canvasId: string, frame: FrameNode, title: string): Promise<MakeState> {
  let res: Response;
  try {
    res = await fetch(appPath("/api/makes"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ canvasId, frameId: frame.id, makeType: frame.makeType, title: title.slice(0, 200) || "Untitled" }),
    });
  } catch {
    return { makeId: null, reason: "The server is not reachable." };
  }
  if (res.status === 501) return { makeId: null, reason: "Saving makes is not on this build yet." };
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return { makeId: null, reason: typeof body?.error === "string" ? body.error.slice(0, 200) : `HTTP ${res.status}` };
  }
  const parsed = MakeResponseSchema.safeParse(await res.json());
  if (!parsed.success) return { makeId: null, reason: "The make response does not match the contract." };
  return { makeId: parsed.data.make.id };
}

/**
 * The ad plan for one frame, fetched but not written: resolves picks, colours and font, gets the spec (from the
 * compose-ad route when the frame has a make, else built in the browser) and lays it out. It may create a make for a
 * frame with none (`newMake`), but never touches the doc, so a caller can apply several plans in one transaction.
 * `opts.make` is a make state the caller already holds (a failed create is not retried); `opts.onMake` hears a make
 * as soon as it is known, so a later failure does not lose a make that was just created.
 */
export async function planAd(
  doc: Y.Doc,
  canvasId: string,
  frame: Pick<FrameNode, "id">,
  input: AdInputs,
  fonts: readonly FontOption[],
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
  let spec;
  let out: string[];
  let commit: AdPlan["commit"] = null;
  if (m.makeId && (!kit || kit.makeId)) {
    const compose: AdComposeInput = {
      width: f.width,
      height: f.height,
      ...base,
      ...(input.backgroundItemId ? { backgroundItemId: input.backgroundItemId } : {}),
      componentItemIds: input.componentItemIds.slice(0, 6),
      ...(paletteItemId ? { paletteItemId } : {}),
      ...(kit?.makeId ? { brandMakeId: kit.makeId } : {}),
      ...(font ? { fontItemId: font.itemId } : {}),
    };
    const persist = opts.persist ?? true;
    const r = await brandKitRoute(m.makeId, { action: "compose-ad", ...compose, ...(persist ? {} : { persist: false }) }, opts.comparedKit?.rev);
    spec = r.spec;
    out = r.notes;
    if (!persist) commit = { makeId: m.makeId, compose, spec: r.spec };
  } else {
    const ids = [input.backgroundItemId, ...input.componentItemIds, paletteItemId].filter((x): x is string => !!x);
    const loaded = await loadSources(ids);
    const src = (id: string | null) => (id ? (loaded.sources.find((s) => s.id === id) ?? null) : null);
    const pal = src(paletteItemId);
    const built = buildAdSpec({
      frame: f,
      ...base,
      background: src(input.backgroundItemId),
      components: input.componentItemIds.flatMap((id) => src(id) ?? []),
      palette: pal ? { itemId: pal.id, colors: pal.swatches?.map((w) => w.hex) ?? pal.colors } : null,
      brand: opts.comparedKit ?? (kit ? { makeId: kit.makeId, spec: kit.spec } : null),
      font,
    });
    spec = built.spec;
    out = [...(loaded.missing.length ? [`${loaded.missing.length} pick${loaded.missing.length === 1 ? " is" : "s are"} no longer in the library and were skipped.`] : []), ...built.notes];
  }
  const { background, plan } = composeAd(spec, f);
  return {
    background,
    plan: NodePlanListSchema.parse(plan),
    notes: out,
    makeId: m.makeId,
    newMake: !!m.makeId && f.makeId !== m.makeId,
    templateId: spec.templateId,
    commit,
  };
}

/** The most nodes these inputs can make (composeAd's slots), for the check before any request. */
const adMost = (input: AdInputs): NodePlan[] =>
  [
    "ad.headline",
    ...(input.subline.trim() ? ["ad.subline"] : []),
    ...(input.cta.trim() ? ["ad.cta.pill", "ad.cta"] : []),
    ...(input.backgroundItemId ? ["ad.background", "ad.scrim"] : []),
    ...input.componentItemIds.slice(0, AD_MAX_COMPONENTS).map((_, i) => `ad.component.${i}`),
  ].map((slot) => ({ slot }) as NodePlan);
const sentence = (s: string) => (s === "the frame is locked" ? "The frame is locked. Unlock it first." : `${s[0]!.toUpperCase()}${s.slice(1)}.`);

export function useAd({ doc, canvasId, frame }: { doc: Y.Doc; canvasId: string; frame: FrameNode }) {
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [make, setMake] = useState<MakeState | null>(frame.makeId ? { makeId: frame.makeId } : null);
  const [composedTemplate, setComposedTemplate] = useState<AdTemplateId | null>(null);
  const frameId = frame.id;

  const compose = useCallback(
    async (input: AdInputs, fonts: readonly FontOption[], comparedKit?: ComparedKit) => {
      if (!input.headline.trim()) return void setError("Write a headline first.");
      // Before planAd: a locked frame, or one without room for the largest ad these inputs can make, gets no make, no stored spec and no
      // layers (audit 2026-12-15). The spec is planned without storing it, and stored only once the plan fits.
      const pre = planProblem(doc, frameId, "ad.", adMost(input));
      if (pre) return void setError(sentence(pre));
      setBusy(true);
      setError(null);
      try {
        const p = await planAd(doc, canvasId, { id: frameId }, input, fonts, { make, onMake: setMake, comparedKit, persist: false });
        const problem = planProblem(doc, frameId, "ad.", p.plan);
        if (problem) return void setError(sentence(problem));
        if (p.commit) await commitAdSpecs([p.commit]);
        // The frame may have changed while the spec was stored: check again right before the write.
        const late = planProblem(doc, frameId, "ad.", p.plan);
        if (late) return void setError(`${sentence(late)}${p.commit ? " The ad brief was saved; compose again to draw it." : ""}`);
        if (p.newMake && p.makeId) setFrameMake(doc, frameId, p.makeId, LOCAL);
        const { kept } = applyPlan(doc, frameId, "ad.", p.background, p.plan);
        setComposedTemplate(p.templateId);
        setNotes([...p.notes, ...(kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : [])]);
      } catch (e) {
        setError(message(e));
      } finally {
        setBusy(false);
      }
    },
    [doc, canvasId, frameId, make],
  );

  return { busy, notes, error, make, composedTemplate, compose };
}

/** An AdSpec from resolved library items, a brand kit or palette, and the user's copy. */
import { AdSpecSchema, type AdSpec, type AdTemplateId, type BrandKitSpec, type MadeFrom } from "@stash/schema";
import { sourceAsset, type BrandSource } from "../brand/derive";
import { FALLBACK_FAMILY, safeFamily, typefaceFor, type FontOption } from "../brand/type";
import { adColors } from "./colors";
import { AD_MAX_COMPONENTS, defaultTemplate } from "./compose";

export type BuildAdInput = {
  frame: { width: number; height: number };
  headline: string;
  subline?: string;
  cta?: string;
  templateId?: AdTemplateId;
  background?: BrandSource | null;
  components?: readonly BrandSource[];
  /** A palette item's colours (stored order). */
  palette?: { itemId: string; colors: readonly string[] } | null;
  /** A brand kit (makeId null when its frame has no make yet). */
  brand?: { makeId: string | null; spec: BrandKitSpec } | null;
  font?: FontOption | null;
};

export function buildAdSpec(input: BuildAdInput): { spec: AdSpec; madeFrom: MadeFrom[]; notes: string[] } {
  const notes: string[] = [];
  const madeFrom: MadeFrom[] = [];
  const bg = input.background ? sourceAsset(input.background, "component") : null;
  if (input.background && !bg) notes.push("The background item has no local image, so the ad uses a solid ground.");
  if (bg) madeFrom.push({ itemId: bg.itemId, part: bg.part, role: "background" });
  const usable = (input.components ?? []).flatMap((s) => {
    const a = sourceAsset(s, "component");
    if (!a) notes.push(`Component ${s.id} has no local image and was skipped.`);
    return a ? [a] : [];
  });
  // The layouts draw at most AD_MAX_COMPONENTS tiles; what is not drawn is not credited (audit 2026-12-09 #98).
  const components = usable.slice(0, AD_MAX_COMPONENTS);
  if (usable.length > components.length) notes.push(`Only the first ${AD_MAX_COMPONENTS} components fit the ad; ${usable.length - components.length} were left out.`);
  components.forEach((a) => madeFrom.push({ itemId: a.itemId, part: a.part, role: "component" }));
  // adColors uses a palette only from 2 colours; a smaller one is not drawn, so it is not credited (audit 2026-12-15).
  if (input.palette && input.palette.colors.length >= 2 && !input.brand) madeFrom.push({ itemId: input.palette.itemId, part: null, role: "palette" });
  const colors = adColors({ brand: input.brand?.spec, palette: input.palette?.colors });
  const brandFace = input.brand ? typefaceFor(input.brand.spec.typefaces, "display") : null;
  const family = safeFamily(input.font?.family ?? "") ?? brandFace?.family ?? FALLBACK_FAMILY;
  const fontItemId = input.font && safeFamily(input.font.family) ? input.font.itemId : (brandFace?.fontItemId ?? null);
  // The kit's own display font counts too when the ad inherits it (audit 2026-12-09 #171).
  if (fontItemId) madeFrom.push({ itemId: fontItemId, part: null, role: "font" });
  const asked = input.templateId ?? defaultTemplate(!!bg, input.frame);
  if (!bg && asked !== "poster") notes.push("No background image: the ad uses the poster layout.");
  const spec = AdSpecSchema.parse({
    templateId: bg ? asked : "poster",
    headline: input.headline,
    subline: input.subline ?? "",
    cta: input.cta ?? "",
    background: bg,
    components,
    colors,
    font: { family, fontItemId },
    brandMakeId: input.brand?.makeId ?? null,
  });
  return { spec, madeFrom, notes };
}

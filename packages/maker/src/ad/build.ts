import { AdSpecSchema, type AdSpec, type AdTemplateId, type BrandKitSpec, type MadeFrom } from "@stash/schema";
import { contrast, readableOn } from "../color";
import { sourceAsset, type BrandSource } from "../brand/derive";
import { APP_DARK, APP_LIGHT, kitRoles, roleHex } from "../brand/roles";
import { FALLBACK_FAMILY, safeFamily, typefaceFor, type FontOption } from "../brand/type";
import { AD_MAX_COMPONENTS, defaultTemplate } from "./compose";

type AdColors = AdSpec["colors"];
export const AD_DEFAULT_COLORS: AdColors = { background: APP_DARK, text: APP_LIGHT, accent: APP_LIGHT, onAccent: APP_DARK };

export function adColors(from: { brand?: BrandKitSpec | null; palette?: readonly string[] | null }): AdColors {
  if (from.brand) {
    const p = from.brand.palette, background = roleHex(p, "background", APP_DARK);
    const text = roleHex(p, "text", readableOn(background)), accent = roleHex(p, "primary", text);
    return { background, text: contrast(text, background) >= 4.5 ? text : readableOn(background), accent, onAccent: readableOn(accent) };
  }
  if (from.palette && from.palette.length >= 2) {
    const r = kitRoles(from.palette.map((hex) => ({ hex }))), accent = r.accent ?? r.ink;
    return { background: r.canvas, text: r.ink, accent, onAccent: readableOn(accent) };
  }
  return AD_DEFAULT_COLORS;
}

type BuildAdInput = {
  frame: { width: number; height: number }; headline: string; subline?: string; cta?: string; templateId?: AdTemplateId;
  background?: BrandSource | null; components?: readonly BrandSource[];
  palette?: { itemId: string; colors: readonly string[] } | null;
  brand?: { makeId: string | null; spec: BrandKitSpec } | null; font?: FontOption | null;
};

export function buildAdSpec(input: BuildAdInput): { spec: AdSpec; madeFrom: MadeFrom[]; notes: string[] } {
  const notes: string[] = [], madeFrom: MadeFrom[] = [];
  const bg = input.background ? sourceAsset(input.background, "component") : null;
  if (input.background && !bg) notes.push("The background item has no local image, so the ad uses a solid ground.");
  if (bg) madeFrom.push({ itemId: bg.itemId, part: bg.part, role: "background" });
  const usable = (input.components ?? []).flatMap((s) => {
    const a = sourceAsset(s, "component");
    if (!a) notes.push(`Component ${s.id} has no local image and was skipped.`);
    return a ? [a] : [];
  });
  const components = usable.slice(0, AD_MAX_COMPONENTS);
  if (usable.length > components.length) notes.push(`Only the first ${AD_MAX_COMPONENTS} components fit the ad; ${usable.length - components.length} were left out.`);
  components.forEach((a) => madeFrom.push({ itemId: a.itemId, part: a.part, role: "component" }));
  if (input.palette && input.palette.colors.length >= 2 && !input.brand) madeFrom.push({ itemId: input.palette.itemId, part: null, role: "palette" });
  const colors = adColors({ brand: input.brand?.spec, palette: input.palette?.colors });
  const brandFace = input.brand ? typefaceFor(input.brand.spec.typefaces, "display") : null;
  const family = safeFamily(input.font?.family ?? "") ?? brandFace?.family ?? FALLBACK_FAMILY;
  const fontItemId = input.font && safeFamily(input.font.family) ? input.font.itemId : (brandFace?.fontItemId ?? null);
  if (fontItemId) madeFrom.push({ itemId: fontItemId, part: null, role: "font" });
  const asked = input.templateId ?? defaultTemplate(!!bg, input.frame);
  if (!bg && asked !== "poster") notes.push("No background image: the ad uses the poster layout.");
  const spec = AdSpecSchema.parse({ templateId: bg ? asked : "poster", headline: input.headline, subline: input.subline ?? "", cta: input.cta ?? "", background: bg, components, colors, font: { family, fontItemId }, brandMakeId: input.brand?.makeId ?? null });
  return { spec, madeFrom, notes };
}

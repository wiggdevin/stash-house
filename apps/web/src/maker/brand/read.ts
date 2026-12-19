import { BRAND_DEFAULTS, BRAND_PAGE, typeRamp } from "@stash/maker/brand";
import { BRAND_ROLES, BrandKitSpecSchema, type AdTemplateId, type BrandAsset, type BrandKitSpec, type BrandRole, type BrandTypeface, type FrameNode, type LayerNode, type NativeNode, type ShapeNode, type SwatchNode, type TextNode } from "@stash/schema";
import type * as Y from "yjs";
import { slotNodes } from "./apply";

const byName = (nodes: readonly NativeNode[], name: string) => nodes.find((n) => n.name === name);
const textOf = (n: NativeNode | undefined) => (n?.type === "text" ? (n as TextNode).text : "");
const indexOf = (name: string) => Number(name.split(".").pop());

export const TYPE_RATIOS = [1.067, 1.125, 1.2, 1.25, 1.333, 1.414, 1.5, 1.618] as const;

const face = (n: NativeNode | undefined, role: BrandTypeface["role"]): BrandTypeface | null =>
  n?.type === "text" ? { role, family: (n as TextNode).fontFamily, fontItemId: (n as TextNode).fontItemId, weights: role === "display" ? [700] : [400, 500] } : null;

export function kitSpecFromFrame(doc: Y.Doc, frame: Pick<FrameNode, "id" | "width" | "height">): BrandKitSpec | null {
  const nodes = slotNodes(doc, frame.id, "brand.");
  if (!nodes.length) return null;
  const role = (r: string | null): BrandRole => ((BRAND_ROLES as readonly string[]).includes(r ?? "") ? (r as BrandRole) : "accent");
  const palette = nodes
    .filter((n): n is SwatchNode => n.type === "swatch" && /^brand\.swatch\.\d+$/.test(n.name))
    .sort((a, b) => indexOf(a.name) - indexOf(b.name))
    .map((s) => ({ hex: s.hex, name: s.label ?? s.hex, role: role(s.swatchRole) }));
  const voice = textOf(byName(nodes, "brand.voice")).split(/\s*[·,]\s*/).map((w) => w.trim()).filter(Boolean);
  const k = Math.min(frame.width / BRAND_PAGE.width, frame.height / BRAND_PAGE.height);
  const tag = (name: string) => Number(textOf(byName(nodes, `brand.ramp.${name}.tag`)).split(" ")[1]);
  const base = tag("base"), top = tag("3xl");
  const baseSize = Number.isFinite(base) && base >= 10 && base <= 32 ? base : BRAND_DEFAULTS.baseSize;
  const scaleRatio = Number.isFinite(top)
    ? TYPE_RATIOS.reduce((best, r) => (Math.abs(typeRamp(baseSize, r).find((s) => s.name === "3xl")!.size - top) < Math.abs(typeRamp(baseSize, best).find((s) => s.name === "3xl")!.size - top) ? r : best), BRAND_DEFAULTS.scaleRatio as number)
    : BRAND_DEFAULTS.scaleRatio;
  const button = byName(nodes, "brand.button") as ShapeNode | undefined;
  const radius = button?.type === "shape" && k > 0 ? Math.round(Math.min(64, button.radius / k)) : BRAND_DEFAULTS.radius;
  const assets: BrandAsset[] = nodes
    .filter((n): n is LayerNode => n.type === "layer" && /^brand\.asset\.\d+$/.test(n.name))
    .sort((a, b) => indexOf(a.name) - indexOf(b.name))
    .map((n) => ({ itemId: n.itemId, part: n.part, role: n.role === "component" ? "component" : "logo", itemKind: n.itemKind, title: n.itemId, media: n.media, mediaKind: n.mediaKind, width: null, height: null }));
  const parsed = BrandKitSpecSchema.safeParse({
    name: textOf(byName(nodes, "brand.title")) || "Brand kit", palette,
    typefaces: [face(byName(nodes, "brand.title"), "display"), face(byName(nodes, "brand.type.sample"), "text")].filter(Boolean),
    baseSize, scaleRatio, radius, assets, voice, sourceItemIds: [],
  });
  return parsed.success ? parsed.data : null;
}

export function withStoredKit(fromFrame: BrandKitSpec, stored: BrandKitSpec): BrandKitSpec {
  const drawn = fromFrame.assets.map((a) => a.itemId);
  const same = drawn.length === Math.min(6, stored.assets.length) && drawn.every((id, i) => stored.assets[i]!.itemId === id);
  const typefaces = fromFrame.typefaces.map((t) => {
    const s = stored.typefaces.find((x) => x.role === t.role && x.family === t.family);
    return s ? { ...t, weights: s.weights } : t;
  });
  const mono = stored.typefaces.find((t) => t.role === "mono");
  if (mono && !typefaces.some((t) => t.role === "mono")) typefaces.push(mono);
  return { ...fromFrame, assets: same ? stored.assets : fromFrame.assets, typefaces };
}

export function readAd(doc: Y.Doc, frameId: string) {
  const nodes = slotNodes(doc, frameId, "ad.");
  const bg = byName(nodes, "ad.background") as LayerNode | undefined;
  const templateId: AdTemplateId | null = !nodes.length ? null : byName(nodes, "ad.scrim") ? "overlay" : bg && (bg.radius ?? 0) > 0 ? "inset" : bg ? "split" : "poster";
  return {
    built: nodes.length > 0,
    headline: textOf(byName(nodes, "ad.headline")),
    subline: textOf(byName(nodes, "ad.subline")),
    cta: textOf(byName(nodes, "ad.cta")),
    templateId,
    backgroundItemId: bg?.type === "layer" ? bg.itemId : null,
    componentItemIds: nodes.filter((n): n is LayerNode => n.type === "layer" && /^ad\.component\.\d+$/.test(n.name)).sort((a, b) => indexOf(a.name) - indexOf(b.name)).map((n) => n.itemId),
  };
}

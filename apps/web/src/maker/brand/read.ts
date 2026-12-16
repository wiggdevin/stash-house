/**
 * Reads what a maker engine left on a frame back from its slot-named nodes, so a panel reopens where the person
 * left it (the frame is the source of truth; nothing else is stored on it).
 */
import { BRAND_DEFAULTS, BRAND_PAGE, typeRamp } from "@stash/maker/brand";
import type { AdTemplateId, BrandAsset, BrandKitSpec, BrandRole, BrandTypeface, FrameNode, LayerNode, NativeNode, ShapeNode, SwatchNode, TextNode } from "@stash/schema";
import { BRAND_ROLES, BrandKitSpecSchema } from "@stash/schema";
import type * as Y from "yjs";
import { slotNodes } from "./apply";

const byName = (nodes: readonly NativeNode[], name: string) => nodes.find((n) => n.name === name);
const textOf = (n: NativeNode | undefined) => (n?.type === "text" ? (n as TextNode).text : "");
const indexOf = (name: string) => Number(name.split(".").pop());

export type KitOnFrame = { built: boolean; name: string; palette: { hex: string; name: string; role: BrandRole }[]; voice: string[] };

export function readKit(doc: Y.Doc, frameId: string): KitOnFrame {
  const nodes = slotNodes(doc, frameId, "brand.");
  const swatches = nodes
    .filter((n): n is SwatchNode => n.type === "swatch" && /^brand\.swatch\.\d+$/.test(n.name))
    .sort((a, b) => indexOf(a.name) - indexOf(b.name));
  const role = (r: string | null): BrandRole => ((BRAND_ROLES as readonly string[]).includes(r ?? "") ? (r as BrandRole) : "accent");
  const voice = textOf(byName(nodes, "brand.voice"))
    .split(/\s*[·,]\s*/)
    .map((w) => w.trim())
    .filter(Boolean);
  return {
    built: nodes.length > 0,
    name: textOf(byName(nodes, "brand.title")),
    palette: swatches.map((s) => ({ hex: s.hex, name: s.label ?? s.hex, role: role(s.swatchRole) })),
    voice,
  };
}

/** Type scale ratios the panel offers (minor second up to golden). */
export const TYPE_RATIOS = [1.067, 1.125, 1.2, 1.25, 1.333, 1.414, 1.5, 1.618] as const;

const face = (n: NativeNode | undefined, role: BrandTypeface["role"]): BrandTypeface | null =>
  n?.type === "text" ? { role, family: (n as TextNode).fontFamily, fontItemId: (n as TextNode).fontItemId, weights: role === "display" ? [700] : [400, 500] } : null;

/**
 * The whole kit back from a built frame (name, palette, typefaces, assets, voice, ramp and radius), so an edit after
 * a reload re-lays out the same kit. null when the frame holds no kit or the nodes no longer form a valid one.
 */
export function kitSpecFromFrame(doc: Y.Doc, frame: Pick<FrameNode, "id" | "width" | "height">): BrandKitSpec | null {
  const kit = readKit(doc, frame.id);
  if (!kit.built) return null;
  const nodes = slotNodes(doc, frame.id, "brand.");
  const k = Math.min(frame.width / BRAND_PAGE.width, frame.height / BRAND_PAGE.height);
  const tag = (name: string) => Number(textOf(byName(nodes, `brand.ramp.${name}.tag`)).split(" ")[1]);
  const base = tag("base");
  const top = tag("3xl");
  const baseSize = Number.isFinite(base) && base >= 10 && base <= 32 ? base : BRAND_DEFAULTS.baseSize;
  const scaleRatio = Number.isFinite(top)
    ? TYPE_RATIOS.reduce((best, r) => (Math.abs(typeRamp(baseSize, r).find((s) => s.name === "3xl")!.size - top) < Math.abs(typeRamp(baseSize, best).find((s) => s.name === "3xl")!.size - top) ? r : best), BRAND_DEFAULTS.scaleRatio as number)
    : BRAND_DEFAULTS.scaleRatio;
  const button = byName(nodes, "brand.button") as ShapeNode | undefined;
  const radius = button?.type === "shape" && k > 0 ? Math.round(Math.min(64, button.radius / k)) : BRAND_DEFAULTS.radius;
  const display = face(byName(nodes, "brand.title"), "display");
  const text = face(byName(nodes, "brand.type.sample"), "text");
  const assets: BrandAsset[] = nodes
    .filter((n): n is LayerNode => n.type === "layer" && /^brand\.asset\.\d+$/.test(n.name))
    .sort((a, b) => indexOf(a.name) - indexOf(b.name))
    .map((n) => ({ itemId: n.itemId, part: n.part, role: n.role === "component" ? "component" : "logo", itemKind: n.itemKind, title: n.itemId, media: n.media, mediaKind: n.mediaKind, width: null, height: null }));
  const parsed = BrandKitSpecSchema.safeParse({
    name: kit.name || "Brand kit",
    palette: kit.palette,
    typefaces: [display, text].filter(Boolean),
    baseSize,
    scaleRatio,
    radius,
    assets,
    voice: kit.voice,
    sourceItemIds: [],
  });
  return parsed.success ? parsed.data : null;
}

/**
 * A kit read from a frame, completed from the make's stored spec: the frame draws at most six assets, no mono face
 * and fixed weights, so those come from the stored kit (audit 2026-12-15). What the frame draws wins, so unsaved
 * edits on the frame stay. Stored assets are used only when the frame draws exactly their first ones, in order.
 */
export function withStoredKit(fromFrame: BrandKitSpec, stored: BrandKitSpec): BrandKitSpec {
  const drawn = fromFrame.assets.map((a) => a.itemId);
  // The page draws the first six assets (`brandKitPlan`).
  const same = drawn.length === Math.min(6, stored.assets.length) && drawn.every((id, i) => stored.assets[i]!.itemId === id);
  const assets = same ? stored.assets : fromFrame.assets;
  const typefaces = fromFrame.typefaces.map((t) => {
    const s = stored.typefaces.find((x) => x.role === t.role && x.family === t.family);
    return s ? { ...t, weights: s.weights } : t;
  });
  const mono = stored.typefaces.find((t) => t.role === "mono");
  if (mono && !typefaces.some((t) => t.role === "mono")) typefaces.push(mono);
  return { ...fromFrame, assets, typefaces };
}

export type AdOnFrame = {
  built: boolean;
  headline: string;
  subline: string;
  cta: string;
  templateId: AdTemplateId | null;
  backgroundItemId: string | null;
  componentItemIds: string[];
};

export function readAd(doc: Y.Doc, frameId: string): AdOnFrame {
  const nodes = slotNodes(doc, frameId, "ad.");
  const bg = byName(nodes, "ad.background") as LayerNode | undefined;
  const templateId: AdTemplateId | null = !nodes.length
    ? null
    : byName(nodes, "ad.scrim")
      ? "overlay"
      : bg && (bg.radius ?? 0) > 0
        ? "inset"
        : bg
          ? "split"
          : "poster";
  return {
    built: nodes.length > 0,
    headline: textOf(byName(nodes, "ad.headline")),
    subline: textOf(byName(nodes, "ad.subline")),
    cta: textOf(byName(nodes, "ad.cta")),
    templateId,
    backgroundItemId: bg?.type === "layer" ? bg.itemId : null,
    componentItemIds: nodes
      .filter((n): n is LayerNode => n.type === "layer" && /^ad\.component\.\d+$/.test(n.name))
      .sort((a, b) => indexOf(a.name) - indexOf(b.name))
      .map((n) => n.itemId),
  };
}

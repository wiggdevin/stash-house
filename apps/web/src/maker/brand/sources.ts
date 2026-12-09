/**
 * Library items as brand-engine sources (shared by the route and the panels). Summaries carry colours and
 * typefaces; palette-bearing kinds also bring their stored swatches with roles. Library text stays data.
 */
import type { ItemSummary, StashItem, Swatch } from "@stash/schema";
import type { BrandSource } from "@stash/maker/brand";

const SWATCH_KINDS = new Set(["palette", "design-kit", "brand-guideline", "site-template"]);

/** Stored swatches of a palette, design kit, brand guideline or site template; [] for other kinds. */
export function swatchesOf(item: StashItem | null): Swatch[] {
  if (!item || !SWATCH_KINDS.has(item.kind)) return [];
  const p = item.payload as { swatches?: Swatch[]; palette?: Swatch[] };
  return (p.swatches ?? p.palette ?? []).slice(0, 24);
}

export function toSource(s: ItemSummary, item: StashItem | null = null): BrandSource {
  const swatches = swatchesOf(item);
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    tags: s.tags.slice(0, 40),
    colors: s.colors.slice(0, 12),
    typefaces: s.typefaces.slice(0, 12),
    packetType: s.packetType,
    cover: s.cover,
    ...(swatches.length ? { swatches: swatches.map((w) => ({ hex: w.hex, name: w.name, role: w.role, usage: w.usage })) } : {}),
  };
}

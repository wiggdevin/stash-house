import type { BrandSource } from "@stash/maker/brand";
import type { ItemSummary, StashItem, Swatch } from "@stash/schema";

const SWATCH_KINDS = new Set(["palette", "design-kit", "brand-guideline", "site-template"]);

export function toSource(s: ItemSummary, item: StashItem | null = null): BrandSource {
  const p = item && SWATCH_KINDS.has(item.kind) ? (item.payload as { swatches?: Swatch[]; palette?: Swatch[] }) : null;
  const swatches = (p?.swatches ?? p?.palette ?? []).slice(0, 24);
  return {
    id: s.id, kind: s.kind, title: s.title, tags: s.tags.slice(0, 40), colors: s.colors.slice(0, 12),
    typefaces: s.typefaces.slice(0, 12), packetType: s.packetType, cover: s.cover,
    ...(swatches.length ? { swatches: swatches.map((w) => ({ hex: w.hex, name: w.name, role: w.role, usage: w.usage })) } : {}),
  };
}

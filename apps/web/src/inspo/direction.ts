import type { Direction, ItemSummary } from "@stash/schema";
import { directionProps, DIRECTION_REFS_MIN, structureLabel } from "@/genui/lib/direction/source";

const MERGE_DISTANCE = 28;
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export function mergePalette(lists: readonly (readonly string[])[], max = 6): string[] {
  const swatches: { hex: string; rgb: [number, number, number]; weight: number; first: number }[] = [];
  let order = 0;
  for (const list of lists) list.forEach((raw, rank) => {
    if (!/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(raw)) return;
    const hex = raw.slice(0, 7).toUpperCase(), c = rgb(hex), near = swatches.find((s) => dist(s.rgb, c) < MERGE_DISTANCE);
    if (near) near.weight += 1 / (rank + 1); else swatches.push({ hex, rgb: c, weight: 1 / (rank + 1), first: order++ });
  });
  return swatches.sort((a, b) => b.weight - a.weight || a.first - b.first).slice(0, max).map((s) => s.hex);
}

const ARCHETYPES: [string, string[], string[]][] = [
  ["editorial-index", [], ["editorial", "magazine", "typography", "type", "newsletter", "print"]],
  ["full-bleed-gallery", ["image", "shot"], ["portfolio", "photography", "art-direction", "cinematic", "fashion"]],
  ["bento-grid", ["bento"], ["bento", "card", "dashboard"]],
  ["split-hero", ["site-section"], ["saas", "software", "tech", "ui", "mobile-app", "form"]],
  ["product-grid", [], ["ecommerce", "product", "clothing", "streetwear", "packaging", "accessories"]],
  ["scroll-story", ["motion-site", "video"], ["motion", "scroll", "3d", "experimental", "micro-interaction"]],
  ["type-led-poster", [], ["poster", "bold", "bold-color", "campaign", "wordmark"]],
  ["quiet-centred", [], ["minimal", "luxury", "elegant", "monochrome"]],
];

export function structureOf(refs: readonly ItemSummary[]): string {
  const votes = ARCHETYPES.map(() => 0);
  for (const s of refs) {
    const tags = new Set(s.tags.map((t) => t.toLowerCase().trim())), kind = s.packetType ?? s.kind;
    ARCHETYPES.forEach(([, kinds, aTags], i) => { if (kinds.includes(kind)) votes[i]! += 1; for (const t of aTags) if (tags.has(t)) votes[i]! += 1; });
  }
  const best = Math.max(...votes);
  return best > 0 ? ARCHETYPES[votes.indexOf(best)]![0] : "editorial-index";
}

export function fontOf(refs: readonly ItemSummary[], hasLocalFiles: (itemId: string) => boolean, byName: (name: string) => string | null): string | null {
  const own = refs.find((s) => s.kind === "font-family" && hasLocalFiles(s.id));
  if (own) return own.id;
  const named = new Map<string, number>();
  for (const s of refs) for (const t of s.typefaces) { const k = t.trim().toLowerCase(); named.set(k, (named.get(k) ?? 0) + 1); }
  for (const [name] of [...named].sort((a, b) => b[1] - a[1])) { const id = byName(name); if (id) return id; }
  return null;
}

export class DirectionInputError extends Error {}

export function buildDirection(refs: readonly ItemSummary[], fonts: { hasLocalFiles: (id: string) => boolean; byName: (name: string) => string | null }): Direction {
  if (refs.length < DIRECTION_REFS_MIN) throw new DirectionInputError(`choose at least ${DIRECTION_REFS_MIN} references`);
  const structure = structureOf(refs);
  const parsed = directionProps.safeParse({ title: `${structureLabel(structure)} · ${refs.length} references`, palette: mergePalette(refs.map((s) => s.colors)), fontItemId: fontOf(refs, fonts.hasLocalFiles, fonts.byName), structure, referenceIds: refs.map((s) => s.id) });
  if (!parsed.success) throw new DirectionInputError("these references do not make a direction");
  return parsed.data;
}

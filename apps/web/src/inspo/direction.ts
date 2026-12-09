/**
 * A design direction from 2–5 chosen references (inspo.md slice 5; wave 2 slice 2E). Deterministic and local: no
 * model, no network. Every field is observed from the references' own library data, so a direction never claims a
 * source the person did not pick:
 *   palette   the references' own colours, weighted by their rank in each item, near-duplicates merged
 *   font      a font-family item among the references, else a library font-family named in their typefaces, with
 *             local files only (the specimen loads the real file); else null (system stack)
 *   structure an archetype voted by their kinds and tags; "editorial-index" when nothing votes
 *   title     built from the structure and the count, never from scraped titles
 * Item text is third-party data: it is matched against fixed word lists, never copied into the direction.
 */
import type { Direction, ItemSummary } from "@stash/schema";
import { directionProps, DIRECTION_REFS_MIN, structureLabel } from "@/genui/lib/direction/source";

export const DIRECTION_PALETTE_MAX = 6;
/** Two colours closer than this (RGB distance) are one swatch. */
const MERGE_DISTANCE = 28;

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Merged palette: each item's colours count 1, 1/2, 1/3 … by rank; heaviest first (the dominant colour leads). */
export function mergePalette(lists: readonly (readonly string[])[], max = DIRECTION_PALETTE_MAX): string[] {
  const swatches: { hex: string; rgb: [number, number, number]; weight: number; first: number }[] = [];
  let order = 0;
  for (const list of lists) {
    list.forEach((raw, rank) => {
      if (!/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(raw)) return;
      const hex = raw.slice(0, 7).toUpperCase();
      const c = rgb(hex);
      const w = 1 / (rank + 1);
      const near = swatches.find((s) => dist(s.rgb, c) < MERGE_DISTANCE);
      if (near) near.weight += w;
      else swatches.push({ hex, rgb: c, weight: w, first: order++ });
    });
  }
  return swatches
    .sort((a, b) => b.weight - a.weight || a.first - b.first)
    .slice(0, max)
    .map((s) => s.hex);
}

/** Archetypes in tie-break order, each with the kinds and tags that vote for it. */
const ARCHETYPES: { name: string; kinds: string[]; tags: string[] }[] = [
  { name: "editorial-index", kinds: [], tags: ["editorial", "magazine", "typography", "type", "newsletter", "print"] },
  { name: "full-bleed-gallery", kinds: ["image", "shot"], tags: ["portfolio", "photography", "art-direction", "cinematic", "fashion"] },
  { name: "bento-grid", kinds: ["bento"], tags: ["bento", "card", "dashboard"] },
  { name: "split-hero", kinds: ["site-section"], tags: ["saas", "software", "tech", "ui", "mobile-app", "form"] },
  { name: "product-grid", kinds: [], tags: ["ecommerce", "product", "clothing", "streetwear", "packaging", "accessories"] },
  { name: "scroll-story", kinds: ["motion-site", "video"], tags: ["motion", "scroll", "3d", "experimental", "micro-interaction"] },
  { name: "type-led-poster", kinds: [], tags: ["poster", "bold", "bold-color", "campaign", "wordmark"] },
  { name: "quiet-centred", kinds: [], tags: ["minimal", "luxury", "elegant", "monochrome"] },
];
const DEFAULT_STRUCTURE = "editorial-index";

export function structureOf(refs: readonly ItemSummary[]): string {
  const votes = ARCHETYPES.map(() => 0);
  for (const s of refs) {
    const tags = new Set(s.tags.map((t) => t.toLowerCase().trim()));
    const kind = s.packetType ?? s.kind;
    ARCHETYPES.forEach((a, i) => {
      if (a.kinds.includes(kind)) votes[i]! += 1;
      for (const t of a.tags) if (tags.has(t)) votes[i]! += 1;
    });
  }
  const best = Math.max(...votes);
  return best > 0 ? ARCHETYPES[votes.indexOf(best)]!.name : DEFAULT_STRUCTURE;
}

/** Library font families with local files, by lower-case family name. */
export type FontIndex = (name: string) => string | null;

export function fontOf(refs: readonly ItemSummary[], hasLocalFiles: (itemId: string) => boolean, byName: FontIndex): string | null {
  const own = refs.find((s) => s.kind === "font-family" && hasLocalFiles(s.id));
  if (own) return own.id;
  const named = new Map<string, number>();
  for (const s of refs) for (const t of s.typefaces) named.set(t.trim().toLowerCase(), (named.get(t.trim().toLowerCase()) ?? 0) + 1);
  for (const [name] of [...named].sort((a, b) => b[1] - a[1])) {
    const id = byName(name);
    if (id) return id;
  }
  return null;
}

export class DirectionInputError extends Error {}

/** The direction for these references, in the order the person chose them. Throws DirectionInputError. */
export function buildDirection(refs: readonly ItemSummary[], fonts: { hasLocalFiles: (id: string) => boolean; byName: FontIndex }): Direction {
  if (refs.length < DIRECTION_REFS_MIN) throw new DirectionInputError(`choose at least ${DIRECTION_REFS_MIN} references`);
  const structure = structureOf(refs);
  const direction = {
    title: `${structureLabel(structure)} · ${refs.length} references`,
    palette: mergePalette(refs.map((s) => s.colors)),
    fontItemId: fontOf(refs, fonts.hasLocalFiles, fonts.byName),
    structure,
    referenceIds: refs.map((s) => s.id),
  };
  const parsed = directionProps.safeParse(direction);
  if (!parsed.success) throw new DirectionInputError("these references do not make a direction");
  return parsed.data;
}

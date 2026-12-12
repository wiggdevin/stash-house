/**
 * A brand kit spec from library items: palette (stored swatches with roles first, then clustered item colours),
 * typefaces, logos, picked components and voice words. Library text is data: names are cleaned to the schema's
 * character set and nothing in it is read as an instruction.
 */
import { BrandKitSpecSchema, type BrandAsset, type BrandKitSpec, type ItemKind, type MadeFrom, type SizedMedia } from "@stash/schema";
import { hexToOklch, parseHex, toHex } from "../color";
import { assignRoles } from "./assign";
import { clusterColors } from "./cluster";
import { matches, type RoleSwatch } from "./roles";
import { pickTypefaces, type FontOption } from "./type";

/** The parts of an ItemSummary (plus a palette payload's swatches) the engine reads. */
export type BrandSource = {
  id: string;
  kind: ItemKind;
  title: string;
  tags: readonly string[];
  colors: readonly string[];
  typefaces: readonly string[];
  packetType: string | null;
  cover: SizedMedia | null;
  /** Role-tagged swatches from a palette, design-kit or brand-guideline payload. */
  swatches?: readonly RoleSwatch[];
};

export type DeriveBrandInput = {
  name: string;
  sources: readonly BrandSource[];
  /** An explicit palette replaces the sources' colours. */
  palette?: readonly string[];
  /** Library font-family items to match typeface names against. */
  fonts?: readonly FontOption[];
  /** Fonts the user chose (display first). */
  explicitFonts?: readonly FontOption[];
  /** Source ids the user picked as components. */
  componentIds?: readonly string[];
};

export type DerivedBrandKit = { spec: BrandKitSpec; madeFrom: MadeFrom[]; notes: string[] };

export const BRAND_DEFAULTS = { baseSize: 16, scaleRatio: 1.25, radius: 12 } as const;
const LOGO_WORDS = /\b(logo|logos|logotype|wordmark|lettermark|monogram|symbol|mark)\b/i;
const STOP = new Set([
  "logo", "logos", "brand", "branding", "identity", "design", "inspiration", "image", "images", "video", "font", "fonts",
  "typeface", "typography", "palette", "color", "colors", "colour", "colours", "website", "web", "ui", "app", "kit",
  "style", "template", "rebrand", "savee", "refero", "mobbin", "screenshot", "case", "study", "the", "and", "of",
]);

const safeHex = (raw: string): string | null => {
  try {
    return toHex(parseHex(raw.trim().slice(0, 7)));
  } catch {
    return null;
  }
};

/** A library word or name cut to the schema's label rules (≤ 40, no markup characters), or null. */
export function cleanLabel(raw: string, max = 40): string | null {
  const s = raw.replace(/[<>{}`;\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return s || null;
}

export const isLogoSource = (s: BrandSource) => s.packetType === "logo" || LOGO_WORDS.test(s.tags.join(" ")) || LOGO_WORDS.test(s.title);

/** Cover art from another kind is a preview, not an image layer. */
export function isLocalImage(s: Pick<BrandSource, "kind" | "cover">): s is { kind: "image"; cover: SizedMedia & { media: BrandAsset["media"] } } {
  return s.kind === "image" && !!s.cover && s.cover.media.root !== "remote";
}

/** A source's cover as a brand asset; null when it has no local image. */
export function sourceAsset(s: BrandSource, role: BrandAsset["role"]): BrandAsset | null {
  if (!isLocalImage(s)) return null;
  const c = s.cover;
  return { itemId: s.id, part: null, role, itemKind: s.kind, title: s.title.slice(0, 200), media: c.media, mediaKind: "image", width: c.width, height: c.height };
}

function voiceWords(sources: readonly BrandSource[]): string[] {
  const counts = new Map<string, number>();
  for (const s of sources) {
    for (const t of new Set(s.tags.map((x) => x.toLowerCase().trim()))) {
      if (!/^[a-z][a-z -]{2,23}$/.test(t) || STOP.has(t)) continue;
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 6)
    .map(([t]) => t.replace(/\b\w/, (c) => c.toUpperCase()));
}

export function deriveBrandKit(input: DeriveBrandInput): DerivedBrandKit {
  const notes: string[] = [];
  const sources = input.sources;
  const picked = new Set(input.componentIds ?? []);
  const role = new Map<string, MadeFrom["role"]>();
  const use = (id: string, r: MadeFrom["role"]) => {
    const order: MadeFrom["role"][] = ["component", "media", "font", "palette", "reference"];
    const was = role.get(id);
    if (!was || order.indexOf(r) < order.indexOf(was)) role.set(id, r);
  };
  sources.forEach((s) => use(s.id, "reference"));

  // Palette
  let candidates: RoleSwatch[];
  const explicit = (input.palette ?? []).map(safeHex).filter((h): h is string => !!h);
  if (explicit.length >= 2) {
    // The first near-neutral colour given is the page ground; the rest keep their order.
    const ground = explicit.find((h) => hexToOklch(h).c < 0.04);
    candidates = explicit.map((hex) => (hex === ground ? { hex, usage: "background" } : { hex }));
  } else {
    const stored = sources.flatMap((s) => (s.swatches ?? []).map((w) => ({ w, id: s.id })));
    stored.forEach(({ id }) => use(id, "palette"));
    sources.filter((s) => s.colors.length).forEach((s) => use(s.id, "palette"));
    const clusters = clusterColors(sources.map((s) => s.colors), 8);
    const seen = new Set<string>();
    candidates = [];
    for (const { w } of stored) {
      const hex = safeHex(w.hex);
      if (hex && !seen.has(hex)) seen.add(hex), candidates.push({ ...w, hex });
    }
    // Without a stored background, the heaviest near-neutral colour is the page ground (the sources' dominant neutral).
    const hasGround = candidates.some((c) => matches(c, ["background", "canvas", "page"]));
    const ground = hasGround ? null : clusters.find((c) => hexToOklch(c.hex).c < 0.04)?.hex;
    for (const c of clusters) if (!seen.has(c.hex)) seen.add(c.hex), candidates.push(c.hex === ground ? { hex: c.hex, usage: "background" } : { hex: c.hex });
    if (candidates.length < 2) notes.push("The sources hold fewer than two colours, so the kit uses the app's neutral colours.");
  }
  const palette = assignRoles(candidates.slice(0, 16));

  // Type
  const named = [...sources.flatMap((s) => s.typefaces), ...sources.filter((s) => s.kind === "font-family").map((s) => s.title)];
  const typefaces = pickTypefaces(named, input.fonts ?? [], input.explicitFonts ?? []);
  typefaces.forEach((t) => t.fontItemId && use(t.fontItemId, "font"));
  if (!typefaces.some((t) => t.fontItemId)) notes.push("No library font file matched; text uses the system stack under the named family.");

  // Logos and components
  const assets: BrandAsset[] = [];
  for (const s of sources.filter((x) => !picked.has(x.id) && isLogoSource(x)).slice(0, 4)) {
    const a = sourceAsset(s, "logo");
    if (a) assets.push(a), use(s.id, "media");
  }
  for (const id of picked) {
    const s = sources.find((x) => x.id === id);
    const a = s && sourceAsset(s, "component");
    if (a) assets.push(a), use(id, "component");
    else notes.push(`Component ${id} has no local image and was skipped.`);
  }

  const spec = BrandKitSpecSchema.parse({
    name: input.name.trim().slice(0, 120) || "Brand kit",
    palette,
    typefaces,
    ...BRAND_DEFAULTS,
    assets: assets.slice(0, 12),
    voice: voiceWords(sources).map((v) => cleanLabel(v)).filter((v): v is string => !!v),
    sourceItemIds: sources.map((s) => s.id).slice(0, 40),
  });
  const madeFrom: MadeFrom[] = [...role].map(([itemId, r]) => ({ itemId, part: null, role: r }));
  return { spec, madeFrom, notes };
}

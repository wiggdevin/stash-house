import {
  FontWeightSchema, HexSchema, canvasRepresentation, joinLibraryPath, kindForLibraryRow,
  type Asset, type AssetKind, type Chapter, type FontPick, type ItemKind, type ItemSummary, type MediaRef,
  type PacketType, type Provenance, type SizedMedia, type StashItem, type Swatch, type Typeface,
} from "@stash/schema";
import type { RawLibraryItem, RawPacket } from "./raw";

type FontFile = Extract<StashItem, { kind: "font-family" }>["payload"]["files"][number];
type Exists = (libraryPath: string) => boolean;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const pos = (v: unknown): number | null => { const n = num(v); return n !== null && n > 0 ? n : null; };
const sized = (media: MediaRef, width: unknown, height: unknown): SizedMedia => ({ media, width: pos(width), height: pos(height) });
const mediaFor = (file: string | null, remote: string | null): MediaRef | null => file ? { root: "library", path: file } : remote ? { root: "remote", url: remote } : null;
const SOURCE_ALIASES: Record<string, string> = { "rebrand.gallery": "rebrand", MotionSites: "motionsites", "refero.design": "refero", "webestica.com": "webestica" };
const ROW_EXTRAS = ["assetId", "bucket", "pageUrl", "saves", "savedBy", "curator", "brand", "industry", "agency", "year", "run"] as const;
const ASSET_KIND: Record<string, AssetKind> = { image: "image", video: "video", gif: "gif", svg: "svg", pdf: "pdf", font: "font" };
const rowKind = (row: RawLibraryItem): ItemKind => kindForLibraryRow({ id: row.id, packetType: row.packetType ?? null, mediaKind: row.kind });
const validHexes = (values: unknown): string[] => arr(values).map((v) => (isObj(v) ? (str(v.hex) ?? str(v.color)) : str(v))).filter((v): v is string => v !== null && HexSchema.safeParse(v).success);

export function isPlaceholderPrompt(text: string | null | undefined): boolean {
  const t = text?.trim() ?? "";
  return !t || t === "1" || /^Get the style with UUID\b/.test(t);
}

const strs = (v: unknown): string[] => arr(v).map(str).filter((s): s is string => s !== null);
/** A font's own pick notes. Unreadable ones are left out: the font itself still works. */
function fontPick(v: unknown): FontPick | null {
  const score = isObj(v) ? num(v.score) : null;
  if (!isObj(v) || score === null || score < 0 || score > 10) return null;
  return {
    score, voice: strs(v.voice), roles: strs(v.roles), bestFor: strs(v.bestFor), avoid: strs(v.avoid), alternativeTo: strs(v.alternativeTo),
    pairsWith: arr(v.pairsWith).flatMap((p) => (isObj(p) && str(p.family) && str(p.slug) ? [{ itemId: `fonts-${str(p.slug)!}`, family: str(p.family)!, role: str(p.role) }] : [])),
  };
}
const fontWeight = (v: unknown): string | null => { const s = typeof v === "number" ? String(v) : str(v); return s && FontWeightSchema.safeParse(s).success ? s : null; };

export function buildSummary(row: RawLibraryItem): ItemSummary {
  const isVideo = row.kind === "video", own = mediaFor(row.file, row.remote);
  const pick = row.packetType === "font-family" ? fontPick(row.font) : null;
  const coverRef: MediaRef | null = isVideo ? (row.poster ? { root: "library", path: row.poster } : null) : own;
  return {
    id: row.id, kind: rowKind(row), title: row.title, summary: row.note ?? null, tags: row.tags, colors: validHexes(row.colors), boards: row.boards,
    cover: coverRef ? sized(coverRef, row.width, row.height) : null, playable: isVideo || row.kind === "gif" ? own : null,
    source: SOURCE_ALIASES[row.source] ?? row.source, sourceUrl: row.sourceUrl || null, packetType: row.packetType ?? null,
    assetCount: row.assetCount ?? 0, typefaces: row.typefaces ?? [], hasPrompt: row.packetType === "style" ? false : (row.hasPrompt ?? false),
    commercialUse: row.rights.commercialUse, origin: "library", ...(pick && { font: pick }),
  };
}
function derivePoster(libPath: string, exists: Exists): MediaRef | null {
  const base = libPath.replace(/\.[^./]+$/, "");
  for (const c of [`${base}.poster.jpg`, `${base}-poster.jpg`, `${base}.jpg`, `${base}-frame.jpg`]) if (c !== libPath && exists(c)) return { root: "library", path: c };
  return null;
}
const assetMedia = (a: Asset): SizedMedia => ({ media: a.media, width: a.width, height: a.height });
const buildAssets = (packetPath: string, packet: RawPacket, exists: Exists): Asset[] => packet.assets.map((a) => {
  const kind = ASSET_KIND[a.kind] ?? "file", path = joinLibraryPath(packetPath, a.file);
  const poster: MediaRef | null = a.poster ? { root: "library", path: joinLibraryPath(packetPath, a.poster) } : kind === "svg" ? { root: "library", path: `${path}.png` } : kind === "video" ? derivePoster(path, exists) : null;
  return { label: a.label ?? a.file, role: a.role ?? "asset", kind, media: { root: "library", path }, poster, width: pos(a.width), height: pos(a.height), durationS: num(a.duration), sourceUrl: a.sourceUrl ?? null, chapterStart: num(a.chapterStart), tags: a.tags ?? [] };
});
const swatches = (packet: RawPacket | null): Swatch[] => arr(packet?.palette).flatMap((p): Swatch[] => {
  const hex = isObj(p) ? str(p.hex) : null;
  return hex && HexSchema.safeParse(hex).success && isObj(p) ? [{ name: str(p.name) ?? hex, hex, role: str(p.role), usage: str(p.usage) ?? str(p.use) }] : [];
});
const typefaces = (packet: RawPacket | null): Typeface[] => arr(packet?.typefaces).flatMap((t): Typeface[] =>
  isObj(t) && str(t.name) ? [{ name: str(t.name)!, role: str(t.role), foundry: str(t.foundry), licence: str(t.licence), url: str(t.url), classification: str(t.classification), substitute: str(t.substitute) }] : [],
);
export const chapters = (values: unknown): Chapter[] => arr(values).flatMap((c): Chapter[] => {
  const title = isObj(c) ? (str(c.title) ?? str(c.name)) : null;
  if (!title || !isObj(c)) return [];
  const start = num(c.start ?? c.t), page = num(c.pdfPage);
  return [{ title, label: str(c.label), startS: start !== null && start >= 0 ? start : null, page: page !== null && page >= 0 ? Math.round(page) : null }];
});
function partsFor(kind: ItemKind, palette: Swatch[], faces: Typeface[], assets: Asset[], prompt: string | null): string[] {
  const parts = [...(palette.length ? ["palette"] : []), ...(prompt ? ["prompt"] : [])];
  if (kind === "design-kit" || kind === "brand-guideline" || kind === "site-template") parts.push(...faces.map((_, i) => `typefaces[${i}]`), ...assets.map((_, i) => `assets[${i}]`));
  return parts;
}

export function buildItem(row: RawLibraryItem, packet: RawPacket | null, ctx: { exists: Exists }): StashItem {
  if (row.packet && !packet) throw new Error(`packet.json missing for ${row.id} (${row.packet})`);
  const kind = rowKind(row), summary = buildSummary(row), meta: Record<string, unknown> = packet?.meta ?? {};
  const packetPath = row.packet ?? null, assets = packet && packetPath ? buildAssets(packetPath, packet, ctx.exists) : [];
  const palette = swatches(packet), faces = typefaces(packet), rawPrompt = packet?.prompt ?? null;
  const prompt = isPlaceholderPrompt(rawPrompt) ? null : rawPrompt, own = mediaFor(row.file, row.remote);
  if (!own) throw new Error(`item ${row.id} has neither file nor remote`);
  const poster: MediaRef | null = row.poster ? { root: "library", path: row.poster } : null;
  const width = pos(row.width), height = pos(row.height), sourceMeta: Record<string, unknown> = {};
  for (const key of ROW_EXTRAS) if (row[key] !== undefined) sourceMeta[key] = row[key];
  for (const [key, value] of Object.entries(meta)) if (key !== "style" && key !== "layout") sourceMeta[`meta.${key}`] = value;

  const provenance: Provenance = {
    origin: "library", source: summary.source, sourceUrl: row.sourceUrl || null, packetPath,
    packetType: row.packetType ?? null, run: row.run ?? null, derivedFrom: null, sourceMeta,
  };
  const docPath = packetPath && ctx.exists(`${packetPath}/doc.md`) ? `${packetPath}/doc.md` : null;
  const links = arr(packet?.links).flatMap((l) => (isObj(l) && str(l.url) ? [{ label: str(l.label) ?? str(l.url)!, url: str(l.url)! }] : []));
  const mainAsset = assets.find((a) => a.media.root === "library" && row.file !== null && a.media.path === row.file);
  const envelope = {
    id: row.id, title: row.title, summary: packet?.summary ?? row.note ?? null, tags: row.tags,
    colors: summary.colors, boards: row.boards, cover: summary.cover, assets, links, provenance,
    rights: row.rights, commercialReference: row.commercial ?? null, docPath,
    canvas: canvasRepresentation(kind, { width, height }, partsFor(kind, palette, faces, assets, prompt)),
    createdAt: null, updatedAt: null,
  };

  switch (kind) {
    case "image": return { ...envelope, kind, payload: { media: own, width, height } };
    case "video": return { ...envelope, kind, payload: { media: own, poster, width, height, durationS: mainAsset?.durationS ?? null, chapters: [] } };
    case "gif": return { ...envelope, kind, payload: { media: own, poster, width, height } };
    case "font-family": {
      const recorded = new Map((packet?.assets ?? []).map((a) => [joinLibraryPath(packetPath ?? "", a.file), a]));
      const files = assets.filter((a) => a.kind === "font").flatMap((a): FontFile[] => {
        const path = a.media.root === "library" ? a.media.path : "", ext = path.split(".").pop()?.toLowerCase();
        const fmt = ext === "ttf" || ext === "otf" || ext === "woff" || ext === "woff2" ? ext : null;
        if (!fmt) return [];
        const own = recorded.get(path), weight = fontWeight(own?.weight);
        const italic = own?.style ? /italic|oblique/i.test(own.style) : /italic/i.test(`${path} ${a.label}`);
        return [{ label: a.label, media: a.media, style: italic ? "italic" : "normal", format: fmt, variable: own?.variable ?? /\[[^\]]+\]/.test(path), ...(weight && { weight }) }];
      });
      const css = isObj(meta.css) ? meta.css : {};
      return {
        ...envelope, kind, payload: {
          family: faces[0]?.name ?? row.title, classification: str(meta.classification), designer: str(meta.designer),
          licence: str(meta.licence) ?? faces[0]?.licence ?? null, variable: meta.variable === true,
          weights: arr(meta.weights).map(num).filter((n): n is number => n !== null), styles: arr(meta.styles).map(str).filter((s): s is string => s !== null),
          axes: arr(meta.axes).flatMap((a) => {
            if (!isObj(a)) return [];
            const tag = str(a.tag), min = num(a.min), max = num(a.max), def = num(a.defaultValue ?? a.default);
            return tag && min !== null && max !== null && def !== null ? [{ tag, min, max, default: def }] : [];
          }),
          files, specimens: assets.filter((a) => a.kind === "image").map(assetMedia),
          pairsWith: arr(meta.pairsWith).flatMap((p) => (isObj(p) && str(p.family) ? [{ family: str(p.family)!, role: str(p.role) }] : [])),
          cssFamily: str(css.fontFamily)?.split(",")[0]?.replace(/["']/g, "").trim() ?? null, sampleText: null, ...(summary.font && { pick: summary.font }),
        },
      };
    }
    case "design-kit": {
      const variant = row.packetType === "style" ? "style-system" : row.packetType === "brand" ? "identity" : "bento";
      const layout = isObj(meta.layout) ? meta.layout : null, film = isObj(meta.film) ? meta.film : null, filmUrl = str(meta.filmUrl);
      const bentoFilm = layout && isObj(layout.bentoFilm) && str(layout.bentoFilm.file) && packetPath ? layout.bentoFilm : null;
      return {
        ...envelope, kind, payload: {
          variant, palette, typefaces: faces, members: [], spec: isObj(meta.style) ? meta.style : layout,
          tokens: arr(meta.tokens).flatMap((t) => (isObj(t) && str(t.token) && str(t.value) ? [{ token: str(t.token)!, value: str(t.value)! }] : [])),
          film: bentoFilm ? sized({ root: "library", path: joinLibraryPath(packetPath!, str(bentoFilm.file)!) }, bentoFilm.width, bentoFilm.height)
            : filmUrl && /^https?:\/\//.test(filmUrl) ? sized({ root: "remote", url: filmUrl }, null, null) : null,
          chapters: chapters(film?.chapters),
        },
      };
    }
    case "motion": return {
      ...envelope, kind, payload: {
        variant: row.packetType === "intro" ? "intro-film" : row.packetType === "background" ? "background-loop" : "logo-animation",
        media: own, poster, width, height, durationS: mainAsset?.durationS ?? num(isObj(meta.film) ? meta.film.duration : null),
        loop: row.packetType === "background", chapters: chapters(meta.chapters), spec: null,
      },
    };
    case "brand-guideline": return {
      ...envelope, kind, payload: {
        palette, typefaces: faces, chapters: chapters(meta.chapters), pdf: assets.find((a) => a.kind === "pdf")?.media ?? null, format: str(meta.format),
        pages: assets.filter((a) => (a.role === "page" || a.role === "entry") && a.kind === "image").map((a, i) => ({ label: a.label, media: assetMedia(a), page: i })),
      },
    };
    case "site-template": {
      if (!packet) {
        const full = `templates/savee-site/${row.id.replace(/^savee-template-/, "")}/home-full.png`;
        const pages = [{ name: "Home", url: null, media: sized(own, width, height), fullHeight: null }];
        if (ctx.exists(full)) pages.push({ name: "Home (full page)", url: null, media: sized({ root: "library", path: full }, null, null), fullHeight: null });
        return { ...envelope, kind, payload: { variant: "site-maker", scope: "site", pages, demoUrl: row.sourceUrl || null, tech: [], palette, typefaces: faces, prompt: null, motion: null, sourceFolder: null } };
      }
      const variant = row.packetType === "motion-site" ? "motion-site" : row.packetType === "site-section" ? "section" : "page-template";
      const pageRoles = new Set(["cover", "page", "preview", "tile", "entry"]);
      return {
        ...envelope, kind, payload: {
          variant, scope: variant === "section" ? "section" : "site",
          pages: assets.filter((a) => pageRoles.has(a.role) && (a.kind === "image" || a.kind === "gif")).map((a) => ({ name: a.label, url: a.sourceUrl, media: assetMedia(a), fullHeight: a.height })),
          demoUrl: str(meta.demoUrl) ?? str(meta.liveUrl) ?? null, tech: arr(meta.techStack).map(str).filter((s): s is string => s !== null),
          palette, typefaces: faces, prompt, motion: row.kind === "video" ? sized(own, width, height) : null, sourceFolder: null,
        },
      };
    }
    default: throw new Error(`library rows never map to ${kind} (row ${row.id})`);
  }
}

export type { PacketType };

/**
 * Turns library.json rows (+ packet.json when present) into ItemSummary and StashItem.
 * Pure apart from optional existence checks (`exists`), so tests can run it on synthetic rows.
 */
import {
  HexSchema,
  canvasRepresentation,
  joinLibraryPath,
  kindForLibraryRow,
  type Asset,
  type AssetKind,
  type Chapter,
  type ItemKind,
  type ItemSummary,
  type MediaRef,
  type PacketType,
  type Provenance,
  type SizedMedia,
  type StashItem,
  type Swatch,
  type Typeface,
} from "@stash/schema";
import type { RawLibraryItem, RawPacket } from "./raw";

type FontFile = Extract<StashItem, { kind: "font-family" }>["payload"]["files"][number];

export type Exists = (libraryPath: string) => boolean;

// ---------------------------------------------------------------------------
// small typed readers for unknown JSON
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const pos = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
};

// ---------------------------------------------------------------------------
// normalisation
// ---------------------------------------------------------------------------

const SOURCE_ALIASES: Record<string, string> = {
  "rebrand.gallery": "rebrand",
  MotionSites: "motionsites",
  "refero.design": "refero",
  "webestica.com": "webestica",
};
export function normaliseSource(source: string): string {
  return SOURCE_ALIASES[source] ?? source;
}

export function validHexes(values: unknown): string[] {
  return arr(values)
    .map((v) => (isObj(v) ? (str(v.hex) ?? str(v.color)) : str(v)))
    .filter((v): v is string => v !== null && HexSchema.safeParse(v).success);
}

/** Placeholder prompts: the string "1" (2 motion-site packets) and refero pointers ("Get the style with UUID ..."). */
export function isPlaceholderPrompt(text: string | null | undefined): boolean {
  if (!text) return true;
  const t = text.trim();
  return t === "" || t === "1" || /^Get the style with UUID\b/.test(t);
}

function mediaFor(file: string | null, remote: string | null): MediaRef | null {
  if (file) return { root: "library", path: file };
  if (remote) return { root: "remote", url: remote };
  return null;
}

const ROW_EXTRAS = ["assetId", "bucket", "pageUrl", "saves", "savedBy", "curator", "brand", "industry", "agency", "year", "run"] as const;

// ---------------------------------------------------------------------------
// summary (library.json only)
// ---------------------------------------------------------------------------

export function rowKind(row: RawLibraryItem): ItemKind {
  return kindForLibraryRow({ id: row.id, packetType: row.packetType ?? null, mediaKind: row.kind });
}

export function buildSummary(row: RawLibraryItem): ItemSummary {
  const kind = rowKind(row);
  const isVideo = row.kind === "video";
  const own = mediaFor(row.file, row.remote);
  const coverRef: MediaRef | null = isVideo ? (row.poster ? { root: "library", path: row.poster } : null) : own;
  return {
    id: row.id,
    kind,
    title: row.title,
    summary: row.note ?? null,
    tags: row.tags,
    colors: validHexes(row.colors),
    boards: row.boards,
    cover: coverRef ? { media: coverRef, width: pos(row.width), height: pos(row.height) } : null,
    playable: isVideo || row.kind === "gif" ? own : null,
    source: normaliseSource(row.source),
    sourceUrl: row.sourceUrl || null,
    packetType: row.packetType ?? null,
    assetCount: row.assetCount ?? 0,
    typefaces: row.typefaces ?? [],
    // `hasPrompt` over-reports: style prompts are pointers. Motion-site "1" placeholders are fixed on full read.
    hasPrompt: row.packetType === "style" ? false : (row.hasPrompt ?? false),
    commercialUse: row.rights.commercialUse,
    origin: "library",
  };
}

// ---------------------------------------------------------------------------
// full item (library.json row + packet.json)
// ---------------------------------------------------------------------------

const ASSET_KIND: Record<string, AssetKind> = {
  image: "image",
  video: "video",
  gif: "gif",
  svg: "svg",
  pdf: "pdf",
  font: "font",
};

function derivePoster(libPath: string, exists: Exists): MediaRef | null {
  const base = libPath.replace(/\.[^./]+$/, "");
  for (const candidate of [`${base}.poster.jpg`, `${base}-poster.jpg`, `${base}.jpg`, `${base}-frame.jpg`]) {
    if (candidate !== libPath && exists(candidate)) return { root: "library", path: candidate };
  }
  return null;
}

export function buildAssets(packetPath: string, packet: RawPacket, exists: Exists): Asset[] {
  return packet.assets.map((a) => {
    const kind = ASSET_KIND[a.kind] ?? "file";
    const path = joinLibraryPath(packetPath, a.file);
    let poster: MediaRef | null = a.poster ? { root: "library", path: joinLibraryPath(packetPath, a.poster) } : null;
    if (!poster && kind === "svg") poster = { root: "library", path: `${path}.png` }; // svg is never served raw
    if (!poster && kind === "video") poster = derivePoster(path, exists);
    return {
      label: a.label ?? a.file,
      role: a.role ?? "asset",
      kind,
      media: { root: "library", path },
      poster,
      width: pos(a.width),
      height: pos(a.height),
      durationS: num(a.duration),
      sourceUrl: a.sourceUrl ?? null,
      chapterStart: num(a.chapterStart),
      tags: a.tags ?? [],
    };
  });
}

function swatches(packet: RawPacket | null): Swatch[] {
  return arr(packet?.palette).flatMap((p): Swatch[] => {
    if (!isObj(p)) return [];
    const hex = str(p.hex);
    if (!hex || !HexSchema.safeParse(hex).success) return [];
    return [{ name: str(p.name) ?? hex, hex, role: str(p.role), usage: str(p.usage) ?? str(p.use) }];
  });
}

function typefaces(packet: RawPacket | null): Typeface[] {
  return arr(packet?.typefaces).flatMap((t): Typeface[] => {
    if (!isObj(t) || !str(t.name)) return [];
    return [
      {
        name: str(t.name)!,
        role: str(t.role),
        foundry: str(t.foundry),
        licence: str(t.licence),
        url: str(t.url),
        classification: str(t.classification),
        substitute: str(t.substitute),
      },
    ];
  });
}

/** Folds the three chapter shapes of the data home into Chapter. */
export function chapters(values: unknown): Chapter[] {
  return arr(values).flatMap((c): Chapter[] => {
    if (!isObj(c)) return [];
    const title = str(c.title) ?? str(c.name);
    if (!title) return [];
    const start = num(c.start ?? c.t);
    const page = num(c.pdfPage);
    return [
      {
        title,
        label: str(c.label),
        startS: start !== null && start >= 0 ? start : null,
        page: page !== null && page >= 0 ? Math.round(page) : null,
      },
    ];
  });
}

function sized(media: MediaRef, width: unknown, height: unknown): SizedMedia {
  return { media, width: pos(width), height: pos(height) };
}

function partsFor(kind: ItemKind, palette: Swatch[], faces: Typeface[], assets: Asset[], prompt: string | null): string[] {
  const parts: string[] = [];
  if (palette.length > 0) parts.push("palette");
  if (prompt) parts.push("prompt");
  if (kind === "design-kit" || kind === "brand-guideline" || kind === "site-template") {
    faces.forEach((_, i) => parts.push(`typefaces[${i}]`));
    assets.forEach((_, i) => parts.push(`assets[${i}]`));
  }
  return parts;
}

export interface BuildContext {
  exists: Exists;
}

/**
 * Build the full item. `packet` must be the parsed packet.json for rows with `packet`, else null.
 * Throws when a packet row is given no packet (fail loudly; never silently degrade).
 */
export function buildItem(row: RawLibraryItem, packet: RawPacket | null, ctx: BuildContext): StashItem {
  if (row.packet && !packet) throw new Error(`packet.json missing for ${row.id} (${row.packet})`);
  const kind = rowKind(row);
  const summary = buildSummary(row);
  const meta: Record<string, unknown> = packet?.meta ?? {};
  const packetPath = row.packet ?? null;
  const assets = packet && packetPath ? buildAssets(packetPath, packet, ctx.exists) : [];
  const palette = swatches(packet);
  const faces = typefaces(packet);
  const rawPrompt = packet?.prompt ?? null;
  const prompt = isPlaceholderPrompt(rawPrompt) ? null : rawPrompt;
  const own = mediaFor(row.file, row.remote);
  if (!own) throw new Error(`item ${row.id} has neither file nor remote`);
  const poster: MediaRef | null = row.poster ? { root: "library", path: row.poster } : null;
  const width = pos(row.width);
  const height = pos(row.height);

  const sourceMeta: Record<string, unknown> = {};
  for (const key of ROW_EXTRAS) if (row[key] !== undefined) sourceMeta[key] = row[key];
  for (const [key, value] of Object.entries(meta)) if (key !== "style" && key !== "layout") sourceMeta[`meta.${key}`] = value;

  const provenance: Provenance = {
    origin: "library",
    source: summary.source,
    sourceUrl: row.sourceUrl || null,
    packetPath,
    packetType: row.packetType ?? null,
    run: row.run ?? null,
    derivedFrom: null,
    sourceMeta,
  };
  const docPath = packetPath && ctx.exists(`${packetPath}/doc.md`) ? `${packetPath}/doc.md` : null;
  const links = arr(packet?.links).flatMap((l) => (isObj(l) && str(l.url) ? [{ label: str(l.label) ?? str(l.url)!, url: str(l.url)! }] : []));
  const mainAsset = assets.find((a) => a.media.root === "library" && row.file !== null && a.media.path === row.file);

  const envelope = {
    id: row.id,
    title: row.title,
    summary: packet?.summary ?? row.note ?? null,
    tags: row.tags,
    colors: summary.colors,
    boards: row.boards,
    cover: summary.cover,
    assets,
    links,
    provenance,
    rights: row.rights,
    commercialReference: row.commercial ?? null,
    docPath,
    canvas: canvasRepresentation(kind, { width, height }, partsFor(kind, palette, faces, assets, prompt)),
    createdAt: null,
    updatedAt: null,
  };

  switch (kind) {
    case "image":
      return { ...envelope, kind, payload: { media: own, width, height } };
    case "video":
      return {
        ...envelope,
        kind,
        payload: { media: own, poster, width, height, durationS: mainAsset?.durationS ?? null, chapters: [] },
      };
    case "gif":
      return { ...envelope, kind, payload: { media: own, poster, width, height } };
    case "font-family": {
      const files = assets
        .filter((a) => a.kind === "font")
        .flatMap((a): FontFile[] => {
          const path = a.media.root === "library" ? a.media.path : "";
          const ext = path.split(".").pop()?.toLowerCase();
          const fmt = ext === "ttf" || ext === "otf" || ext === "woff" || ext === "woff2" ? ext : null;
          if (!fmt) return [];
          const italic = /italic/i.test(path) || /italic/i.test(a.label);
          return [{ label: a.label, media: a.media, style: italic ? ("italic" as const) : ("normal" as const), format: fmt, variable: /\[[^\]]+\]/.test(path) }];
        });
      const css = isObj(meta.css) ? meta.css : {};
      const cssFamily = str(css.fontFamily)?.split(",")[0]?.replace(/["']/g, "").trim() ?? null;
      return {
        ...envelope,
        kind,
        payload: {
          family: faces[0]?.name ?? row.title,
          classification: str(meta.classification),
          designer: str(meta.designer),
          licence: str(meta.licence) ?? faces[0]?.licence ?? null,
          variable: meta.variable === true,
          weights: arr(meta.weights).map(num).filter((n): n is number => n !== null),
          styles: arr(meta.styles).map(str).filter((s): s is string => s !== null),
          axes: arr(meta.axes).flatMap((a) => {
            if (!isObj(a)) return [];
            const tag = str(a.tag);
            const min = num(a.min);
            const max = num(a.max);
            const def = num(a.defaultValue ?? a.default);
            return tag && min !== null && max !== null && def !== null ? [{ tag, min, max, default: def }] : [];
          }),
          files,
          specimens: assets.filter((a) => a.kind === "image").map((a) => ({ media: a.media, width: a.width, height: a.height })),
          pairsWith: arr(meta.pairsWith).flatMap((p) => (isObj(p) && str(p.family) ? [{ family: str(p.family)!, role: str(p.role) }] : [])),
          cssFamily,
          sampleText: null,
        },
      };
    }
    case "design-kit": {
      const variant = row.packetType === "style" ? "style-system" : row.packetType === "brand" ? "identity" : "bento";
      const layout = isObj(meta.layout) ? meta.layout : null;
      const bentoFilm = layout && isObj(layout.bentoFilm) && str(layout.bentoFilm.file) && packetPath ? layout.bentoFilm : null;
      const film = isObj(meta.film) ? meta.film : null;
      const filmUrl = str(meta.filmUrl);
      return {
        ...envelope,
        kind,
        payload: {
          variant,
          palette,
          typefaces: faces,
          tokens: arr(meta.tokens).flatMap((t) => (isObj(t) && str(t.token) && str(t.value) ? [{ token: str(t.token)!, value: str(t.value)! }] : [])),
          members: [],
          spec: isObj(meta.style) ? meta.style : layout,
          film: bentoFilm
            ? sized({ root: "library", path: joinLibraryPath(packetPath!, str(bentoFilm.file)!) }, bentoFilm.width, bentoFilm.height)
            : filmUrl && /^https?:\/\//.test(filmUrl)
              ? sized({ root: "remote", url: filmUrl }, null, null)
              : null,
          chapters: chapters(film?.chapters),
        },
      };
    }
    case "motion": {
      const variant = row.packetType === "intro" ? "intro-film" : row.packetType === "background" ? "background-loop" : "logo-animation";
      return {
        ...envelope,
        kind,
        payload: {
          variant,
          media: own,
          poster,
          width,
          height,
          durationS: mainAsset?.durationS ?? num(isObj(meta.film) ? meta.film.duration : null),
          loop: row.packetType === "background",
          chapters: chapters(meta.chapters),
          spec: null,
        },
      };
    }
    case "brand-guideline": {
      const pageAssets = assets.filter((a) => (a.role === "page" || a.role === "entry") && a.kind === "image");
      const pdf = assets.find((a) => a.kind === "pdf");
      return {
        ...envelope,
        kind,
        payload: {
          palette,
          typefaces: faces,
          pages: pageAssets.map((a, i) => ({ label: a.label, media: { media: a.media, width: a.width, height: a.height }, page: i })),
          chapters: chapters(meta.chapters),
          pdf: pdf?.media ?? null,
          format: str(meta.format),
        },
      };
    }
    case "site-template": {
      if (!packet) {
        // Savee Site Maker template capture: plain item + templates/savee-site/<name>/.
        const name = row.id.replace(/^savee-template-/, "");
        const full = `templates/savee-site/${name}/home-full.png`;
        const pages = [{ name: "Home", url: null, media: sized(own, width, height), fullHeight: null }];
        if (ctx.exists(full)) pages.push({ name: "Home (full page)", url: null, media: sized({ root: "library", path: full }, null, null), fullHeight: null });
        return {
          ...envelope,
          kind,
          payload: { variant: "site-maker", scope: "site", pages, demoUrl: row.sourceUrl || null, tech: [], palette, typefaces: faces, prompt: null, motion: null, sourceFolder: null },
        };
      }
      const variant = row.packetType === "motion-site" ? "motion-site" : row.packetType === "site-section" ? "section" : "page-template";
      const pageRoles = new Set(["cover", "page", "preview", "tile", "entry"]);
      const pages = assets
        .filter((a) => pageRoles.has(a.role) && (a.kind === "image" || a.kind === "gif"))
        .map((a) => ({ name: a.label, url: a.sourceUrl, media: { media: a.media, width: a.width, height: a.height }, fullHeight: a.height }));
      return {
        ...envelope,
        kind,
        payload: {
          variant,
          scope: variant === "section" ? "section" : "site",
          pages,
          demoUrl: str(meta.demoUrl) ?? str(meta.liveUrl) ?? null,
          tech: arr(meta.techStack).map(str).filter((s): s is string => s !== null),
          palette,
          typefaces: faces,
          prompt,
          motion: row.kind === "video" ? sized(own, width, height) : null,
          sourceFolder: null,
        },
      };
    }
    case "link":
    case "recipe":
    case "editing-tactic":
    case "prompt":
    case "palette":
      throw new Error(`library rows never map to ${kind} (row ${row.id})`);
  }
}

export type { PacketType };

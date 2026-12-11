/**
 * Save-back payloads for the makes whose item is not a picture of their frame (integrator, phase 4):
 * - brand-kit -> design-kit (variant "collection") from the kit spec, with DESIGN.md and tokens.css as links;
 *   both files are written for the current rev when the panel has not written them yet.
 * - site -> site-template (variant "user") whose pages are 1440x900 screenshots of the built preview.
 * - clip -> the timeline's segment items and overlay fonts as madeFrom.
 * Server only. Library text stays data: titles go into files, never into prompts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { listMakeVersions, makePath, type Store } from "@stash/data";
import { brandKitPayload, designMd, tokensCss } from "@stash/maker/brand";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import {
  BrandKitSpecSchema,
  ClipTimelineSchema,
  SiteVersionSchema,
  mediaUrl,
  type MadeFrom,
  type Make,
  type MakeOutput,
  type SizedMedia,
  type StashItem,
  type SwatchNode,
} from "@stash/schema";
import type { FileJournal } from "./file-journal";
import type { FrameSnapshot } from "./frame-source";

export const SITE_SHOT = { width: 1440, height: 900 } as const;
const SITE_PAGES_MAX = 6;

export class SavePayloadError extends Error {
  constructor(message: string) {
    super(message);
  }
}

type Built = { payload: StashItem["payload"]; links: { label: string; url: string }[]; cover: SizedMedia | null };

const outputAt = (make: Make, kind: MakeOutput["kind"]) => [...make.outputs].reverse().find((o) => o.kind === kind && o.rev === make.rev) ?? null;

function writeText(make: Make, store: Store, journal: FileJournal, name: string, kind: "design-md" | "tokens-css", text: string): MakeOutput {
  const { abs, mediaPath } = makePath(make.id, `save-${journal.id}/${name}`, store.scope);
  mkdirSync(dirname(abs), { recursive: true });
  journal.touch(abs);
  writeFileSync(abs, text, "utf8");
  return journal.addOutput(make.rev, { kind, media: { root: "store", path: mediaPath }, width: null, height: null, bytes: Buffer.byteLength(text, "utf8") });
}

/** A brand kit's design-kit payload; writes DESIGN.md and tokens.css when this rev has none. 409 before a kit exists. */
export function brandKitSave(make: Make, store: Store, cover: SizedMedia | null, snap: FrameSnapshot | null, journal: FileJournal): Built {
  const spec = BrandKitSpecSchema.safeParse(make.spec);
  if (!spec.success) throw new SavePayloadError("make the brand kit before saving it");
  // The panel's unsaved state is local. Check the held cover's palette again for reloads, peers and direct calls.
  const swatches = snap?.children.filter((node): node is SwatchNode => node.type === "swatch" && /^brand\.swatch\.\d+$/.test(node.name)) ?? [];
  // A locked swatch keeps its own colour through a re-layout (apply.ts), so it never has to match the kit, and it
  // can outlive a shorter palette: compare unlocked nodes by slot only (review M1 W1).
  if (swatches.some((node) => {
    if (node.locked) return false;
    const saved = spec.data.palette[Number(node.name.split(".").at(-1))];
    return !saved || node.hex.toLowerCase() !== saved.hex.toLowerCase() || node.label !== saved.name || node.swatchRole !== saved.role;
  })) throw new SavePayloadError("Use Save to make before saving this kit to Made.");
  const md = outputAt(make, "design-md") ?? writeText(make, store, journal, "DESIGN.md", "design-md", designMd(spec.data));
  const css = outputAt(make, "tokens-css") ?? writeText(make, store, journal, "tokens.css", "tokens-css", tokensCss(spec.data));
  return {
    payload: brandKitPayload(spec.data),
    links: [
      { label: "DESIGN.md", url: mediaUrl(md.media) },
      { label: "tokens.css", url: mediaUrl(css.media) },
    ],
    cover,
  };
}

export type SiteSaveDeps = { render?: typeof renderPage; store: Store; now?: () => Date; journal: FileJournal };

/** A built site as a site-template item: one 1440x900 screenshot per page (first six), sources kept on the make. */
export async function siteSave(make: Make, origin: string, deps: SiteSaveDeps): Promise<Built> {
  if (make.rev < 1) throw new SavePayloadError("build the site before saving it");
  const row = listMakeVersions(deps.store, make.id, 50)
    .map((r) => SiteVersionSchema.safeParse(r.json))
    .find((r) => r.success && r.data.rev === make.rev);
  if (!row?.success) throw new SavePayloadError("the site has no build for its current version");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const pages: { name: string; url: string | null; media: SizedMedia; fullHeight: number | null }[] = [];
  for (const [i, page] of row.data.pages.slice(0, SITE_PAGES_MAX).entries()) {
    const file = page.file.replace(/^\/+/, "");
    const url = new URL(`/makes/site/${encodeURIComponent(make.id)}/${make.rev}/${file.split("/").map(encodeURIComponent).join("/")}`, origin).toString();
    const shot = await (deps.render ?? renderPage)({ url, width: SITE_SHOT.width, height: SITE_SHOT.height, format: "png", scale: 1, javaScript: false });
    if (shot.bytes.byteLength === 0) throw new ExportLimitError("the site screenshot produced no bytes");
    const { abs, mediaPath } = makePath(make.id, `shots/r${make.rev}-${stamp}-${deps.journal.id}-${i}.png`,deps.store.scope);
    mkdirSync(dirname(abs), { recursive: true });
    deps.journal.touch(abs);
    writeFileSync(abs, shot.bytes);
    const media = { root: "store" as const, path: mediaPath };
    deps.journal.addOutput(make.rev, { kind: "png", media, width: SITE_SHOT.width, height: SITE_SHOT.height, bytes: shot.bytes.byteLength });
    pages.push({ name: page.title || page.path, url: null, media: { media, width: SITE_SHOT.width, height: SITE_SHOT.height }, fullHeight: null });
  }
  if (!pages.length) throw new SavePayloadError("the site build has no pages");
  return {
    payload: { variant: "user", scope: "site", pages, demoUrl: null, tech: ["html", "tailwind"], palette: [], typefaces: [], prompt: null, motion: null, sourceFolder: null },
    links: [{ label: "Preview", url: `/makes/site/${make.id}/${make.rev}/index.html` }],
    cover: pages[0]!.media,
  };
}

/** The items a clip uses: every segment as media, every overlay font as font (deduped by item, part and role). */
export function clipMadeFrom(make: Make): MadeFrom[] {
  const t = ClipTimelineSchema.safeParse((make.spec as { timeline?: unknown } | null)?.timeline);
  if (!t.success) return [];
  const out = new Map<string, MadeFrom>();
  for (const s of t.data.segments) out.set(`${s.itemId}#${s.part ?? ""}#media`, { itemId: s.itemId, part: s.part ?? null, role: "media" });
  for (const o of t.data.overlays) if (o.fontItemId) out.set(`${o.fontItemId}##font`, { itemId: o.fontItemId, part: null, role: "font" });
  return [...out.values()];
}

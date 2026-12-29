import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { listMakeVersions, makePath, type Store } from "@stash/data";
import { brandKitPayload, designMd, tokensCss } from "@stash/maker/brand";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { BrandKitSpecSchema, ClipTimelineSchema, SiteVersionSchema, mediaUrl, type MadeFrom, type Make, type MakeOutput, type SizedMedia, type StashItem, type SwatchNode } from "@stash/schema";
import { finishEntrances } from "@/maker/site/settle";
import type { FileJournal } from "./file-journal";
import type { FrameSnapshot } from "./frame-source";

const SITE_SHOT = { width: 1440, height: 900 } as const, SITE_PAGES_MAX = 6;
type Built = { payload: StashItem["payload"]; links: { label: string; url: string }[]; cover: SizedMedia | null };
export class SavePayloadError extends Error {}
const outputAt = (make: Make, kind: MakeOutput["kind"]) => [...make.outputs].reverse().find((o) => o.kind === kind && o.rev === make.rev) ?? null;

function writeText(make: Make, store: Store, journal: FileJournal, name: string, kind: "design-md" | "tokens-css", text: string): MakeOutput {
  const { abs, mediaPath } = makePath(make.id, `save-${journal.id}/${name}`, store.scope);
  mkdirSync(dirname(abs), { recursive: true }); journal.touch(abs); writeFileSync(abs, text, "utf8");
  return journal.addOutput(make.rev, { kind, media: { root: "store", path: mediaPath }, width: null, height: null, bytes: Buffer.byteLength(text, "utf8") });
}

export function brandKitSave(make: Make, store: Store, cover: SizedMedia | null, snap: FrameSnapshot | null, journal: FileJournal): Built {
  const spec = BrandKitSpecSchema.safeParse(make.spec);
  if (!spec.success) throw new SavePayloadError("make the brand kit before saving it");
  const swatches = snap?.children.filter((n): n is SwatchNode => n.type === "swatch" && /^brand\.swatch\.\d+$/.test(n.name)) ?? [];
  if (swatches.some((n) => {
    if (n.locked) return false;
    const saved = spec.data.palette[Number(n.name.split(".").at(-1))];
    return !saved || n.hex.toLowerCase() !== saved.hex.toLowerCase() || n.label !== saved.name || n.swatchRole !== saved.role;
  })) throw new SavePayloadError("Use Save kit before saving this kit to Made.");
  const md = outputAt(make, "design-md") ?? writeText(make, store, journal, "DESIGN.md", "design-md", designMd(spec.data));
  const css = outputAt(make, "tokens-css") ?? writeText(make, store, journal, "tokens.css", "tokens-css", tokensCss(spec.data));
  return { payload: brandKitPayload(spec.data), links: [{ label: "DESIGN.md", url: mediaUrl(md.media) }, { label: "tokens.css", url: mediaUrl(css.media) }], cover };
}

export async function siteSave(make: Make, origin: string, deps: { render?: typeof renderPage; store: Store; now?: () => Date; journal: FileJournal }): Promise<Built> {
  if (make.rev < 1) throw new SavePayloadError("build the site before saving it");
  const row = listMakeVersions(deps.store, make.id, 50).map((r) => SiteVersionSchema.safeParse(r.json)).find((r) => r.success && r.data.rev === make.rev);
  if (!row?.success) throw new SavePayloadError("the site has no build for its current version");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const pages: { name: string; url: string | null; media: SizedMedia; fullHeight: number | null }[] = [];
  for (const [i, page] of row.data.pages.slice(0, SITE_PAGES_MAX).entries()) {
    const file = page.file.replace(/^\/+/, "");
    const url = new URL(`/makes/site/${encodeURIComponent(make.id)}/${make.rev}/${file.split("/").map(encodeURIComponent).join("/")}`, origin).toString();
    const shot = await (deps.render ?? renderPage)({ url, width: SITE_SHOT.width, height: SITE_SHOT.height, format: "png", scale: 1, javaScript: false, positionSite: finishEntrances });
    if (shot.bytes.byteLength === 0) throw new ExportLimitError("the site screenshot produced no bytes");
    const { abs, mediaPath } = makePath(make.id, `shots/r${make.rev}-${stamp}-${deps.journal.id}-${i}.png`, deps.store.scope);
    mkdirSync(dirname(abs), { recursive: true }); deps.journal.touch(abs); writeFileSync(abs, shot.bytes);
    const media = { root: "store" as const, path: mediaPath };
    deps.journal.addOutput(make.rev, { kind: "png", media, width: SITE_SHOT.width, height: SITE_SHOT.height, bytes: shot.bytes.byteLength });
    pages.push({ name: page.title || page.path, url: null, media: { media, width: SITE_SHOT.width, height: SITE_SHOT.height }, fullHeight: null });
  }
  if (!pages.length) throw new SavePayloadError("the site build has no pages");
  return { payload: { variant: "user", scope: "site", pages, demoUrl: null, tech: ["html", "tailwind"], palette: [], typefaces: [], prompt: null, motion: null, sourceFolder: null }, links: [{ label: "Preview", url: `/makes/site/${make.id}/${make.rev}/index.html` }], cover: pages[0]!.media };
}

export function clipMadeFrom(make: Make): MadeFrom[] {
  const t = ClipTimelineSchema.safeParse((make.spec as { timeline?: unknown } | null)?.timeline);
  if (!t.success) return [];
  const out = new Map<string, MadeFrom>();
  for (const s of t.data.segments) out.set(`${s.itemId}#${s.part ?? ""}#media`, { itemId: s.itemId, part: s.part ?? null, role: "media" });
  for (const o of t.data.overlays) if (o.fontItemId) out.set(`${o.fontItemId}##font`, { itemId: o.fontItemId, part: null, role: "font" });
  return [...out.values()];
}

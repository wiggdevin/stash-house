import { findItem } from "@/library/server/catalog";
import type { StoreScope } from "@stash/schema";
/**
 * Site maker service (Maker-D): state, build, edit, restore and export of one site make. Each write builds the new
 * rev in a staging folder, renames it to r<rev> and commits the rev bump + make_versions row in one transaction
 * (commitMakeVersion); a failed commit removes the folder again. One writer per make in this process (withMakeLock);
 * the rev check refuses stale writers from anywhere else (409).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitMakeVersion, getStore, listMakeVersions, MakeRevConflict, MakeStore, type Store } from "@stash/data";
import {
  applySiteEdit,
  buildSite,
  canonicalSiteSpec,
  copyScrollRuntime,
  encodeScrubVideo,
  exportSite,
  isScrollSiteDir,
  rebuildSiteSection,
  ScrollRuntimeError,
  ScrubEncodeError,
  SiteBuildError,
  SiteCssError,
  SiteEditError,
  SiteExportError,
  type SiteBuildOutput,
} from "@stash/maker/site";
import {
  MadeFromSchema,
  SITE_SECTION_HTML_MAX,
  SITE_SPEC_KEPT_WARNINGS,
  SiteSpecSchema,
  SiteVersionSchema,
  type Make,
  type MadeFrom,
  type SiteEdit,
  type SiteExportResponse,
  type SiteSectionRebuildInput,
  type SitePageInfo,
  type SiteSpec,
  type SiteState,
  type SiteVersion,
  type SiteWriteResponse,
} from "@stash/schema";
import { z } from "zod";
import { readSiteFrames } from "./canvas-read";
import { siteSpecFromFrames } from "./from-canvas";
import { readSitePlan } from "./plan-store";
import { defaultSiteFontFile, lastExportFile, siteExportDir, siteMediaDir, siteRevDir, siteScrubCacheDir, siteStageDir, siteTailwindDir, withMakeLock } from "./paths";
import { resolveSiteFonts, resolveSiteMedia } from "./resolve";

/** A refusal with a status; messages are ours and safe to show. */
export class SiteHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface SiteDeps {
  store?: Store;
  resolveMedia?: typeof resolveSiteMedia;
  resolveFonts?: typeof resolveSiteFonts;
  tailwindDir?: string;
  defaultFontFile?: string | null;
  /** Scrub encode of a scroll site's video (default: ffmpeg into the make's scrub cache). */
  encodeScrub?: (file: string, makeId: string) => Promise<{ video: string; poster: string } | null>;
}

/** The warning a rev carries when a scrub encode failed and the source video was used. */
export const SCRUB_FALLBACK_WARNING = "A video could not be encoded for smooth scrubbing, so the site uses the original file. It still scrubs, but in larger steps.";

/**
 * The scrub encoder for one make. A failed encode (no ffmpeg, a broken file) is not fatal: the site uses the source
 * video, which still scrubs, only less smoothly. Each failure is noted in `failed` so the rev shows a warning.
 */
function scrubEncoder(makeId: string, deps: SiteDeps, failed: string[]) {
  return async (file: string) => {
    try {
      return await (deps.encodeScrub ? deps.encodeScrub(file, makeId) : encodeScrubVideo(file, siteScrubCacheDir(makeId)));
    } catch (e) {
      if (e instanceof ScrubEncodeError) {
        failed.push(file);
        return null;
      }
      throw e;
    }
  };
}

const scrubWarnings = (failed: readonly string[]) => (failed.length ? [SCRUB_FALLBACK_WARNING] : []);

const LastExportSchema = z.object({ rev: z.number().int().min(1), folder: z.string(), files: z.number().int(), bytes: z.number().int() });

/** JSON with sorted keys, so two parsed specs compare by content. */
const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

/**
 * True when `spec` is the make's stored spec, unchanged (the frame bar's Build again resubmits it). Only new input
 * must have unique paths and keys (decisions 1, 2, 4); a stored legacy spec keeps building.
 */
export function isStoredSiteSpec(make: Make, spec: SiteSpec): boolean {
  const stored = SiteSpecSchema.safeParse(make.spec);
  return stored.success && stableJson(stored.data) === stableJson(spec);
}

export function siteMake(makeId: string, store: Store): Make {
  const make = new MakeStore(store).get(makeId);
  if (!make) throw new SiteHttpError(404, "make not found");
  if (make.makeType !== "site") throw new SiteHttpError(400, `make ${makeId} is a ${make.makeType} make, not a site`);
  return make;
}

function versionsOf(store: Store, makeId: string): SiteVersion[] {
  return listMakeVersions(store, makeId)
    .map((r) => SiteVersionSchema.safeParse(r.json))
    .flatMap((r) => (r.success ? [r.data] : []));
}

export function siteState(makeId: string, store: Store): SiteState {
  const make = siteMake(makeId, store);
  const versions = versionsOf(store, makeId);
  const spec = SiteSpecSchema.safeParse(make.spec);
  let lastExport: SiteState["lastExport"] = null;
  try {
    const file = lastExportFile(makeId);
    if (existsSync(file)) {
      const parsed = LastExportSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) lastExport = parsed.data;
    }
  } catch {
    lastExport = null;
  }
  return {
    makeId,
    title: make.title,
    canvasId: make.canvasId,
    frameId: make.frameId,
    rev: make.rev,
    pages: versions.find((v) => v.rev === make.rev)?.pages ?? [],
    versions,
    spec: spec.success ? spec.data : null,
    lastExport,
  };
}

interface Produced {
  pages: SitePageInfo[];
  bytes: number;
  warnings: string[];
  note: string;
  fromRev: number | null;
  source?: "spec" | "canvas";
  patch?: { spec?: SiteSpec; madeFrom?: MadeFrom[] };
}

function conflict(current: number): SiteHttpError {
  return new SiteHttpError(409, `the site changed (now rev ${current}); reload and try again`, { rev: current });
}

/** Stage, rename, commit. `produce` writes the new rev's pages and styles.css into `stage`. */
async function writeRev(
  makeId: string,
  expectRev: number | undefined,
  kind: SiteVersion["kind"],
  store: Store,
  produce: (stage: string, make: Make) => Promise<Produced>,
): Promise<SiteWriteResponse> {
  return withMakeLock(makeId, async () => {
    const make = siteMake(makeId, store);
    if (expectRev !== undefined && make.rev !== expectRev) throw conflict(make.rev);
    const stage = siteStageDir(makeId);
    mkdirSync(stage, { recursive: true });
    try {
      const out = await produce(stage, make);
      // Each rev keeps the spec and sources it was made from, so a restore brings them back with the files (audit
      // 2026-12-09). Never served (not a page type) and never exported (export copies pages and styles.css only).
      writeFileSync(join(stage, PROVENANCE_FILE), JSON.stringify({ spec: out.patch?.spec ?? make.spec ?? null, madeFrom: out.patch?.madeFrom ?? make.madeFrom }));
      const now = siteMake(makeId, store);
      if (now.rev !== make.rev) throw conflict(now.rev);
      const target = siteRevDir(makeId, make.rev + 1);
      // A folder for a rev the database never recorded is a leftover of a crashed write.
      if (existsSync(target)) rmSync(target, { recursive: true, force: true });
      renameSync(stage, target);
      let version: SiteVersion | null = null;
      try {
        commitMakeVersion(store, {
          makeId,
          expectRev: make.rev,
          kind,
          patch: out.patch,
          json: (rev) =>
            (version = SiteVersionSchema.parse({
              rev,
              kind,
              createdAt: new Date().toISOString(),
              note: out.note.slice(0, 200),
              pages: out.pages,
              bytes: out.bytes,
              fromRev: out.fromRev,
              source: out.source ?? null,
              warnings: out.warnings.slice(0, 50).map((w) => w.slice(0, 300)),
            })),
        });
      } catch (e) {
        rmSync(target, { recursive: true, force: true });
        if (e instanceof MakeRevConflict) throw conflict(e.current);
        throw e;
      }
      return { state: siteState(makeId, store), version: version! };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Build a rev from a spec (the agent, the canvas, or a rebuild of the stored spec). */
export async function buildSiteRev(storeScope: StoreScope,
  makeId: string,
  specIn: SiteSpec,
  opts: { expectRev?: number; source?: "spec" | "canvas"; deps?: SiteDeps } = {},
): Promise<SiteWriteResponse> {
  const d = opts.deps ?? {};
  const store = d.store ?? getStore(storeScope);
  // An agent spec the site plan asks to scroll is marked scroll (never the other way); the build route reads the
  // plan for a canvas build itself.
  const marked: SiteSpec = specIn.mode !== "scroll" && (opts.source ?? "spec") === "spec" && readSitePlan(makeId).mode === "scroll" ? { ...specIn, mode: "scroll" } : specIn;
  // One canonical spec (decision 3): rendering, the stored spec, provenance and the tool result all use it.
  const spec = canonicalSiteSpec(marked);
  if (spec !== marked) refuseOversizedCanonical(marked, spec);
  const failed: string[] = [];
  return writeRev(makeId, opts.expectRev, "build", store, async (stage) => {
    const fonts = (d.resolveFonts ?? resolveSiteFonts)(spec.fontItemIds, id=>findItem(id,store),store);
    const fontFile = d.defaultFontFile === undefined ? defaultSiteFontFile() : d.defaultFontFile;
    let out: SiteBuildOutput;
    try {
      out = await buildSite({
        spec,
        outDir: stage,
        mediaDir: siteMediaDir(makeId),
        resolveMedia: (ref, slot) => (d.resolveMedia ?? resolveSiteMedia)(ref, id=>findItem(id,store),store, slot),
        fonts: fonts.fonts,
        defaultFont: fontFile && existsSync(fontFile) ? { family: "Inter Variable", file: fontFile } : null,
        tailwindDir: d.tailwindDir ?? siteTailwindDir(),
        encodeScrub: scrubEncoder(makeId, d, failed),
        source: opts.source ?? "spec",
      });
    } catch (e) {
      if (e instanceof SiteBuildError || e instanceof SiteCssError) throw new SiteHttpError(422, e.message);
      throw e;
    }
    return {
      pages: out.pages,
      bytes: out.bytes,
      warnings: [...fonts.warnings, ...scrubWarnings(failed), ...out.warnings],
      note: `Built ${plural(out.pages.length, "page")}`,
      fromRev: null,
      source: opts.source ?? "spec",
      patch: { spec, madeFrom: out.sources },
    };
  });
}

/**
 * Renaming the first page to index lengthens every link to it, which can push a section or a shared fragment past the
 * stored spec's limit. Refused before anything is written, so no rev stores a spec that no longer parses (fix batch,
 * BLOCK 3).
 */
function refuseOversizedCanonical(input: SiteSpec, spec: SiteSpec): void {
  const parsed = SiteSpecSchema.safeParse(spec);
  if (parsed.success) return;
  const from = input.pages[0]!.path;
  const tail = `is longer than ${SITE_SECTION_HTML_MAX} characters once its links to "${from}" point at "index"; shorten it`;
  const [a, b, , d] = parsed.error.issues[0]!.path;
  if ((a === "header" || a === "footer") && b === "html") throw new SiteHttpError(422, `the shared ${a} ${tail}`);
  if (a === "pages" && typeof b === "number" && typeof d === "number") {
    const page = input.pages[b]!;
    throw new SiteHttpError(422, `section "${page.sections[d]!.name}" on page "${page.path}" ${tail}`);
  }
  throw new SiteHttpError(422, `the site cannot be stored once its links to "${from}" point at "index"`);
}

const PROVENANCE_FILE = "provenance.json";

function readProvenance(revDir: string): { spec: SiteSpec | null; madeFrom: MadeFrom[] } | null {
  try {
    const raw = JSON.parse(readFileSync(join(revDir, PROVENANCE_FILE), "utf8")) as { spec?: unknown; madeFrom?: unknown };
    const spec = SiteSpecSchema.safeParse(raw.spec);
    const madeFrom = z.array(MadeFromSchema).safeParse(raw.madeFrom);
    return madeFrom.success ? { spec: spec.success ? spec.data : null, madeFrom: madeFrom.data } : null;
  } catch {
    return null;
  }
}

/**
 * Copy every file of `from` into `to` (pages and styles.css; media is shared). A scroll rev also gets the runtime,
 * written from the pinned copy (never copied from the old rev, so a changed file there cannot travel forward).
 */
function copyRev(from: string, to: string): void {
  if (!existsSync(from)) throw new SiteHttpError(404, "that version's files are gone");
  for (const f of readdirSync(from)) if (f.endsWith(".html") || f === "styles.css") cpSync(join(from, f), join(to, f));
  if (!isScrollSiteDir(from)) return;
  try {
    copyScrollRuntime(to);
  } catch (e) {
    if (e instanceof ScrollRuntimeError) throw new SiteHttpError(500, e.message);
    throw e;
  }
}

export async function editSiteRev(storeScope: StoreScope, makeId: string, input: { rev: number; edits: SiteEdit[] }, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const store = deps.store ?? getStore(storeScope);
  return writeRev(makeId, input.rev, "edit", store, async (stage, make) => {
    const current = versionsOf(store, makeId).find((v) => v.rev === make.rev);
    if (!current) throw new SiteHttpError(409, "the site has not been built yet");
    copyRev(siteRevDir(makeId, make.rev), stage);
    const pages = new Set(current.pages.map((p) => p.path));
    const texts = new Map<string, string>();
    for (const edit of input.edits) {
      const page = current.pages.find((p) => p.path === edit.page);
      if (!page) throw new SiteHttpError(400, `no page ${edit.page}`);
      const source = texts.get(page.file) ?? readFileSync(join(stage, page.file), "utf8");
      try {
        texts.set(page.file, applySiteEdit(source, edit, pages));
      } catch (e) {
        if (e instanceof SiteEditError) throw new SiteHttpError(e.code === "not_found" ? 404 : 400, e.message, { code: e.code });
        throw e;
      }
    }
    for (const [file, text] of texts) writeFileSync(join(stage, file), text);
    const textEdits = input.edits.filter((e) => e.op === "text").length;
    const links = input.edits.length - textEdits;
    const note = [textEdits ? plural(textEdits, "text") : null, links ? plural(links, "attribute") : null].filter(Boolean).join(", ");
    return { pages: current.pages, bytes: current.bytes, warnings: [], note: `Edited ${note}`, fromRev: null };
  });
}

/**
 * Rebuild one keyed section of the current rev (rebuild_site_section): the spec gets the new section, the pages keep
 * every other byte (text edits in other sections survive), the CSS is compiled again. Kind "section".
 */
export async function rebuildSectionRev(storeScope: StoreScope, makeId: string, input: SiteSectionRebuildInput, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const failed: string[] = [];
  const store = deps.store ?? getStore(storeScope);
  return writeRev(makeId, input.rev, "section", store, async (stage, make) => {
    const current = versionsOf(store, makeId).find((v) => v.rev === make.rev);
    if (!current) throw new SiteHttpError(409, "the site has not been built yet");
    const spec = SiteSpecSchema.safeParse(make.spec);
    if (!spec.success) throw new SiteHttpError(409, "this version has no stored sections; build the whole site first");
    // A stored spec from before keys had to be unique may use one key twice: that key cannot name one section.
    const holders = spec.data.pages.flatMap((p) => p.sections.filter((sec) => sec.key === input.key).map(() => p.path));
    if (holders.length > 1)
      throw new SiteHttpError(409, `key "${input.key}" is used by ${holders.length} sections (pages ${[...new Set(holders)].map((p) => `"${p}"`).join(", ")}); rebuild the whole site to give each section its own key`);
    let name: string | null = null;
    const next: SiteSpec = {
      ...spec.data,
      pages: spec.data.pages.map((p) => ({
        ...p,
        sections: p.sections.map((sec) => (sec.key === input.key ? ((name = input.name ?? sec.name), { ...sec, name: name, html: input.html }) : sec)),
      })),
    };
    if (name === null) throw new SiteHttpError(404, `no section ${input.key} in this site; build the whole site with it first`);
    const from = siteRevDir(makeId, make.rev);
    copyRev(from, stage);
    const read = (f: string) => readFileSync(join(from, f), "utf8");
    const currentPages = current.pages.map((p) => ({ ...p, html: read(p.file) }));
    const oldBytes = currentPages.reduce((n, p) => n + Buffer.byteLength(p.html), 0) + (existsSync(join(from, "styles.css")) ? Buffer.byteLength(read("styles.css")) : 0);
    const fonts = (deps.resolveFonts ?? resolveSiteFonts)(next.fontItemIds, id=>findItem(id,store),store);
    const fontFile = deps.defaultFontFile === undefined ? defaultSiteFontFile() : deps.defaultFontFile;
    let out: SiteBuildOutput;
    try {
      out = await rebuildSiteSection({
        spec: next,
        key: input.key,
        current: currentPages,
        outDir: stage,
        mediaDir: siteMediaDir(makeId),
        resolveMedia: (ref, slot) => (deps.resolveMedia ?? resolveSiteMedia)(ref, id=>findItem(id,store),store, slot),
        fonts: fonts.fonts,
        defaultFont: fontFile && existsSync(fontFile) ? { family: "Inter Variable", file: fontFile } : null,
        tailwindDir: deps.tailwindDir ?? siteTailwindDir(),
        encodeScrub: scrubEncoder(makeId, deps, failed),
      });
    } catch (e) {
      if (e instanceof SiteBuildError || e instanceof SiteCssError) throw new SiteHttpError(422, e.message);
      throw e;
    }
    // Sources: what the make listed so far plus this section's media (a replaced section's old media stays listed).
    const seen = new Set<string>();
    const madeFrom = [...make.madeFrom, ...out.sources].filter((m) => {
      const k = `${m.itemId}#${m.part ?? ""}#${m.role}`;
      return seen.has(k) ? false : (seen.add(k), true);
    });
    return {
      pages: out.pages,
      bytes: Math.max(0, current.bytes - oldBytes) + out.bytes,
      warnings: [...fonts.warnings, ...scrubWarnings(failed), ...out.warnings],
      note: `Rebuilt section ${name}`,
      fromRev: null,
      patch: { spec: next, madeFrom },
    };
  });
}

/** Step back: copy an older rev's files into a new rev. */
export async function restoreSiteRev(storeScope: StoreScope, makeId: string, input: { rev: number; restoreRev: number }, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const store = deps.store ?? getStore(storeScope);
  return writeRev(makeId, input.rev, "restore", store, async (stage, make) => {
    if (input.restoreRev >= make.rev) throw new SiteHttpError(400, "pick an older version");
    const old = versionsOf(store, makeId).find((v) => v.rev === input.restoreRev);
    if (!old) throw new SiteHttpError(404, `no version ${input.restoreRev}`);
    copyRev(siteRevDir(makeId, old.rev), stage);
    const prov = readProvenance(siteRevDir(makeId, old.rev));
    // A rev from before provenance files keeps every source the make has listed so far: never fewer than it used.
    const patch = prov ? { ...(prov.spec ? { spec: prov.spec } : {}), madeFrom: prov.madeFrom } : undefined;
    // Without a stored spec the current one is kept; the warning tells the agent its sections no longer describe the pages.
    const warnings = !prov ? [SITE_SPEC_KEPT_WARNINGS[0]] : prov.spec ? [] : [SITE_SPEC_KEPT_WARNINGS[1]];
    return { pages: old.pages, bytes: old.bytes, warnings, note: `Restored version ${old.rev}`, fromRev: old.rev, patch };
  });
}

export async function exportSiteRev(makeId: string, rev: number | undefined, store: Store): Promise<SiteExportResponse> {
  return withMakeLock(makeId, async () => {
    const make = siteMake(makeId, store);
    const target = rev ?? make.rev;
    if (target < 1 || target > make.rev) throw new SiteHttpError(make.rev < 1 ? 409 : 404, make.rev < 1 ? "build the site first" : `no version ${target}`);
    const folder = siteExportDir(makeId, target);
    let out;
    try {
      out = exportSite(siteRevDir(makeId, target), siteMediaDir(makeId), folder);
    } catch (e) {
      if (e instanceof SiteExportError) throw new SiteHttpError(422, e.message);
      throw e;
    }
    writeFileSync(lastExportFile(makeId), JSON.stringify({ rev: target, folder, files: out.files.length, bytes: out.bytes }));
    return { rev: target, folder, files: out.files, bytes: out.bytes };
  });
}

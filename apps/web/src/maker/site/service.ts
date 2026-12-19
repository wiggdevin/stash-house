import { constants as fsConstants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { uuidv7 } from "@stash/doc";
import { commitMakeVersion, getMakeVersion, getStore, listMakeVersions, MakeRevConflict, makePath, MakeStore, type Store } from "@stash/data";
import {
  boundFontsOnDisk, BoundMediaMissing, buildSite, canonicalSiteSpec, copyScrollRuntime, cssMatchesBase, cssMediaNames,
  encodeScrubVideo, exportSite, isScrollSiteDir, mediaBindingKey, newPlaceholderHits, pageFile, pageMediaNames, plainFile,
  readSiteBase, readStoredScrollRuntime, ScrollRuntimeError, ScrubEncodeError, scrubVideoRefs, SITE_NEEDS_REBUILD,
  SiteBuildError, SiteCssError, SiteExportError, SiteWriteError, verifySiteBase, writeSiteChange,
  type SiteBindings, type SiteBuildInput, type SiteBuildOutput, type SiteMediaUse, type SiteWriteOp,
} from "@stash/maker/site";
import {
  allocateSiteKey, MadeFromSchema, publicSiteSpec, SITE_BUILD_MAX_BYTES, SITE_FONT_FILES_MAX, SITE_MEDIA_MAX,
  SITE_PAGES_MAX, SITE_SECTION_HTML_MAX, SITE_SPEC_KEPT_WARNINGS, SiteChangeRequestSchema, SitePagePathSchema,
  SiteReadThemedSchema, SiteStoredSpecSchema, SiteVersionSchema, walkTargetedChanges,
  type MadeFrom, type Make, type SiteChangeRequest, type SiteDuplicateResponse, type SiteEdit, type SiteExportResponse,
  type SitePageInfo, type SiteReadQuery, type SiteReadThemed, type SiteSectionRebuildInput, type SiteSpec, type SiteState,
  type SiteVersion, type SiteWriteResponse, type StoreScope,
} from "@stash/schema";
import { z } from "zod";
import { findItem } from "@/library/server/catalog";
import { defaultSiteFontFile, lastExportFile, siteExportDir, siteMediaDir, sitePlanFile, sitePlanRolesFile, siteRevDir, siteScrubCacheDir, siteStageDir, siteTailwindDir, withMakeLock } from "./paths";
import { readSitePlan } from "./plan-store";
import { resolveSiteFonts, resolveSiteMedia } from "./resolve";

export class SiteHttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

export interface SiteDeps {
  store?: Store;
  resolveMedia?: typeof resolveSiteMedia;
  resolveFonts?: typeof resolveSiteFonts;
  tailwindDir?: string;
  defaultFontFile?: string | null;
  encodeScrub?: (file: string, makeId: string) => Promise<{ video: string; poster: string } | null>;
  authorized?: readonly string[];
  authorizeItems?: (ids: readonly string[]) => Promise<void>;
}

export const SCRUB_FALLBACK_WARNING = "A video could not be encoded for smooth scrubbing, so the site uses the original file. It still scrubs, but in larger steps.";
const PROVENANCE_FILE = "provenance.json";
const RUNTIME_REF = /\b(?:src|href)\s*=\s*["']?runtime\//;
const FONT_FILE = /\.(?:woff2?|ttf|otf)$/i;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const conflict = (current: number) => new SiteHttpError(409, `the site changed (now rev ${current}); reload and try again`, { rev: current });
const missingMedia = (e: BoundMediaMissing) => new SiteHttpError(409, e.message, { code: "media_missing", items: e.itemIds });
const defaultFontOf = (deps: SiteDeps) => {
  const f = deps.defaultFontFile === undefined ? defaultSiteFontFile() : deps.defaultFontFile;
  return f && existsSync(f) ? { family: "Inter Variable", file: f } : null;
};

function scrubEncoder(makeId: string, deps: SiteDeps, failed: string[]) {
  return async (file: string) => {
    try { return await (deps.encodeScrub ? deps.encodeScrub(file, makeId) : encodeScrubVideo(file, siteScrubCacheDir(makeId))); }
    catch (e) { if (e instanceof ScrubEncodeError) { failed.push(file); return null; } throw e; }
  };
}

function siteWideWarnings(spec: SiteSpec, fontWarnings: readonly string[], fallback: readonly string[]): { siteWarnings: string[]; scrubFallback: string[] } {
  const scrub = new Set(spec.mode === "scroll" ? [...spec.pages.flatMap((p) => p.sections), ...[spec.header, spec.footer].flatMap((f) => (f ? [f] : []))].flatMap((s) => scrubVideoRefs(s.html).map((r) => `${r.itemId}#${r.part ?? ""}`)) : []);
  const scrubFallback = [...new Set(fallback)].filter((k) => scrub.has(k));
  return { siteWarnings: [...new Set([...fontWarnings.filter((w) => w !== SCRUB_FALLBACK_WARNING), ...(scrubFallback.length ? [SCRUB_FALLBACK_WARNING] : [])])], scrubFallback };
}

function carriedFallback(prov: Provenance | null, spec: SiteSpec | null): string[] {
  if (!prov) return [];
  if (prov.scrubFallback) return prov.scrubFallback;
  if (!spec || !prov.siteWarnings.includes(SCRUB_FALLBACK_WARNING)) return [];
  return spec.pages.flatMap((p) => p.sections).flatMap((s) => scrubVideoRefs(s.html).map((r) => `${r.itemId}#${r.part ?? ""}`));
}

const failedRefs = (failed: readonly string[], files: ReadonlyMap<string, ReadonlySet<string>>) => failed.flatMap((f) => [...(files.get(f) ?? [])]);
const LastExportSchema = z.object({ rev: z.number().int().min(1), folder: z.string(), files: z.number().int(), bytes: z.number().int() });
const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

export function isStoredSiteSpec(make: Make, spec: SiteSpec): boolean {
  const stored = SiteStoredSpecSchema.safeParse(make.spec);
  if (!stored.success) return false;
  const incoming = canonicalSiteSpec(spec);
  const strip = (s: SiteSpec, keysOf: SiteSpec) => ({
    ...s,
    pages: s.pages.map((p, pi) => ({
      ...p,
      sections: p.sections.map((sec, si) => {
        const { anchor: _a, ...rest } = sec;
        return keysOf.pages[pi]?.sections[si]?.key ? rest : { ...rest, key: undefined };
      }),
    })),
  });
  return stableJson(strip(stored.data, incoming)) === stableJson(strip(incoming, incoming));
}

function withBuilderKeys(spec: SiteSpec, keepAnchors: boolean): SiteSpec {
  const used = new Set(spec.pages.flatMap((p) => p.sections.flatMap((s) => (s.key ? [s.key] : []))));
  return {
    ...spec,
    pages: spec.pages.map((p) => ({
      ...p,
      sections: p.sections.map((sec) => {
        const { anchor, ...rest } = sec;
        const out = keepAnchors && anchor ? { ...rest, anchor } : rest;
        return out.key ? out : { ...out, key: allocateSiteKey(sec.name, used) };
      }),
    })),
  };
}

export const revBindings = (makeId: string, rev: number): SiteBindings | null =>
  rev > 0 ? (readProvenance(siteRevDir(makeId, rev))?.bindings ?? null) : null;

const unboundUses = (uses: readonly SiteMediaUse[], bindings: SiteBindings | null): SiteMediaUse[] =>
  bindings ? uses.filter((u) => bindings.media[mediaBindingKey(u.ref, u.slot)] === undefined) : [...uses];

const markedSiteSpec = (makeId: string, spec: SiteSpec, source: "spec" | "canvas"): SiteSpec =>
  spec.mode !== "scroll" && source === "spec" && readSitePlan(makeId).mode === "scroll" ? { ...spec, mode: "scroll" } : spec;

export const effectiveSiteSpec = (makeId: string, spec: SiteSpec, source: "spec" | "canvas"): SiteSpec =>
  canonicalSiteSpec(markedSiteSpec(makeId, spec, source));

function writeResolver(deps: SiteDeps, store: Store, files: Map<string, Set<string>>, strictImages?: ReadonlySet<string>): SiteBuildInput["resolveMedia"] {
  const read: SiteBuildInput["resolveMedia"] = (ref, slot) => {
    const resolve = deps.resolveMedia ?? resolveSiteMedia;
    const find = (id: string) => findItem(id, store);
    const found = strictImages?.has(mediaBindingKey(ref, slot ?? "any")) ? resolve(ref, find, store, slot, true) : resolve(ref, find, store, slot);
    if (found) files.set(found.file, (files.get(found.file) ?? new Set<string>()).add(`${ref.itemId}#${ref.part ?? ""}`));
    return found;
  };
  if (!deps.authorized) return read;
  const ok = new Set(deps.authorized);
  return (ref, slot) => {
    if (!ok.has(ref.itemId)) throw new SiteHttpError(403, `media ${ref.itemId} must be allowed before it is read`, { code: "needs_authorization", items: [ref.itemId] });
    return read(ref, slot);
  };
}

export function itemsToAuthorize(makeId: string, bindings: SiteBindings | null, uses: { added: readonly SiteMediaUse[]; kept: readonly SiteMediaUse[] }, fontItemIds: readonly string[]): string[] {
  const media = siteMediaDir(makeId);
  const gone = bindings
    ? [...uses.added, ...uses.kept].filter((u) => {
        const name = bindings.media[mediaBindingKey(u.ref, u.slot)];
        return typeof name === "string" && !existsSync(join(media, name));
      })
    : [];
  const fonts = bindings?.fonts && boundFontsOnDisk(bindings.fonts, media) ? [] : fontItemIds;
  return [...new Set([...unboundUses(uses.added, bindings), ...gone].map((u) => u.ref.itemId).concat(fonts))];
}

function refuseUnauthorizedFonts(fontItemIds: readonly string[], authorized: ReadonlySet<string>): void {
  const need = fontItemIds.filter((id) => !authorized.has(id));
  if (need.length) throw new SiteHttpError(403, `the fonts of this version must be allowed before they are read again (${need.join(", ")})`, { code: "needs_authorization" });
}

function bindingsForWrite(makeId: string, bindings: SiteBindings | null): { bindings: SiteBindings | null; freshFonts: boolean } {
  if (bindings?.fonts && boundFontsOnDisk(bindings.fonts, siteMediaDir(makeId))) return { bindings, freshFonts: false };
  return { bindings: bindings ? { media: bindings.media } : null, freshFonts: true };
}

const agentRebuildRefusal = (n: number) =>
  `This site has ${n === 1 ? "1 targeted change" : `${n} targeted changes`} since its last build, and a full build from a different description would replace ${n === 1 ? "it" : "them"}. Use edit_site or rebuild_site_section to change the site; the person can replace the whole site from the site's own actions.`;

function targetedChangesAt(store: Store, makeId: string, rev: number): number {
  const count = walkTargetedChanges(rev, (r) => {
    try {
      const row = getMakeVersion(store, makeId, r);
      const v = row ? SiteVersionSchema.safeParse(row.json) : null;
      return v?.success && row?.kind === v.data.kind && row.rev === r ? v.data : undefined;
    } catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
  });
  if (count === null) throw new SiteHttpError(409, "This site's version history is incomplete, so a full build from a different description could replace targeted changes. Use edit_site or rebuild_site_section; the person can replace the whole site from the site's own actions.", { rev, code: "history_incomplete" });
  return count;
}

export function siteMake(makeId: string, store: Store): Make {
  const make = new MakeStore(store).get(makeId);
  if (!make) throw new SiteHttpError(404, "make not found");
  if (make.makeType !== "site") throw new SiteHttpError(400, `make ${makeId} is a ${make.makeType} make, not a site`);
  return make;
}

const versionsOf = (store: Store, makeId: string): SiteVersion[] =>
  listMakeVersions(store, makeId, 200, { skipInvalidJson: true }).flatMap((row) => {
    const parsed = SiteVersionSchema.safeParse(row.json);
    return parsed.success && parsed.data.rev === row.rev && parsed.data.kind === row.kind ? [parsed.data] : [];
  });

export function siteState(makeId: string, store: Store): SiteState {
  const make = siteMake(makeId, store);
  const versions = versionsOf(store, makeId);
  const spec = SiteStoredSpecSchema.safeParse(make.spec);
  let lastExport: SiteState["lastExport"] = null;
  try {
    const file = lastExportFile(makeId);
    if (existsSync(file)) {
      const parsed = LastExportSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) lastExport = parsed.data;
    }
  } catch { lastExport = null; }
  return {
    makeId, title: make.title, canvasId: make.canvasId, frameId: make.frameId, rev: make.rev,
    pages: versions.find((v) => v.rev === make.rev)?.pages ?? [], versions,
    spec: spec.success ? publicSiteSpec(spec.data) : null, lastExport,
  };
}

interface Produced {
  pages: SitePageInfo[]; bytes: number; warnings: string[]; note: string; copiedFrom?: SiteVersion["copiedFrom"];
  fromRev: number | null; source?: "spec" | "canvas"; patch?: { spec?: SiteSpec; madeFrom?: MadeFrom[] };
  bindings?: SiteBindings | null; siteWarnings?: string[]; scrubFallback?: string[]; specSync?: boolean; placeholderScan?: boolean;
}

function placeholderWarning(stage: string, base: string | null, pages: readonly SitePageInfo[]): string | null {
  try {
    const fresh: { path: string; count: number; samples: string[] }[] = [];
    for (const p of pages) {
      const file = join(stage, p.file);
      if (!existsSync(file)) continue;
      const old = base ? join(base, p.file) : null;
      const hits = newPlaceholderHits(readFileSync(file, "utf8"), old && existsSync(old) ? readFileSync(old, "utf8") : null);
      if (hits.count) fresh.push({ path: p.path, ...hits });
    }
    if (!fresh.length) return null;
    const first = fresh[0]!, named = first.samples.slice(0, 5), more = fresh.reduce((n, f) => n + f.count, 0) - named.length;
    const w = `placeholder_text: page "${first.path}" shows ${named.map((h) => JSON.stringify(h)).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
    return w.length <= 300 ? w : `${w.slice(0, 299)}…`;
  } catch { return null; }
}

async function writeRev(
  makeId: string, expectRev: number | undefined, kind: SiteVersion["kind"], store: Store,
  produce: (stage: string, make: Make, newMedia: string) => Promise<Produced | null>,
): Promise<SiteWriteResponse> {
  return withMakeLock(makeId, async () => {
    const make = siteMake(makeId, store);
    if (expectRev !== undefined && make.rev !== expectRev) throw conflict(make.rev);
    const stage = siteStageDir(makeId);
    mkdirSync(stage, { recursive: true });
    const newMedia = join(stage, ".media-new");
    try {
      const out = await produce(stage, make, newMedia);
      if (!out) {
        const state = siteState(makeId, store);
        const version = state.versions.find((v) => v.rev === make.rev);
        if (!version) throw new SiteHttpError(409, "the site has not been built yet");
        return { state, version, unchanged: true };
      }
      if (out.patch?.spec && !SiteStoredSpecSchema.safeParse(out.patch.spec).success)
        throw new SiteHttpError(422, "the change would make the stored description invalid; make it shorter");
      const placeholder = kind !== "restore" && out.placeholderScan !== false ? placeholderWarning(stage, make.rev > 0 ? siteRevDir(makeId, make.rev) : null, out.pages) : null;
      const warnings = placeholder ? [placeholder, ...out.warnings] : out.warnings;
      writeFileSync(join(stage, PROVENANCE_FILE), JSON.stringify({
        spec: out.patch?.spec ?? (kind === "restore" ? null : make.spec) ?? null,
        madeFrom: out.patch?.madeFrom ?? make.madeFrom,
        ...(out.bindings ? { bindings: out.bindings } : {}),
        ...(out.siteWarnings?.length ? { siteWarnings: out.siteWarnings } : {}),
        ...(out.scrubFallback?.length ? { scrubFallback: out.scrubFallback } : {}),
      }));
      const now = siteMake(makeId, store);
      if (now.rev !== make.rev) throw conflict(now.rev);
      const target = siteRevDir(makeId, make.rev + 1);
      if (existsSync(target)) rmSync(target, { recursive: true, force: true });
      if (existsSync(newMedia)) {
        const to = siteMediaDir(makeId);
        mkdirSync(to, { recursive: true });
        for (const name of readdirSync(newMedia)) if (!existsSync(join(to, name))) renameSync(join(newMedia, name), join(to, name));
      }
      rmSync(newMedia, { recursive: true, force: true });
      renameSync(stage, target);
      let version: SiteVersion | null = null;
      try {
        commitMakeVersion(store, {
          makeId, expectRev: make.rev, kind, patch: out.patch,
          json: (rev) => (version = SiteVersionSchema.parse({
            rev, kind, createdAt: new Date().toISOString(), ...(out.copiedFrom ? { copiedFrom: out.copiedFrom } : {}),
            note: out.note.slice(0, 200), pages: out.pages, bytes: out.bytes, fromRev: out.fromRev, source: out.source ?? null,
            warnings: warnings.slice(0, 50).map((w) => w.slice(0, 300)), ...(out.specSync ? { specSync: true } : {}),
          })),
        });
      } catch (e) {
        rmSync(target, { recursive: true, force: true });
        if (e instanceof MakeRevConflict) throw conflict(e.current);
        throw e;
      }
      return { state: siteState(makeId, store), version: version! };
    } finally { rmSync(stage, { recursive: true, force: true }); }
  });
}

function writeError(e: SiteWriteError, batch = false): SiteHttpError {
  const status = e.code === "not_found" || e.code === "no_section" ? 404 : e.code === "needs_rebuild" || e.code === "duplicate_key" ? 409 : e.code === "structure" || e.code === "collision" || e.code === "invalid_spec" || e.code === "no_effect" || e.code === "class_conflict" ? 422 : 400;
  return new SiteHttpError(status, batch && e.opIndex !== null ? `operation ${e.opIndex}: ${e.message}` : e.message, {
    code: e.code,
    ...(e.code === "needs_rebuild" ? { state: SITE_NEEDS_REBUILD.message, action: SITE_NEEDS_REBUILD.action } : {}),
    ...(batch ? { opIndex: e.opIndex } : {}),
  });
}

export async function buildSiteRev(
  storeScope: StoreScope, makeId: string, specIn: SiteSpec,
  opts: { expectRev?: number; source?: "spec" | "canvas"; deps?: SiteDeps; agent?: boolean } = {},
): Promise<SiteWriteResponse> {
  const d = opts.deps ?? {}, store = d.store ?? getStore(storeScope), source = opts.source ?? "spec";
  const marked = markedSiteSpec(makeId, specIn, source);
  const spec = canonicalSiteSpec(marked);
  if (spec !== marked) refuseOversizedCanonical(marked, spec);
  const failed: string[] = [], files = new Map<string, Set<string>>();
  return writeRev(makeId, opts.expectRev, "build", store, async (stage, make, newMedia) => {
    const stored = make.rev > 0 && isStoredSiteSpec(make, spec);
    if (opts.agent && !stored && make.rev > 0) {
      const n = targetedChangesAt(store, makeId, make.rev);
      if (n > 0) throw new SiteHttpError(409, agentRebuildRefusal(n), { rev: make.rev, code: "has_targeted_changes" });
    }
    const storedSpec = stored ? SiteStoredSpecSchema.parse(make.spec) : null;
    const revBound = stored ? revBindings(makeId, make.rev) : null;
    const { bindings, freshFonts } = bindingsForWrite(makeId, revBound);
    const input = withBuilderKeys(storedSpec ?? spec, stored);
    if ((revBound?.fonts || d.authorized) && freshFonts) refuseUnauthorizedFonts(input.fontItemIds, new Set(d.authorized ?? []));
    const fonts = freshFonts ? (d.resolveFonts ?? resolveSiteFonts)(input.fontItemIds, (id) => findItem(id, store), store) : { fonts: [], warnings: [] };
    const prov = bindings ? readProvenance(siteRevDir(makeId, make.rev)) : null;
    let out: SiteBuildOutput;
    try {
      out = await buildSite({
        spec: input, outDir: stage, mediaDir: siteMediaDir(makeId), resolveMedia: writeResolver(d, store, files),
        fonts: fonts.fonts, defaultFont: defaultFontOf(d), tailwindDir: d.tailwindDir ?? siteTailwindDir(),
        encodeScrub: scrubEncoder(makeId, d, failed), source, popoverFallback: stored, storedBuild: stored,
        ...(bindings ? { bindings } : {}), newMediaDir: newMedia, rebind: new Set(d.authorized ?? []),
      });
    } catch (e) {
      if (e instanceof BoundMediaMissing) throw missingMedia(e);
      if (e instanceof SiteBuildError || e instanceof SiteCssError) throw new SiteHttpError(422, e.message);
      throw e;
    }
    const final: SiteSpec = { ...input, pages: input.pages.map((p, pi) => ({ ...p, sections: p.sections.map((sec, si) => (out.anchors[pi]?.[si] ? { ...sec, anchor: out.anchors[pi]![si]! } : sec)) })) };
    const { siteWarnings, scrubFallback } = siteWideWarnings(final, bindings?.fonts ? (prov?.siteWarnings ?? []) : fonts.warnings, [...carriedFallback(prov, storedSpec), ...failedRefs(failed, files)]);
    return {
      pages: out.pages, bytes: out.bytes, warnings: [...new Set([...siteWarnings, ...out.warnings])],
      note: `Built ${plural(out.pages.length, "page")}`, fromRev: null, source,
      patch: { spec: final, madeFrom: out.sources }, bindings: out.bindings, siteWarnings, scrubFallback,
      specSync: true, placeholderScan: !(stored && source === "spec"),
    };
  });
}

function refuseOversizedCanonical(input: SiteSpec, spec: SiteSpec): void {
  const parsed = SiteStoredSpecSchema.safeParse(spec);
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

const BindingsSchema = z.object({
  media: z.record(z.string().max(400), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/).nullable()),
  fonts: z.object({
    families: z.array(z.string().max(200)).max(3),
    faces: z.array(z.object({ family: z.string().max(200), src: z.string().regex(/^media\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/), format: z.enum(["woff2", "woff", "truetype", "opentype"]), style: z.enum(["normal", "italic"]), weight: z.string().max(20) })).max(20),
    defaultFamily: z.string().max(200), itemIds: z.array(z.string().max(200)).max(3), warnings: z.array(z.string().max(300)).max(10).optional(),
  }).optional(),
});

interface Provenance { spec: SiteSpec | null; madeFrom: MadeFrom[]; bindings: SiteBindings | null; siteWarnings: string[]; scrubFallback?: string[]; }

function readProvenance(revDir: string): Provenance | null {
  try {
    const raw = JSON.parse(readFileSync(join(revDir, PROVENANCE_FILE), "utf8")) as Record<string, unknown>;
    const madeFrom = z.array(MadeFromSchema).safeParse(raw.madeFrom);
    if (!madeFrom.success) return null;
    const spec = SiteStoredSpecSchema.safeParse(raw.spec);
    const bindings = BindingsSchema.safeParse(raw.bindings);
    const siteWarnings = z.array(z.string().max(300)).max(20).safeParse(raw.siteWarnings);
    const scrubFallback = z.array(z.string().max(300)).max(SITE_MEDIA_MAX).safeParse(raw.scrubFallback);
    return {
      spec: spec.success ? spec.data : null, madeFrom: madeFrom.data, bindings: bindings.success ? bindings.data : null,
      siteWarnings: siteWarnings.success ? siteWarnings.data : [], ...(scrubFallback.success ? { scrubFallback: scrubFallback.data } : {}),
    };
  } catch { return null; }
}

function writeRuntime(to: string): number {
  try { return copyScrollRuntime(to); }
  catch (e) { if (e instanceof ScrollRuntimeError) throw new SiteHttpError(500, e.message); throw e; }
}

function loadSiteBase(make: Make, store: Store) {
  const current = versionsOf(store, make.id).find((v) => v.rev === make.rev);
  if (!current) throw new SiteHttpError(409, "the site has not been built yet");
  const from = siteRevDir(make.id, make.rev);
  if (!existsSync(from)) throw new SiteHttpError(404, "that version's files are gone");
  const prov = readProvenance(from);
  const kept = current.warnings.some((w) => (SITE_SPEC_KEPT_WARNINGS as readonly string[]).includes(w));
  const parsed = SiteStoredSpecSchema.safeParse(make.spec);
  if (current.pages.some((p) => !SitePagePathSchema.safeParse(p.path).success || p.file !== pageFile(p.path)))
    throw writeError(new SiteWriteError(`${SITE_NEEDS_REBUILD.message}: its page list is invalid. ${SITE_NEEDS_REBUILD.detail}`, "needs_rebuild"));
  const pages = current.pages.map((p) => ({ ...p, html: existsSync(join(from, p.file)) ? readFileSync(join(from, p.file), "utf8") : "" }));
  return { current, spec: kept || !parsed.success ? null : parsed.data, pages, prov, bindings: prov?.bindings ?? null };
}

export async function readSiteRev(makeId: string, store: Store, query: SiteReadQuery): Promise<SiteReadThemed> {
  return withMakeLock(makeId, async () => {
    const make = siteMake(makeId, store);
    const { spec, pages, bindings } = loadSiteBase(make, store);
    try {
      const cssPath = join(siteRevDir(makeId, make.rev), "styles.css");
      const verified = verifySiteBase({ spec, bindings, current: pages });
      const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : null;
      const base = { ...verified, css: verified.bindings.fonts && !(await cssMatchesBase(verified, css, spec?.mode === "scroll", siteTailwindDir())) ? null : css };
      return SiteReadThemedSchema.parse({ makeId, rev: make.rev, ...readSiteBase(base, pages, { page: query.page, section: query.section, stashId: query.stashId }) });
    } catch (e) { if (e instanceof SiteWriteError) throw writeError(e); throw e; }
  });
}

async function targetedWriteRev(storeScope: StoreScope, makeId: string, rev: number, kind: "edit" | "section", ops: SiteWriteOp[], note: string, deps: SiteDeps, batch = false): Promise<SiteWriteResponse> {
  const store = deps.store ?? getStore(storeScope), failed: string[] = [], files = new Map<string, Set<string>>();
  return writeRev(makeId, rev, kind, store, async (stage, make, newMedia) => {
    const { spec, pages, prov } = loadSiteBase(make, store);
    let bindings = prov?.bindings ?? null;
    let fonts: ReturnType<typeof resolveSiteFonts> = { fonts: [], warnings: [] };
    const cssPath = join(siteRevDir(makeId, make.rev), "styles.css");
    const verifiesTheme = ops.some((op) => ["class", "palette", "fonts", "media"].includes(op.op));
    let out;
    try {
      out = await writeSiteChange({
        spec, bindings, current: pages, ops, outDir: stage, mediaDir: siteMediaDir(makeId),
        currentCss: verifiesTheme ? (existsSync(cssPath) ? readFileSync(cssPath, "utf8") : null) : undefined,
        resolveMedia: writeResolver(deps, store, files), fonts: [], defaultFont: defaultFontOf(deps),
        tailwindDir: deps.tailwindDir ?? siteTailwindDir(), encodeScrub: scrubEncoder(makeId, deps, failed), newMediaDir: newMedia,
        prepareResources: async (candidate, pinned, uses, requirements) => {
          const needed = requirements.freshFontIds === null
            ? itemsToAuthorize(makeId, pinned, { added: uses, kept: [] }, candidate.fontItemIds)
            : [...new Set([...itemsToAuthorize(makeId, pinned, { added: uses, kept: [] }, []), ...requirements.freshFontIds])];
          if (deps.authorizeItems) await deps.authorizeItems(needed);
          else if (deps.authorized) {
            const denied = unboundUses(uses, pinned).map((u) => u.ref.itemId).filter((id) => !deps.authorized!.includes(id));
            if (denied.length) throw new SiteHttpError(403, `media ${denied[0]} must be allowed before it is read`, { code: "needs_authorization", items: [...new Set(denied)] });
          }
          const authorized = new Set(deps.authorizeItems ? needed : (deps.authorized ?? []));
          const missing = uses.filter((u) => {
            const name = pinned.media[mediaBindingKey(u.ref, u.slot)];
            return name && !existsSync(join(siteMediaDir(makeId), name)) && !authorized.has(u.ref.itemId);
          }).map((u) => u.ref.itemId);
          if (missing.length) throw new BoundMediaMissing([...new Set(missing)]);
          const currentRev = siteMake(makeId, store).rev;
          if (currentRev !== make.rev) throw conflict(currentRev);
          const prepared = bindingsForWrite(makeId, pinned);
          bindings = requirements.freshFontIds === null ? prepared.bindings : { media: pinned.media };
          const fresh = requirements.freshFontIds ?? (prepared.freshFonts ? candidate.fontItemIds : []);
          if (fresh.length || (requirements.freshFontIds === null && prepared.freshFonts)) {
            refuseUnauthorizedFonts(fresh, authorized);
            fonts = (deps.resolveFonts ?? resolveSiteFonts)(fresh, (id) => findItem(id, store), store);
          }
          return {
            bindings: bindings ?? { media: {} },
            resolveMedia: writeResolver({ ...deps, authorized: deps.authorizeItems ? [...authorized] : deps.authorized }, store, files, requirements.strictImages),
            fonts: fonts.fonts, rebind: authorized,
          };
        },
      });
    } catch (e) {
      if (e instanceof SiteWriteError) throw writeError(e, batch);
      if (e instanceof BoundMediaMissing) throw missingMedia(e);
      if (e instanceof SiteBuildError || e instanceof SiteCssError) throw new SiteHttpError(422, e.message);
      throw e;
    }
    if (out.unchanged) return null;
    const { siteWarnings, scrubFallback } = siteWideWarnings(out.spec, bindings?.fonts ? (prov?.siteWarnings ?? []) : fonts.warnings, [...carriedFallback(prov, spec), ...failedRefs(failed, files)]);
    const seen = new Set<string>();
    const madeFrom = [...make.madeFrom, ...out.sources].filter((m) => { const k = `${m.itemId}#${m.part ?? ""}#${m.role}`; return seen.has(k) ? false : (seen.add(k), true); });
    const unique = [...new Set([...out.newLinkWarnings, ...siteWarnings, ...out.warnings])];
    return {
      pages: out.pages, bytes: out.bytes,
      warnings: unique.length <= 50 ? unique : [...unique.slice(0, 49), `${unique.length - 49} more warnings omitted`],
      note: `${note}${out.lifted ? ` (${plural(out.lifted, "earlier hand edit")} kept)` : ""}`,
      fromRev: null, patch: { spec: out.spec, madeFrom }, bindings: out.bindings, siteWarnings, scrubFallback, specSync: true,
    };
  });
}

export function parseSiteChangeRequest(input: unknown): SiteChangeRequest {
  const parsed = SiteChangeRequestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const opIndex = issue.path[0] === "ops" && typeof issue.path[1] === "number" ? issue.path[1] : null;
    throw new SiteHttpError(400, opIndex === null ? "bad input" : `bad input at operation ${opIndex}`, { detail: parsed.error.issues, opIndex });
  }
  return parsed.data;
}

export async function changeSiteRev(storeScope: StoreScope, makeId: string, raw: SiteChangeRequest, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const input = parseSiteChangeRequest(raw);
  try { return await targetedWriteRev(storeScope, makeId, input.expectRev, "edit", input.ops, `Changed ${[...new Set(input.ops.map((op) => op.op))].join(", ")}`, deps, true); }
  catch (e) { if (e instanceof SiteHttpError) throw new SiteHttpError(e.status, e.message, { opIndex: null, ...e.extra }); throw e; }
}

export async function editSiteRev(storeScope: StoreScope, makeId: string, input: { rev: number; edits: SiteEdit[] }, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const textEdits = input.edits.filter((e) => e.op === "text").length;
  const note = [textEdits ? plural(textEdits, "text") : null, input.edits.length - textEdits ? plural(input.edits.length - textEdits, "attribute") : null].filter(Boolean).join(", ");
  return targetedWriteRev(storeScope, makeId, input.rev, "edit", input.edits, `Edited ${note}`, deps);
}

export async function rebuildSectionRev(storeScope: StoreScope, makeId: string, input: SiteSectionRebuildInput, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const spec = SiteStoredSpecSchema.safeParse(siteMake(makeId, deps.store ?? getStore(storeScope)).spec);
  const name = input.name ?? (spec.success ? spec.data.pages.flatMap((p) => p.sections).find((s) => s.key === input.key)?.name : undefined) ?? input.key;
  return targetedWriteRev(storeScope, makeId, input.rev, "section", [{ op: "section", key: input.key, html: input.html, ...(input.name ? { name: input.name } : {}) }], `Rebuilt section ${name}`, deps);
}

export async function restoreSiteRev(storeScope: StoreScope, makeId: string, input: { rev: number; restoreRev: number }, deps: SiteDeps = {}): Promise<SiteWriteResponse> {
  const store = deps.store ?? getStore(storeScope);
  return writeRev(makeId, input.rev, "restore", store, async (stage, make) => {
    if (input.restoreRev >= make.rev) throw new SiteHttpError(400, "pick an older version");
    const old = versionsOf(store, makeId).find((v) => v.rev === input.restoreRev);
    if (!old) throw new SiteHttpError(404, `no version ${input.restoreRev}`);
    const from = siteRevDir(makeId, old.rev);
    if (!existsSync(from)) throw new SiteHttpError(404, "that version's files are gone");
    for (const f of readdirSync(from)) if (f.endsWith(".html") || f === "styles.css") cpSync(join(from, f), join(stage, f));
    if (isScrollSiteDir(from)) writeRuntime(stage);
    const prov = readProvenance(from);
    const warnings = !prov ? [SITE_SPEC_KEPT_WARNINGS[0]] : prov.spec ? [] : [SITE_SPEC_KEPT_WARNINGS[1]];
    return {
      pages: old.pages, bytes: old.bytes, warnings: [...warnings, ...(prov?.siteWarnings ?? [])],
      note: `Restored version ${old.rev}`, fromRev: old.rev,
      patch: prov ? { ...(prov.spec ? { spec: prov.spec } : {}), madeFrom: prov.madeFrom } : undefined,
      bindings: prov?.bindings ?? null, siteWarnings: prov?.siteWarnings ?? [], scrubFallback: prov?.scrubFallback,
      specSync: old.specSync === true && !!prov?.spec,
    };
  });
}

function plainDir(p: string): boolean {
  try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

function duplicatePlan(makeId: string, rev: number, pages: readonly { file: string }[]) {
  const revDir = siteRevDir(makeId, rev);
  if (!plainDir(revDir)) throw new SiteHttpError(404, "that version's files are gone");
  const refuse = (msg: string) => new SiteHttpError(409, `${msg}; rebuild the site, then copy it`, { code: "copy_incomplete" });
  const tooLarge = (msg: string) => new SiteHttpError(409, msg, { code: "too_large" });
  if (pages.length > SITE_PAGES_MAX) throw tooLarge(`the version lists more than ${SITE_PAGES_MAX} pages`);
  let bytes = 0, extra = 0;
  const add = (n: number, payload = true) => {
    if (payload) bytes += n; else extra += n;
    if (bytes + extra > SITE_BUILD_MAX_BYTES) throw tooLarge(`the site is larger than ${Math.round(SITE_BUILD_MAX_BYTES / 1048576)} MB`);
  };
  const sized = (p: string, label: string) => {
    if (!lstatSync(p, { throwIfNoEntry: false })) throw refuse(`${label} is missing`);
    const size = plainFile(p);
    if (size === null) throw refuse(`${label} is not a plain file`);
    return size;
  };
  const files: { name: string; size: number }[] = [];
  for (const name of [...new Set([...pages.map((p) => p.file), "styles.css"])]) {
    if (basename(name) !== name || !(name.endsWith(".html") || name === "styles.css")) throw refuse(`${name} is not a page file`);
    const size = sized(join(revDir, name), name);
    add(size); files.push({ name, size });
  }
  const media = new Set<string>(), fonts = new Set<string>();
  let scroll = false;
  for (const f of files) {
    const text = readFileSync(join(revDir, f.name), "utf8");
    if (f.name === "styles.css") for (const m of cssMediaNames(text)) (FONT_FILE.test(m) ? fonts : media).add(m);
    else { scroll ||= RUNTIME_REF.test(text); for (const m of pageMediaNames(text)) media.add(m); }
  }
  for (const m of fonts) media.delete(m);
  if (media.size > SITE_MEDIA_MAX) throw tooLarge(`the site uses more than ${SITE_MEDIA_MAX} media files`);
  if (fonts.size > SITE_FONT_FILES_MAX) throw tooLarge(`the site uses more than ${SITE_FONT_FILES_MAX} font files`);
  if (scroll) {
    try { add([...readStoredScrollRuntime().values()].reduce((n, b) => n + b.byteLength, 0)); }
    catch (e) { if (e instanceof ScrollRuntimeError) throw new SiteHttpError(500, e.message); throw e; }
  }
  const mediaDir = siteMediaDir(makeId);
  if (media.size + fonts.size && !plainDir(mediaDir)) throw refuse("the media folder is missing");
  const mediaFiles: { name: string; size: number }[] = [];
  for (const name of [...media, ...fonts].sort()) { const size = sized(join(mediaDir, name), `media/${name}`); add(size); mediaFiles.push({ name, size }); }
  const plans = [sitePlanFile(makeId), sitePlanRolesFile(makeId)].filter((p) => lstatSync(p, { throwIfNoEntry: false }));
  for (const p of plans) add(sized(p, basename(p)), false);
  const prov = join(revDir, PROVENANCE_FILE);
  if (lstatSync(prov, { throwIfNoEntry: false })) add(sized(prov, PROVENANCE_FILE), false);
  return { revDir, mediaDir, files, mediaFiles, plans, scroll, bytes };
}

export async function duplicateSiteRev(storeScope: StoreScope, makeId: string, deps: { store?: Store; canvasId?: string; live?: () => boolean; newFrameId?: () => string } = {}): Promise<SiteDuplicateResponse> {
  const store = deps.store ?? getStore(storeScope);
  const stillLive = () => { if (deps.live && !deps.live()) throw new SiteHttpError(403, "this agent run is no longer live; nothing was copied"); };
  return withMakeLock(makeId, async () => {
    stillLive();
    const src = siteMake(makeId, store);
    if (deps.canvasId !== undefined && src.canvasId !== deps.canvasId) throw new SiteHttpError(403, "this site is on another canvas");
    const current = src.rev >= 1 ? versionsOf(store, makeId).find((v) => v.rev === src.rev) : undefined;
    if (!current) throw new SiteHttpError(409, "the site has no built version yet; build it first", { code: "not_built" });
    const plan = duplicatePlan(makeId, src.rev, current.pages);
    let kind: SiteVersion["kind"];
    try { kind = targetedChangesAt(store, makeId, src.rev) === 0 ? "build" : "edit"; }
    catch (e) { if (!(e instanceof SiteHttpError)) throw e; kind = "edit"; }
    const spec = SiteStoredSpecSchema.safeParse(src.spec), makes = new MakeStore(store), mint = deps.newFrameId ?? uuidv7;
    let frameId: string | undefined;
    for (let i = 0; i < 3 && frameId === undefined; i++) { const id = mint(); if (!makes.byFrame(src.canvasId, id)) frameId = id; }
    if (frameId === undefined) throw new SiteHttpError(409, "no new frame id was free for the copy; nothing was copied", { code: "frame_taken" });
    const copy = makes.ensure({ canvasId: src.canvasId, frameId, makeType: "site", title: `${src.title} copy`.slice(0, 200) });
    try {
      const out = await writeRev(copy.id, 0, kind, store, async (stage, _make, newMedia) => {
        stillLive();
        const clone = (from: string, to: string) => copyFileSync(from, to, fsConstants.COPYFILE_FICLONE);
        for (const f of plan.files) clone(join(plan.revDir, f.name), join(stage, f.name));
        if (plan.scroll) writeRuntime(stage);
        if (plan.mediaFiles.length) mkdirSync(newMedia, { recursive: true });
        for (const f of plan.mediaFiles) clone(join(plan.mediaDir, f.name), join(newMedia, f.name));
        for (const p of plan.plans) clone(p, p === sitePlanFile(makeId) ? sitePlanFile(copy.id) : sitePlanRolesFile(copy.id));
        const prov = readProvenance(plan.revDir);
        return {
          pages: current.pages, bytes: plan.bytes, warnings: current.warnings, copiedFrom: { makeId, rev: src.rev },
          note: `Copied from ${src.title} version ${src.rev}`, fromRev: null, source: current.source ?? undefined,
          patch: { ...(spec.success ? { spec: spec.data } : {}), madeFrom: src.madeFrom },
          bindings: prov?.bindings ?? null, siteWarnings: prov?.siteWarnings ?? [], scrubFallback: prov?.scrubFallback,
          specSync: current.specSync === true, placeholderScan: false,
        };
      });
      return { ...out, sourceRev: src.rev };
    } catch (e) {
      if ((makes.get(copy.id)?.rev ?? 0) !== 0) throw e;
      makes.delete(copy.id);
      rmSync(makePath(copy.id, "", store.scope).abs, { recursive: true, force: true });
      throw e;
    }
  });
}

export async function exportSiteRev(makeId: string, rev: number | undefined, store: Store): Promise<SiteExportResponse> {
  return withMakeLock(makeId, async () => {
    const make = siteMake(makeId, store), target = rev ?? make.rev;
    if (target < 1 || target > make.rev) throw new SiteHttpError(make.rev < 1 ? 409 : 404, make.rev < 1 ? "build the site first" : `no version ${target}`);
    const folder = siteExportDir(makeId, target);
    let out;
    try { out = exportSite(siteRevDir(makeId, target), siteMediaDir(makeId), folder); }
    catch (e) { if (e instanceof SiteExportError) throw new SiteHttpError(422, e.message); throw e; }
    writeFileSync(lastExportFile(makeId), JSON.stringify({ rev: target, folder, files: out.files.length, bytes: out.bytes }));
    return { rev: target, folder, files: out.files, bytes: out.bytes };
  });
}

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { buildUserItem, deleteUploads, getStore, saveUpload } from "@stash/data";
import { CreateItemInputSchema, HttpUrlSchema, WEB_REF_MAX, type Rights, type StashItem, type StoreScope, type WEB_REFERENCE_TOOL_INPUTS, type WebRefCoverage, type WebRefSet } from "@stash/schema";
import type { z } from "zod";
import { AwwwardsClient, BASE_URL, BlockedError, parseDetail, parseListing, type PageClient, type SiteDetail } from "./awwwards";
import { fetchScreenshot, ImageFetchError } from "./fetch-image";
import { canonicalTags, inspoWords, searchInspo } from "./inspo";
import { cardMatches, planSearch, rankCards } from "./query";
import { newSetId, pruneSets, publicSet, readSet, thumbDirOf, thumbFileOf, withSetLock, writeSet, type StoredResult, type StoredSet } from "./sets";

/** Removes uploads during cleanup; a failure is logged, never thrown over the error or result being returned. */
function discardUploads(paths: string[], store: Parameters<typeof deleteUploads>[1]): void {
  try { deleteUploads(paths, store); } catch (e) { console.warn(`stash: could not remove uploads ${paths.join(", ")}:`, e); }
}

type SearchInput = z.infer<(typeof WEB_REFERENCE_TOOL_INPUTS)["search_web_references"]>;
type WebRefDeps = { client?: PageClient; fetchFn?: typeof fetch; now?: () => Date };
const SOURCE = "awwwards";
const CLIENT = Symbol.for("stash.web-refs.client");
const awwwardsClient = (): PageClient => ((globalThis as { [CLIENT]?: PageClient })[CLIENT] ??= new AwwwardsClient());

export class WebRefError extends Error { constructor(readonly status: 400 | 404 | 409 | 429 | 502 | 503, message: string) { super(message); } }

function upstream(e: unknown, what: string): WebRefError {
  if (e instanceof WebRefError) return e;
  const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
  console.warn(`[web-refs] ${what} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}${cause}`);
  if (e instanceof BlockedError) return new WebRefError(503, `Awwwards refused the ${what} (HTTP ${e.status}); try again later`);
  if (e instanceof ImageFetchError) return new WebRefError(502, `The screenshot could not be used: ${e.message}`);
  return new WebRefError(502, `Awwwards could not be read for the ${what}`);
}

function finishSet(input: SearchInput, scope: StoreScope, deps: WebRefDeps, source: StoredSet["source"], used: string, coverage: WebRefCoverage, results: StoredResult[]): WebRefSet {
  const set: StoredSet = { id: newSetId(), source, q: input.q.slice(0, 200), used: used.slice(0, 80), createdAt: (deps.now?.() ?? new Date()).toISOString(), coverage, results: results.map((r, index) => ({ ...r, index })) };
  writeSet(set, scope); pruneSets(scope);
  return publicSet(set);
}

export async function searchWebReferences(input: SearchInput, scope: StoreScope, deps: WebRefDeps = {}): Promise<WebRefSet> {
  const limit = Math.min(Math.max(1, input.limit ?? 8), WEB_REF_MAX);
  if ((input.source ?? SOURCE) === "inspo") {
    const a = searchInspo({ words: inspoWords(input.q), kind: input.kind, tags: canonicalTags(input.tags), technology: input.technology ? canonicalTags([input.technology])[0] : undefined, color: input.color, award: input.award }, limit);
    return finishSet(input, scope, deps, "inspo", a.used, a.coverage, a.hits.map((h) => ({ index: 0, slug: h.slug, title: h.title, studio: null, tags: h.tags, awards: [], pageUrl: h.pageUrl, liveUrl: h.liveUrl, savedItemId: null, kind: h.kind })));
  }
  const plan = planSearch(input.q, { award: input.award, tags: input.tags, color: input.color, technology: input.technology }), extra = input.kind === "component" ? ["kind component"] : [];
  let html: string;
  try { html = await (deps.client ?? awwwardsClient()).page(plan.url); } catch (e) { throw upstream(e, "search"); }
  const cards = parseListing(html);
  if (!cards.length) throw new WebRefError(502, "Awwwards answered, but no sites could be read from the page (its layout may have changed)");
  const picked = rankCards(cards.filter((c) => cardMatches(c, plan.checks)), plan.words).slice(0, limit);
  const coverage: WebRefCoverage = !picked.length ? "none" : plan.unchecked.length || extra.length ? "approximate" : "exact";
  const used = extra.length ? `${plan.used}${plan.unchecked.length ? ", " : " · not applied: "}${extra.join(", ")}` : plan.used;
  return finishSet(input, scope, deps, "awwwards", used, coverage, picked.map((c) => ({ index: 0, slug: c.slug, title: c.title, studio: c.studio, tags: c.tags.slice(0, 20), awards: c.awards.slice(0, 8), pageUrl: `${BASE_URL}${c.detailPath}`, liveUrl: c.liveUrl, savedItemId: null, kind: "site" as const, thumbnailPath: c.thumbnailPath, detailPath: c.detailPath })));
}

export function getWebRefSet(id: string, scope: StoreScope): WebRefSet | null {
  const set = readSet(id, scope);
  if (!set) return null;
  const store = getStore(scope);
  return publicSet({ ...set, results: set.results.map((r) => (r.savedItemId && !store.getItem(r.savedItemId) ? { ...r, savedItemId: null } : r)) });
}

function resultOf(setId: string, index: number, scope: StoreScope) {
  const set = readSet(setId, scope);
  if (!set) throw new WebRefError(404, "unknown result set");
  const result = set.results[index];
  if (!result) throw new WebRefError(404, "no such result in this set");
  return { set, result };
}

const MIME_OF = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;
export async function webRefThumb(setId: string, index: number, scope: StoreScope, deps: WebRefDeps = {}): Promise<{ bytes: Uint8Array; mime: string }> {
  const { result } = resultOf(setId, index, scope);
  if (!result.thumbnailPath) throw new WebRefError(404, "this reference has no screenshot");
  const dir = thumbDirOf(scope, setId), cached = existsSync(dir) ? readdirSync(dir).find((f) => f.startsWith(`${index}.`)) : undefined;
  if (cached) { const ext = cached.slice(cached.indexOf(".") + 1) as keyof typeof MIME_OF; if (ext in MIME_OF) return { bytes: new Uint8Array(readFileSync(thumbFileOf(scope, setId, cached))), mime: MIME_OF[ext] }; }
  let img;
  try { img = await fetchScreenshot(result.thumbnailPath, 440, deps.fetchFn); } catch (e) { throw upstream(e, "screenshot"); }
  mkdirSync(dir, { recursive: true }); writeFileSync(thumbFileOf(scope, setId, `${index}.${img.ext}`), img.bytes);
  return { bytes: img.bytes, mime: img.mime };
}

const httpUrl = (u: string | null | undefined) => (u && HttpUrlSchema.safeParse(u).success ? u : null);
export function saveWebReference(storeScope: StoreScope, setId: string, index: number, deps: WebRefDeps = {}): Promise<{ item: StashItem; already: boolean }> {
  const first = resultOf(setId, index, storeScope);
  if (first.set.source !== "awwwards" || !first.result.detailPath || !first.result.thumbnailPath)
    throw new WebRefError(409, "this reference comes from the local catalogue; open its site instead, saving it is not available yet");
  return withSetLock(storeScope, setId, async () => {
    const { set, result: row } = resultOf(setId, index, storeScope), store = getStore(storeScope), existing = row.savedItemId ? store.getItem(row.savedItemId) : null;
    if (existing) return { item: existing, already: true };
    let detail: SiteDetail | null = null, img;
    try { detail = parseDetail(await (deps.client ?? awwwardsClient()).page(row.detailPath!)); }
    catch (e) { if (e instanceof BlockedError) throw upstream(e, "site page"); console.warn(`[web-refs] site page ${row.detailPath} unread: ${e instanceof Error ? e.message : String(e)}`); }
    try { img = await fetchScreenshot(row.thumbnailPath!, 880, deps.fetchFn); } catch (e) { throw upstream(e, "screenshot"); }
    resultOf(setId, index, storeScope);
    const saved = saveUpload(img.bytes, store);
    try {
      const now = (deps.now?.() ?? new Date()).toISOString(), liveUrl = httpUrl(detail?.liveUrl) ?? httpUrl(row.liveUrl), demoUrl = liveUrl ?? row.pageUrl, title = row.title.slice(0, 200);
      const rights: Rights = {
        use: "educational", educationalUse: true, commercialUse: false, redistribution: false,
        attribution: `${title}${row.studio ? ` by ${row.studio}` : ""}, found on Awwwards (${row.pageUrl})`,
        note: "Reference only, not for commercial use. The site, its design and the screenshot belong to their owners; recorded for study.",
        basis: "web reference: saved by the user from an Awwwards search in chat (search_web_references)", setAt: now.slice(0, 10),
      };
      const item = buildUserItem(CreateItemInputSchema.parse({
        kind: "site-template", title, summary: detail?.description ? detail.description.slice(0, 2000) : null,
        tags: [...new Set([...row.tags, ...row.awards].map((t) => t.trim().slice(0, 60)).filter(Boolean))].slice(0, 30),
        payload: { demoUrl, pages: [{ name: "Home", url: demoUrl, media: { media: { root: "store", path: saved.path }, width: img.width, height: img.height } }], tech: (detail?.technologies ?? []).map((t) => t.slice(0, 60)).slice(0, 40), palette: (detail?.palette ?? []).slice(0, 32).map((hex) => ({ hex })) },
      }), { now, origin: { source: SOURCE, sourceUrl: row.pageUrl, rights, sourceMeta: { slug: row.slug, studio: row.studio, liveUrl, awards: detail?.awards.length ? detail.awards : row.awards, nominee: detail?.nominee ?? null, setId: set.id, query: set.q, detailRead: detail !== null } } });
      writeSet({ ...set, results: set.results.map((r) => (r.index === index ? { ...r, savedItemId: item.id } : r)) }, storeScope);
      store.putItem(item);
      return { item, already: false };
    } catch (e) { discardUploads([saved.path], store); throw e; }
  });
}

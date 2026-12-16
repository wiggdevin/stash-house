import type { StoreScope } from "@stash/schema";
/**
 * search_web_references, server side. The agent searches (one listing page per call, live runs only); Devin saves
 * from the chat grid (one detail page plus one screenshot per save). Everything scraped is untrusted data: it is
 * clamped by the parsers, stored as plain fields and never followed as an instruction.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { buildUserItem, deleteUploads, getStore, saveUpload } from "@stash/data";
import { CreateItemInputSchema, HttpUrlSchema, WEB_REF_MAX, type Rights, type StashItem, type WEB_REFERENCE_TOOL_INPUTS, type WebRefCoverage, type WebRefSet } from "@stash/schema";
import type { z } from "zod";
import { AwwwardsClient, BASE_URL, BlockedError, parseDetail, parseListing, type PageClient, type SiteDetail } from "./awwwards";
import { fetchScreenshot, ImageFetchError } from "./fetch-image";
import { canonicalTags, inspoWords, searchInspo } from "./inspo";
import { cardMatches, planSearch, rankCards } from "./query";
import { newSetId, pruneSets, publicSet, readSet, thumbDirOf, thumbFileOf, withSetLock, writeSet, type StoredResult, type StoredSet } from "./sets";

/** What search_web_references takes (the tool schema; the route has already parsed it). */
export type SearchInput = z.infer<(typeof WEB_REFERENCE_TOOL_INPUTS)["search_web_references"]>;

export const DEFAULT_LIMIT = 8;
export const SOURCE = "awwwards";

/** Errors with a plain message for Devin and the model; `status` is the HTTP status the routes answer with. */
export class WebRefError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface WebRefDeps {
  client?: PageClient;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

const CLIENT = Symbol.for("stash.web-refs.client");
/** One client per process, so the 1 request/second limit holds across routes. */
export function awwwardsClient(): PageClient {
  const g = globalThis as { [CLIENT]?: PageClient };
  return (g[CLIENT] ??= new AwwwardsClient());
}

function upstream(e: unknown, what: string): WebRefError {
  if (e instanceof WebRefError) return e;
  // The cause goes to the server log only (no page text in it); the caller gets a plain message.
  const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
  console.warn(`[web-refs] ${what} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}${cause}`);
  if (e instanceof BlockedError) return new WebRefError(503, `Awwwards refused the ${what} (HTTP ${e.status}); try again later`);
  if (e instanceof ImageFetchError) return new WebRefError(502, `The screenshot could not be used: ${e.message}`);
  return new WebRefError(502, `Awwwards could not be read for the ${what}`);
}

export function searchWebReferences(input: SearchInput, scope:StoreScope, deps: WebRefDeps = {}): Promise<WebRefSet> {
  return (input.source ?? SOURCE) === "inspo" ? Promise.resolve(searchInspoSet(input, scope, deps)) : searchAwwwardsSet(input, scope, deps);
}

function finishSet(input: SearchInput, scope:StoreScope, deps: WebRefDeps, source: StoredSet["source"], used: string, coverage: WebRefCoverage, results: StoredResult[]): WebRefSet {
  const set: StoredSet = {
    id: newSetId(),
    source,
    q: input.q.slice(0, 200),
    used: used.slice(0, 80),
    createdAt: (deps.now?.() ?? new Date()).toISOString(),
    coverage,
    results: results.map((r, index) => ({ ...r, index })),
  };
  writeSet(set,scope);
  pruneSets(scope);
  return publicSet(set);
}

const limitOf = (input: SearchInput) => Math.min(Math.max(1, input.limit ?? DEFAULT_LIMIT), WEB_REF_MAX);

/** The local catalogue: no page client, no fetch, no key. Awwwards-only fields are not applied (coverage says so). */
function searchInspoSet(input: SearchInput, scope:StoreScope, deps: WebRefDeps): WebRefSet {
  const answer = searchInspo(
    { words: inspoWords(input.q), kind: input.kind, tags: canonicalTags(input.tags), technology: input.technology ? canonicalTags([input.technology])[0] : undefined, color: input.color, award: input.award },
    limitOf(input),
  );
  return finishSet(
    input,
    scope,
    deps,
    "inspo",
    answer.used,
    answer.coverage,
    answer.hits.map((h) => ({ index: 0, slug: h.slug, title: h.title, studio: null, tags: h.tags, awards: [], pageUrl: h.pageUrl, liveUrl: h.liveUrl, savedItemId: null, kind: h.kind })),
  );
}

async function searchAwwwardsSet(input: SearchInput, scope:StoreScope, deps: WebRefDeps): Promise<WebRefSet> {
  const plan = planSearch(input.q, { award: input.award, tags: input.tags, color: input.color, technology: input.technology });
  // Awwwards has no components: a request for them is answered with sites and says so through the coverage.
  const extra = input.kind === "component" ? ["kind component"] : [];
  const unchecked = [...plan.unchecked, ...extra];
  let html: string;
  try {
    html = await (deps.client ?? awwwardsClient()).page(plan.url);
  } catch (e) {
    throw upstream(e, "search");
  }
  const cards = parseListing(html);
  if (!cards.length) throw new WebRefError(502, "Awwwards answered, but no sites could be read from the page (its layout may have changed)");
  // One listing page is all that is read. Filters the URL could not take are checked on its cards; nothing is
  // relaxed behind the caller's back: no card passing them means no result ("none"), not the unfiltered page.
  const picked = rankCards(cards.filter((c) => cardMatches(c, plan.checks)), plan.words).slice(0, limitOf(input));
  const coverage: WebRefCoverage = picked.length === 0 ? "none" : unchecked.length ? "approximate" : "exact";
  return finishSet(
    input,
    scope,
    deps,
    "awwwards",
    // plan.used already names plan.unchecked; only the service's own notes are added to it.
    extra.length ? `${plan.used}${plan.unchecked.length ? ", " : " · not applied: "}${extra.join(", ")}` : plan.used,
    coverage,
    picked.map((c) => ({
      index: 0,
      slug: c.slug,
      title: c.title,
      studio: c.studio,
      tags: c.tags.slice(0, 20),
      awards: c.awards.slice(0, 8),
      pageUrl: `${BASE_URL}${c.detailPath}`,
      liveUrl: c.liveUrl,
      savedItemId: null,
      kind: "site" as const,
      thumbnailPath: c.thumbnailPath,
      detailPath: c.detailPath,
    })),
  );
}

export function getWebRefSet(id: string,scope:StoreScope): WebRefSet | null {
  const set = readSet(id,scope);
  if (!set) return null;
  // A saved item can be deleted later and nothing clears its id here: such a pick reads as unsaved, so it can be saved again.
  const store = getStore(scope);
  return publicSet({ ...set, results: set.results.map((r) => (r.savedItemId && !store.getItem(r.savedItemId) ? { ...r, savedItemId: null } : r)) });
}

function resultOf(setId: string, index: number,scope:StoreScope): { set: StoredSet; result: StoredResult } {
  const set = readSet(setId,scope);
  if (!set) throw new WebRefError(404, "unknown result set");
  const result = set.results[index];
  if (!result) throw new WebRefError(404, "no such result in this set");
  return { set, result };
}

const MIME_OF = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

/** The small (440 px) screenshot of one result, fetched once and cached beside the set. */
export async function webRefThumb(setId: string, index: number, scope:StoreScope, deps: WebRefDeps = {}): Promise<{ bytes: Uint8Array; mime: string }> {
  const { result } = resultOf(setId, index,scope);
  // Local catalogue results have no screenshot, and nothing here goes to a network for them.
  if (!result.thumbnailPath) throw new WebRefError(404, "this reference has no screenshot");
  const thumbPath = result.thumbnailPath;
  const dir = thumbDirOf(scope,setId);
  const cached = existsSync(dir) ? readdirSync(dir).find((f) => f.startsWith(`${index}.`)) : undefined;
  if (cached) {
    const ext = cached.slice(cached.indexOf(".") + 1) as keyof typeof MIME_OF;
    if (ext in MIME_OF) return { bytes: new Uint8Array(readFileSync(thumbFileOf(scope,setId,cached))), mime: MIME_OF[ext] };
  }
  let img;
  try {
    img = await fetchScreenshot(thumbPath, 440, deps.fetchFn);
  } catch (e) {
    throw upstream(e, "screenshot");
  }
  const path=thumbFileOf(scope,setId,`${index}.${img.ext}`);
  mkdirSync(thumbDirOf(scope,setId), { recursive: true });
  writeFileSync(path, img.bytes);
  return { bytes: img.bytes, mime: img.mime };
}

/** Reference only: the design belongs to its owners; Awwwards is where it was found. */
export function referenceRights(input: { title: string; studio: string | null; pageUrl: string; setAt: string }): Rights {
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: `${input.title}${input.studio ? ` by ${input.studio}` : ""}, found on Awwwards (${input.pageUrl})`,
    note: "Reference only, not for commercial use. The site, its design and the screenshot belong to their owners; recorded for study.",
    basis: "web reference: saved by the user from an Awwwards search in chat (search_web_references)",
    setAt: input.setAt,
  };
}

const httpUrl = (u: string | null | undefined) => (u && HttpUrlSchema.safeParse(u).success ? u : null);

/**
 * Save one result as a site-template item: detail page (palette, technologies, description, live URL), the 880 px
 * screenshot as the cover, reference-only rights. Idempotent: a result saved before answers with that item.
 */
export function saveWebReference(storeScope: StoreScope, setId: string, index: number, deps: WebRefDeps = {}): Promise<{ item: StashItem; already: boolean }> {
  const first = resultOf(setId, index,storeScope);
  // Saving a local-catalogue pick is a later slice (cross-source save): it has no detail page or screenshot to read.
  if (first.set.source !== "awwwards" || !first.result.detailPath || !first.result.thumbnailPath) {
    throw new WebRefError(409, "this reference comes from the local catalogue; open its site instead, saving it is not available yet");
  }
  return withSetLock(storeScope,setId, async () => {
    const { set, result: row } = resultOf(setId, index,storeScope);
    const result = { ...row, detailPath: row.detailPath!, thumbnailPath: row.thumbnailPath! };
    const store = getStore(storeScope);
    const existing = result.savedItemId ? store.getItem(result.savedItemId) : null;
    if (existing) return { item: existing, already: true };

    let detail: SiteDetail | null = null;
    try {
      detail = parseDetail(await (deps.client ?? awwwardsClient()).page(result.detailPath));
    } catch (e) {
      // A refusal stops here (polite); any other failure saves what the listing card already had.
      if (e instanceof BlockedError) throw upstream(e, "site page");
      console.warn(`[web-refs] site page ${result.detailPath} unread, saving listing data only: ${e instanceof Error ? `${e.name}: ${e.message}${e.cause ? ` (cause: ${String(e.cause)})` : ""}` : String(e)}`);
    }
    let img;
    try {
      img = await fetchScreenshot(result.thumbnailPath, 880, deps.fetchFn);
    } catch (e) {
      throw upstream(e, "screenshot");
    }

    // Recheck ownership after network awaits, before any private write.
    resultOf(setId,index,storeScope);
    const saved = saveUpload(img.bytes, store);
    let stored: StashItem;
    try {
      const now = (deps.now?.() ?? new Date()).toISOString();
      const liveUrl = httpUrl(detail?.liveUrl) ?? httpUrl(result.liveUrl);
      const demoUrl = liveUrl ?? result.pageUrl;
      const title = result.title.slice(0, 200);
      const input = CreateItemInputSchema.parse({
        kind: "site-template",
        title,
        summary: detail?.description ? detail.description.slice(0, 2000) : null,
        tags: [...new Set([...result.tags, ...result.awards].map((t) => t.trim().slice(0, 60)).filter(Boolean))].slice(0, 30),
        payload: {
          demoUrl,
          pages: [{ name: "Home", url: demoUrl, media: { media: { root: "store", path: saved.path }, width: img.width, height: img.height } }],
          tech: (detail?.technologies ?? []).map((t) => t.slice(0, 60)).slice(0, 40),
          palette: (detail?.palette ?? []).slice(0, 32).map((hex) => ({ hex })),
        },
      });
      const item = buildUserItem(input, {
        now,
        origin: {
          source: SOURCE,
          sourceUrl: result.pageUrl,
          sourceMeta: {
            slug: result.slug,
            studio: result.studio,
            liveUrl,
            awards: detail?.awards.length ? detail.awards : result.awards,
            nominee: detail?.nominee ?? null,
            setId: set.id,
            query: set.q,
            detailRead: detail !== null,
          },
          rights: referenceRights({ title, studio: result.studio, pageUrl: result.pageUrl, setAt: now.slice(0, 10) }),
        },
      });
      // The set records the id before the item is committed: a failed set write leaves no item to duplicate on a
      // retry, and a failed put leaves only an id that reads as unsaved (getWebRefSet, the getItem check above).
      writeSet({ ...set, results: set.results.map((r) => (r.index === index ? { ...r, savedItemId: item.id } : r)) }, storeScope);
      store.putItem(item);
      stored = item;
    } catch (e) {
      deleteUploads([saved.path], store);
      throw e;
    }
    return { item: stored, already: false };
  });
}

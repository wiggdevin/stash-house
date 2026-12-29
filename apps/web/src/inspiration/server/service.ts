import { createHash, randomBytes } from "node:crypto";
import { getStore, sniffUpload, type Store } from "@stash/data";
import { INSPIRATION_ID, INSPIRATION_RESULTS_MAX, InspirationCollectionSchema, type AddInspirationInput, type InspirationCollection, type InspirationResult, type InspirationSourceReport, type InspirationSummary, type StoreScope } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { isSavableUrl, safeFetch, saveWebAsset } from "@/agent-server/research";
import { fanOut, NEEDS_BROWSER, topicsOf, type SourceOutcome } from "./sources";

const KEEP = 200, THUMBS_AT_ONCE = 6, IMAGE_MAX = 8 * 1024 * 1024, THUMBS_MAX = 64 * 1024 * 1024;
type Fresh = Omit<InspirationResult, "index" | "savedItemId">;

const chains = new Map<string, Promise<unknown>>();
/** Runs changes to one collection one after another, so an added batch and a save never overwrite each other. */
function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn), tail = next.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}
/** The store, once it has the collections table: an older one gets it from the operator's migration, never from a request. */
function collections(scope: StoreScope): Store {
  const store = getStore(scope);
  if (!store.hasInspiration()) throw new AgentHttpError(503, "Inspiration needs a database migration. Stop Stash House, then run: node tools/workspaces/migrate.mjs --phase inspiration --data <folder that holds stash.db> --apply", "internal");
  return store;
}
const keyOf = (scope: StoreScope, id: string) => JSON.stringify([scope.workspaceId, scope.userId, id]);

function parse(body: string): InspirationCollection | null {
  try { const p = InspirationCollectionSchema.safeParse(JSON.parse(body)); return p.success ? p.data : null; } catch { return null; }
}
function read(scope: StoreScope, id: string): InspirationCollection {
  const body = INSPIRATION_ID.test(id) ? collections(scope).readInspiration(id) : null, c = body ? parse(body) : null;
  if (!c) throw new AgentHttpError(404, "unknown collection");
  return c;
}
function write(scope: StoreScope, c: InspirationCollection): InspirationCollection {
  const valid = InspirationCollectionSchema.parse(c);
  collections(scope).writeInspiration({ id: valid.id, createdAt: valid.createdAt, updatedAt: valid.updatedAt, body: JSON.stringify(valid) });
  return valid;
}
/** Forgets a saved mark whose item has since left the library. */
function current(scope: StoreScope, c: InspirationCollection): InspirationCollection {
  const store = collections(scope);
  return { ...c, results: c.results.map((r) => (r.savedItemId && !store.getItem(r.savedItemId) ? { ...r, savedItemId: null } : r)) };
}

/** Best match for the brief first within each source, then one from each source in turn, so no source fills the page. */
export function blend(brief: string, outcomes: readonly SourceOutcome[]): Fresh[] {
  const words = [...new Set(brief.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2))];
  const score = (f: { title: string; tags: string[] }) => { const t = f.title.toLowerCase(), tags = f.tags.join(" ").toLowerCase(); return words.reduce((n, w) => n + (t.includes(w) ? 3 : tags.includes(w) ? 1 : 0), 0); };
  const queues = outcomes.map((o) => o.finds.map((f, i) => ({ f, i, s: score(f) })).sort((a, b) => b.s - a.s || a.i - b.i).map(({ f }) => ({ ...f, source: o.source })));
  const out: Fresh[] = [], seen = new Set<string>();
  for (let row = 0; queues.some((q) => row < q.length); row++) for (const q of queues) {
    const f = q[row];
    if (!f || seen.has(f.imageUrl) || out.length >= INSPIRATION_RESULTS_MAX) continue;
    seen.add(f.imageUrl);
    out.push({ source: f.source, title: f.title.slice(0, 200), pageUrl: f.pageUrl, imageUrl: f.imageUrl, tags: [...new Set(f.tags.map((t) => t.trim().slice(0, 60)).filter(Boolean))].slice(0, 12), note: null, foundBy: "app" });
  }
  return out;
}

const newId = () => `ic_${randomBytes(8).toString("hex")}`;
const numbered = (results: readonly Fresh[], from = 0): InspirationResult[] => results.map((r, i) => ({ ...r, index: from + i, savedItemId: null }));
function create(scope: StoreScope, brief: string, sources: InspirationSourceReport[], results: readonly Fresh[]): InspirationCollection {
  const at = new Date().toISOString(), store = collections(scope);
  const made = write(scope, { id: newId(), brief, createdAt: at, updatedAt: at, sources, results: numbered(results) });
  store.pruneInspiration(KEEP, made.id);
  return made;
}

/** Reads every gallery for the brief and keeps what it found as a new collection. Nothing enters the library. */
export async function collectInspiration(scope: StoreScope, brief: string): Promise<InspirationCollection> {
  collections(scope); // nothing is fetched for a store that cannot keep the answer
  // One fan-out at a time per person: a second click waits, and then answers from the pages just read.
  return inTurn(keyOf(scope, "collect"), async () => {
    const outcomes = await fanOut(topicsOf(brief)), results = blend(brief, outcomes);
    if (!results.length && outcomes.every((o) => o.status !== "ok")) throw new AgentHttpError(502, `No gallery could be read: ${outcomes.filter((o) => o.status !== "skipped").map((o) => `${o.source} (${o.detail})`).join("; ")}`.slice(0, 600));
    const kept = new Map<string, number>();
    for (const r of results) kept.set(r.source, (kept.get(r.source) ?? 0) + 1);
    const reports: InspirationSourceReport[] = [
      ...outcomes.map((o) => ({ source: o.source, status: o.status, count: kept.get(o.source) ?? 0, detail: o.detail.slice(0, 300) })),
      ...NEEDS_BROWSER.map((n) => ({ ...n, status: "skipped" as const, count: 0 })),
    ];
    return create(scope, brief, reports, results);
  });
}

/** Finds an agent with its own browser brings in, as a new collection or onto one that exists. */
export async function addInspiration(scope: StoreScope, input: AddInspirationInput): Promise<{ collection: InspirationCollection; added: number; left: number }> {
  collections(scope);
  // Named by place, never by its title: that is text from another site, and the caller may be a model.
  for (const [i, r] of input.results.entries()) for (const field of ["imageUrl", "pageUrl"] as const)
    if (!isSavableUrl(r[field])) throw new AgentHttpError(400, `results[${i}].${field} is not a public https address`);
  const add = (base: InspirationCollection) => {
    const seen = new Set(base.results.map((r) => r.imageUrl)), fresh: Fresh[] = [];
    let left = 0;
    for (const r of input.results) {
      if (seen.has(r.imageUrl)) continue;
      if (base.results.length + fresh.length >= INSPIRATION_RESULTS_MAX) { left++; continue; }
      seen.add(r.imageUrl);
      fresh.push({ source: r.source, title: r.title, pageUrl: r.pageUrl, imageUrl: r.imageUrl, tags: r.tags, note: r.note || null, foundBy: "agent" });
    }
    const sources = [...base.sources];
    for (const name of new Set(fresh.map((f) => f.source))) {
      const n = fresh.filter((f) => f.source === name).length, at = sources.findIndex((s) => s.source === name), held = sources[at];
      const next: InspirationSourceReport = { source: name, status: "ok", count: (held?.count ?? 0) + n, detail: "Added by an agent with a browser" };
      if (held) sources[at] = next; else if (sources.length < 60) sources.push(next);
    }
    return { sources, results: [...base.results, ...numbered(fresh, base.results.length)], added: fresh.length, left };
  };
  const { collectionId, brief } = input;
  if (collectionId === undefined) {
    const made = add({ id: newId(), brief: brief!, createdAt: "", updatedAt: "", sources: [], results: [] });
    return { collection: create(scope, brief!, made.sources, made.results), added: made.added, left: made.left };
  }
  return inTurn(keyOf(scope, collectionId), async () => {
    const base = read(scope, collectionId), { added, left, ...next } = add(base);
    return { collection: added ? write(scope, { ...base, ...next, updatedAt: new Date().toISOString() }) : base, added, left };
  });
}

export const getInspiration = (scope: StoreScope, id: string): InspirationCollection => current(scope, read(scope, id));
/** Every item a find of this collection was saved as, also one that has since left the library: a crop of it can remain. */
export const savedFrom = (scope: StoreScope, id: string): Set<string> => new Set(read(scope, id).results.flatMap((r) => r.savedItemId ?? []));
export const listInspiration = (scope: StoreScope): InspirationSummary[] =>
  collections(scope).listInspiration(50).flatMap((body) => {
    const held = parse(body), c = held && current(scope, held);
    return c ? [{ id: c.id, brief: c.brief, createdAt: c.createdAt, updatedAt: c.updatedAt, count: c.results.length, saved: c.results.filter((r) => r.savedItemId).length }] : [];
  });
export const deleteInspiration = (scope: StoreScope, id: string): boolean => INSPIRATION_ID.test(id) && collections(scope).deleteInspiration(id);

const resultOf = (c: InspirationCollection, index: number): InspirationResult => {
  const r = c.results[index];
  if (!r) throw new AgentHttpError(404, "no such result");
  return r;
};

type Thumb = { bytes: Uint8Array; mime: string; finalUrl: string; digest: string };
const THUMBS = Symbol.for("stash.inspiration.thumbs");
type ThumbMemory = { held: Map<string, Thumb>; size: number; loading: Map<string, Promise<Thumb>>; active: number; waiting: (() => void)[] };
const thumbs = (): ThumbMemory => ((globalThis as { [THUMBS]?: ThumbMemory })[THUMBS] ??= { held: new Map(), size: 0, loading: new Map(), active: 0, waiting: [] });
export const forgetThumbsForTests = () => { delete (globalThis as { [THUMBS]?: ThumbMemory })[THUMBS]; };
/** Which picture this server now shows for an address, while it still holds it. */
export const shownPicture = (imageUrl: string): string | undefined => thumbs().held.get(imageUrl)?.digest;
/** Runs a few picture downloads at a time for the whole process. The rest wait their turn, and a download's own time limit starts only then. */
async function inSlot<T>(memory: ThumbMemory, fn: () => Promise<T>): Promise<T> {
  if (memory.active < THUMBS_AT_ONCE) memory.active++;
  else await new Promise<void>((go) => memory.waiting.push(go)); // the finished download hands its slot over
  try { return await fn(); }
  finally { const next = memory.waiting.shift(); if (next) next(); else memory.active--; }
}

/** One more try when the site could not be reached (a dropped connection usually passes at once), none when it answered. */
async function fetchPicture(url: string): ReturnType<typeof safeFetch> {
  const unreachable = (e: unknown) => e instanceof AgentHttpError && e.extra.retryable === true && e.extra.remoteStatus === undefined;
  const get = () => safeFetch(url, { accept: "image/avif,image/webp,image/*", timeoutMs: 15_000, maxBytes: IMAGE_MAX });
  try { return await get(); } catch (e) { if (!unreachable(e)) throw e; }
  try { return await get(); } catch (e) { throw unreachable(e) ? new AgentHttpError(502, "the picture's site did not answer; try again") : e; }
}

/** The picture of one result, fetched by this server so the browser never calls the site, and only for addresses a collection holds. */
export async function inspirationThumb(scope: StoreScope, id: string, index: number): Promise<Thumb> {
  const { imageUrl } = resultOf(read(scope, id), index), memory = thumbs(), held = memory.held.get(imageUrl);
  if (held) { memory.held.delete(imageUrl); memory.held.set(imageUrl, held); return held; }
  const running = memory.loading.get(imageUrl);
  if (running) return running;
  const load = inSlot(memory, async () => {
    const res = await fetchPicture(imageUrl);
    const sniffed = sniffUpload(res.bytes);
    if (!sniffed?.mime.startsWith("image/")) throw new AgentHttpError(502, "the address did not answer with a usable image");
    const thumb = { bytes: res.bytes, mime: sniffed.mime, finalUrl: res.finalUrl, digest: createHash("sha256").update(res.bytes).digest("hex") };
    memory.held.set(imageUrl, thumb); memory.size += thumb.bytes.byteLength;
    for (const [url, t] of memory.held) { if (memory.size <= THUMBS_MAX) break; memory.held.delete(url); memory.size -= t.bytes.byteLength; }
    return thumb;
  }).finally(() => memory.loading.delete(imageUrl));
  memory.loading.set(imageUrl, load);
  return load;
}

/** Puts one result in the library, with where it was found. A second save answers with the item the first one made. */
export async function saveInspiration(scope: StoreScope, id: string, index: number): Promise<{ itemId: string; already: boolean }> {
  return inTurn(keyOf(scope, id) + index, async () => {
    const c = current(scope, read(scope, id)), r = resultOf(c, index);
    if (r.savedItemId) return { itemId: r.savedItemId, already: true };
    const picture = await inspirationThumb(scope, id, index); // refuses anything that is not a picture before the library is touched
    // The mark goes in with the item: a collection deleted meanwhile answers 404 here, and then nothing is saved.
    const mark = (itemId: string) => {
      const now = read(scope, id);
      write(scope, { ...now, results: now.results.map((x) => (x.index === index ? { ...x, savedItemId: itemId } : x)) });
    };
    const out = await saveWebAsset(scope, { url: r.imageUrl, title: r.title, tags: [...new Set([r.source.toLowerCase(), ...r.tags])], ...(r.note ? { notes: r.note } : {}), kind: "image" },
      { foundOn: { pageUrl: r.pageUrl, query: c.brief, retrievedAt: c.createdAt, verified: r.foundBy === "app" }, fetched: { finalUrl: picture.finalUrl, contentType: picture.mime, bytes: picture.bytes }, within: mark });
    return { itemId: (out.item as { id: string }).id, already: out.deduplicated === true };
  });
}

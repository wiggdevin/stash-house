import { getLibrary, getStore, listFavoriteIds, readSmartBoards, type Store } from "@stash/data";
import type { InspirationTaste, StoreScope } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { BadMediaError, DecoderUnavailableError, pixelStage, withTempFile } from "@/insights-server/pixels";
import { findSummary } from "@/library/server/catalog";
import { insightView } from "@/library/server/insights";
import { getInspiration, inspirationThumb, savedFrom, shownPicture } from "./service";
import { likes, lookOf, rankLikes, speaksForTaste, TASTE_ITEMS_MIN, type Likes, type Look, type Origin } from "./taste-rank";

/** The answer comes within 20 s: finds not read by now wait for the next request, and the rest of the time is for ranking. */
const READ_MS = 16_000;
/** Pictures being downloaded or decoded for ranking, in the whole process. At 8 MB each they hold 48 MB at most. */
const PICTURES_AT_ONCE = 6;
const LOOKS_MAX = 2_000;
/** How long a look stands once its picture has left the thumbnail memory: enough to finish a collection too big for that memory. */
const LOOK_MS = 2 * 60_000;

type Held = { look: Look; digest: string; at: number };
type Memory = { held: Map<string, Held>; loading: Map<string, Promise<Look>>; active: number; waiting: (() => void)[] };
const LOOKS = Symbol.for("stash.inspiration.looks");
const looks = (): Memory => ((globalThis as { [LOOKS]?: Memory })[LOOKS] ??= { held: new Map(), loading: new Map(), active: 0, waiting: [] });
export const forgetLooksForTests = () => { delete (globalThis as { [LOOKS]?: Memory })[LOOKS]; };

/** One place covers a picture from before its download until it is decoded, so nobody waits for a decoder with a picture in hand. */
async function inPlace<T>(memory: Memory, fn: () => Promise<T>): Promise<T> {
  if (memory.active < PICTURES_AT_ONCE) memory.active++;
  else await new Promise<void>((go) => memory.waiting.push(go)); // the finished one hands its place over
  try { return await fn(); }
  finally { const next = memory.waiting.shift(); if (next) next(); else memory.active--; }
}

/** The look kept for an address, unless the picture shown there is now another one. */
function keptLook(memory: Memory, imageUrl: string): Look | null {
  const held = memory.held.get(imageUrl), shown = shownPicture(imageUrl);
  if (!held) return null;
  memory.held.delete(imageUrl);
  if (shown ? shown !== held.digest : Date.now() - held.at > LOOK_MS) return null;
  memory.held.set(imageUrl, shown ? { ...held, at: Date.now() } : held);
  return held.look;
}

/** Colours and layout of one find, from the picture the page shows. Kept by address; a failure is not, so it is tried again. */
function lookAt(scope: StoreScope, id: string, index: number, imageUrl: string): Promise<Look> {
  const memory = looks(), kept = keptLook(memory, imageUrl), running = memory.loading.get(imageUrl);
  if (kept) return Promise.resolve(kept);
  if (running) return running;
  const load = inPlace(memory, async () => {
    const { bytes, digest } = await inspirationThumb(scope, id, index), look = lookOf(await withTempFile(bytes, (file) => pixelStage(file)));
    if (!look) throw new BadMediaError("the picture has no colours to compare");
    memory.held.set(imageUrl, { look, digest, at: Date.now() });
    if (memory.held.size > LOOKS_MAX) memory.held.delete(memory.held.keys().next().value!);
    return look;
  }).finally(() => memory.loading.delete(imageUrl));
  memory.loading.set(imageUrl, load);
  return load;
}

interface Saved { itemId: string; title: string; boardId: string | null; look: Look }
/**
 * What the collection's owner saved, as pictures: their own saves on the workspace's ordinary boards and their favourites,
 * or just the boards asked for. A teammate's save says nothing about this person. A library board belongs to nobody.
 */
function savedLooks(store: Store, asked: readonly string[], fromHere: ReadonlySet<string>): { saved: Saved[]; learnedFrom: { items: number; boards: number }; candidates: number } {
  const library = getLibrary(), smart = readSmartBoards(store), ordinary = store.listBoards().filter((b) => !smart.has(b.id));
  const wanted = new Set(asked), boards = asked.length ? [...ordinary, ...library.boards()].filter((b) => wanted.has(b.id)) : ordinary;
  if (boards.length < wanted.size) throw new AgentHttpError(404, "unknown board");
  const on = new Map<string, string[]>(), put = (itemId: string, boardId?: string) => { const at = on.get(itemId) ?? []; if (boardId !== undefined) at.push(boardId); on.set(itemId, at); };
  for (const b of boards) {
    const ids = b.origin === "library" ? library.summaries().filter((s) => s.boards.includes(b.id)).map((s) => s.id) : store.listOwnSaves(b.id).map((s) => s.itemId);
    for (const id of new Set(ids)) put(id, b.id);
  }
  if (!asked.length) for (const id of listFavoriteIds(store)) put(id);

  const own = new Map(store.listItems().map((i) => [i.id, i])), view = insightView(store);
  const originOf = (id: string): Origin | null => library.row(id) ? { rights: library.row(id)!.rights } : own.get(id) ?? null;
  const saved: Saved[] = [], used = new Set<string>();
  let candidates = 0;
  for (const [itemId, at] of [...on].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const summary = findSummary(itemId, store);
    if (!summary || !speaksForTaste(itemId, originOf, fromHere)) continue;
    candidates++;
    const look = lookOf(view.of(summary)?.row.pixels);
    if (!look) continue;
    for (const b of at) used.add(b);
    saved.push({ itemId, title: view.enrich(summary).title, boardId: at[0] ?? null, look });
  }
  return { saved, learnedFrom: { items: saved.length, boards: used.size }, candidates };
}

/** One collection in the order "Closest to your saves", from pictures alone. Nothing is downloaded until there is something to compare with. */
export async function inspirationTaste(scope: StoreScope, id: string, boards: readonly string[] = [], readMs = READ_MS): Promise<InspirationTaste> {
  const until = Date.now() + readMs, { results } = getInspiration(scope, id);
  const { saved, learnedFrom, candidates } = savedLooks(getStore(scope), boards, savedFrom(scope, id));
  if (saved.length < TASTE_ITEMS_MIN) return { ready: false, learnedFrom, needed: TASTE_ITEMS_MIN, reason: candidates < TASTE_ITEMS_MIN ? "too_few_saves" : "too_few_read" };

  const seen = new Map<number, Look>();
  let waiting = results.length, noDecoder = false;
  // Reading goes on after the time is up and fills the memory, so asking again picks up from there.
  const all = Promise.all(results.map((r) => lookAt(scope, id, r.index, r.imageUrl).then((look) => { seen.set(r.index, look); }, (e) => { noDecoder ||= e instanceof DecoderUnavailableError; }).then(() => { waiting--; })));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([all, new Promise((go) => { timer = setTimeout(go, Math.max(0, until - Date.now())); })]);
  clearTimeout(timer);
  if (noDecoder) throw new AgentHttpError(503, "Pictures cannot be read here: ffmpeg is not available", "internal");

  const partial = waiting > 0, read = results.filter((r) => seen.has(r.index)).map((r) => r.index), rows: Likes[] = [], taste = saved.map((s) => s.look);
  for (const index of read) {
    rows.push(likes(seen.get(index)!, taste));
    await new Promise((go) => setImmediate(go)); // a large library must not hold up other requests
  }
  return {
    ready: true, learnedFrom, partial,
    order: rankLikes(rows).map(({ find, near }) => { const { itemId, title, boardId } = saved[near]!; return { index: read[find]!, near: { itemId, title, boardId } }; }),
    unread: results.filter((r) => !read.includes(r.index)).map((r) => r.index),
  };
}

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  claimInsight, deleteInsight, dropLeasedInsight, enqueueInsight, getIdentityStore, getLibrary, heartbeatInsight, itemInsightsAppliedAt, LIBRARY_INSIGHT_SCOPE,
  pruneInsights, publishInsight, readInsightMeta, readItemJson, readItemsPage, releaseInsight, requeueInsightEmbedding, type InsightLease,
} from "@stash/data";
import { StashItemSchema, type StashItem } from "@stash/schema";
import { analyzeFile } from "./analyze";
import { embedModel, INSIGHT_VERSION, insightsCatchUp, insightsEnabled } from "./env";
import { insightSource } from "./media";
import { documentText, setOllamaTransport, type OllamaTransport } from "./ollama";
import { BadMediaError, DecoderUnavailableError } from "./pixels";
import { isMachineTitle } from "./titles";

/**
 * Background analysis. One item at a time: claim (short transaction, unique lease token), heartbeat while working,
 * publish only while the lease still holds the same media and version (a reset or a second worker fences us out).
 * Nothing awaits inside a transaction. A model outage is transient: the row keeps its pixel results as "partial"
 * and is retried with capped backoff, forever. Undecodable media is terminal ("failed"); remote media is
 * "unsupported" and never fetched.
 */
export const LEASE_MS = 120_000, HEARTBEAT_MS = 30_000, DISCOVER_MS = 60_000, LIBRARY_DISCOVER_MS = 10 * 60_000, IDLE_MS = 3_000;
/** Discovery gives the event loop back after this much work, and reads items in pages of this size. */
export const DISCOVER_SLICE_MS = 5, DISCOVER_PAGE = 200;
const BACKOFF_BASE_MS = 15_000, BACKOFF_MAX_MS = 10 * 60_000, OUTPUT_RETRY_MS = 6 * 60 * 60_000;
export const backoff = (attempts: number) => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(10, attempts - 1)));
const keyOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
/**
 * What an embedding was made from: the embedding model and the document text. A different model makes vectors that
 * are not comparable, so a row made by one is embedded again (and its old vector dropped meanwhile).
 */
export const embedKeyOf = (text: string) => `${keyOf(embedModel()).slice(0, 12)}.${keyOf(text)}`;
const modelPart = (key: string) => (key.includes(".") ? key.slice(0, key.indexOf(".")) : "");
/**
 * Another model made the stored embedding: drop it while re-embedding (vectors of two models are not comparable).
 * A key from before keys named their model is re-embedded but kept meanwhile, so an upgrade never blanks search.
 */
const droppedModel = (want: string, had: string) => modelPart(had) !== "" && modelPart(want) !== modelPart(had);

type Owned = { scope: string; item: StashItem };

function workspaceItem(db: DatabaseSync, scope: string, id: string): StashItem | null {
  const json = readItemJson(db, scope, id);
  return json === null ? null : StashItemSchema.parse(JSON.parse(json));
}
/** null when the item is gone. Throws when it is there and cannot be read (a damaged packet or row). */
const itemFor = (db: DatabaseSync, scope: string, id: string) => (scope === LIBRARY_INSIGHT_SCOPE ? getLibrary().item(id) : workspaceItem(db, scope, id));
const embedTitle = (item: StashItem) => (isMachineTitle(item) ? null : item.title);

/**
 * Finds work: new items (or all of them with catch-up), media that changed, and documents whose title or embedding
 * model changed since they were embedded. Without catch-up, items saved before insights were installed and the shared
 * library wait. The owner's items come first, then (with catch-up and `library`) the shared library. It reads items in
 * pages and each insight row's metadata only (no pixels or vectors), writes only what changed, and gives the event
 * loop back every DISCOVER_SLICE_MS, so a large store never blocks requests for long.
 */
export async function discoverInsights(db: DatabaseSync, opts: { catchUp?: boolean; library?: boolean; signal?: AbortSignal } = {}): Promise<{ queued: number; pruned: number }> {
  const catchUp = opts.catchUp ?? insightsCatchUp(), since = catchUp ? "" : (itemInsightsAppliedAt(db) ?? "\uffff");
  let queued = 0, pruned = 0, sliceStart = performance.now(), open = false;
  // A slice's writes share one transaction, committed before the loop is given back (never held across a yield):
  // one commit per slice instead of one per row keeps the log small and its sync and checkpoint stalls rare.
  const write = <T>(fn: () => T): T => {
    if (!open && !db.isTransaction) { db.exec("BEGIN IMMEDIATE"); open = true; }
    return fn();
  };
  const flush = () => { if (open) { db.exec("COMMIT"); open = false; } }; // a failed commit is rolled back below
  const tick = async () => {
    if (performance.now() - sliceStart < DISCOVER_SLICE_MS) return;
    flush();
    await new Promise<void>((r) => setImmediate(r));
    opts.signal?.throwIfAborted();
    sliceStart = performance.now();
  };
  const consider = (scope: string, item: StashItem) => {
    const src = insightSource(item, scope === LIBRARY_INSIGHT_SCOPE ? null : scope), row = readInsightMeta(db, scope, item.id);
    if (!src) { if (row) write(() => deleteInsight(db, scope, item.id)); return; } // its last picture was removed
    if (!row || row.mediaKey !== src.mediaKey || row.version < INSIGHT_VERSION) { if (write(() => enqueueInsight(db, scope, item.id, src.mediaKey, INSIGHT_VERSION))) queued++; return; }
    if (row.status === "ready" && row.caption && row.embedKey) {
      const want = embedKeyOf(documentText(embedTitle(item) ?? row.caption.title, row.caption.caption, row.caption.tags));
      const had = row.embedKey;
      if (want !== had && write(() => requeueInsightEmbedding(db, scope, item.id, row.mediaKey, Date.now(), droppedModel(want, had)))) queued++;
    }
  };
  try {
  for (let after = 0; ;) {
    const page = readItemsPage(db, since, after, DISCOVER_PAGE);
    if (!page.length) break;
    for (const r of page) {
      after = r.rowid;
      let item: StashItem;
      try { item = StashItemSchema.parse(JSON.parse(r.json)); } catch { continue; /* unreadable row: skip */ }
      consider(r.scope, item);
      await tick();
    }
    await tick();
  }
  if (catchUp && opts.library !== false) {
    let lib: ReturnType<typeof getLibrary> | null = null;
    sliceStart = -Infinity; await tick(); // a cold library load gets a turn of its own
    try { lib = getLibrary(); } catch { lib = null; /* no library here */ }
    if (lib) {
      const keep = new Set<string>();
      for (const s of lib.summaries()) {
        let item: StashItem | null;
        // A packet that cannot be read is skipped, like an unreadable row: its insight stays and the rest go on.
        try { item = lib.item(s.id); } catch { keep.add(s.id); await tick(); continue; }
        if (item) { keep.add(s.id); consider(LIBRARY_INSIGHT_SCOPE, item); }
        await tick();
      }
      flush();
      pruned += pruneInsights(db, LIBRARY_INSIGHT_SCOPE, keep);
    }
  }
  flush();
  } finally {
    if (open) { open = false; db.exec("ROLLBACK"); } // a failed slice is found again next time
  }
  return { queued, pruned };
}

export type ProcessOutcome = "ready" | "partial" | "failed" | "unsupported" | "retry" | "gone" | "fenced";

/** Works one claimed row to a published state. Throws only when `signal` aborts (the lease is then released). */
export async function processInsight(db: DatabaseSync, lease: InsightLease, signal?: AbortSignal): Promise<ProcessOutcome> {
  let item: StashItem | null;
  // What was already read from the picture stays, as in discovery: only an item that is gone loses its row.
  try { item = itemFor(db, lease.scope, lease.itemId); }
  catch { return publishInsight(db, lease, { status: lease.row.status, nextAt: Date.now() + backoff(lease.attempts), lastError: "item could not be read" }) ? "retry" : "fenced"; }
  const drop = () => { dropLeasedInsight(db, lease); return "gone" as const; };
  if (!item) return drop();
  const src = insightSource(item, lease.scope === LIBRARY_INSIGHT_SCOPE ? null : lease.scope);
  if (!src) return drop();
  if (src.mediaKey !== lease.mediaKey) { enqueueInsight(db, lease.scope, lease.itemId, src.mediaKey, INSIGHT_VERSION); return "fenced"; }
  const publish = (p: Parameters<typeof publishInsight>[2], outcome: ProcessOutcome): ProcessOutcome => (publishInsight(db, lease, p) ? outcome : "fenced");
  if (src.kind === "remote") return publish({ status: "unsupported", lastError: "remote media is not analysed" }, "unsupported");
  if (src.kind === "missing") return publish({ status: "failed", lastError: "media file missing" }, "failed");
  const row = lease.row, title = embedTitle(item);
  try {
    const a = await analyzeFile(src.file, { signal, pixels: row.pixels, known: row.caption, title });
    if (!a.modelError) return publish({ status: "ready", pixels: a.pixels, caption: a.caption, embedding: a.embedding, embedKey: a.embedText ? embedKeyOf(a.embedText) : null, nextAt: 0, lastError: null }, "ready");
    const wait = a.modelError === "output" && lease.attempts >= 3 ? OUTPUT_RETRY_MS : backoff(lease.attempts);
    return publish({ status: "partial", pixels: a.pixels, caption: a.caption, nextAt: Date.now() + wait, lastError: a.modelError === "output" ? "model output rejected" : "model unavailable" }, "partial");
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e instanceof BadMediaError) return publish({ status: "failed", lastError: e.message }, "failed");
    if (e instanceof DecoderUnavailableError) return publish({ status: row.status, nextAt: Date.now() + backoff(lease.attempts), lastError: "decoder unavailable" }, "retry");
    return publish({ status: row.status, nextAt: Date.now() + backoff(lease.attempts), lastError: "analysis error" }, "retry");
  }
}

/** Claims, heartbeats and processes one row. null when nothing is due. */
async function workOne(db: DatabaseSync, signal?: AbortSignal): Promise<ProcessOutcome | null> {
  const lease = claimInsight(db, LEASE_MS);
  if (!lease) return null;
  const ctl = new AbortController(), stop = () => ctl.abort(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  // A timer callback runs outside every handler: anything it throws (a locked database) would end the process. It
  // aborts the item instead, and the lease is left to expire.
  let beatFailed = false;
  const beat = setInterval(() => {
    try { if (!heartbeatInsight(db, lease, LEASE_MS)) ctl.abort(new Error("lease lost")); }
    catch { beatFailed = true; ctl.abort(new Error("heartbeat failed")); }
  }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await processInsight(db, lease, ctl.signal);
  } catch (e) {
    if (!ctl.signal.aborted) throw e;
    if (!beatFailed) { try { releaseInsight(db, lease); } catch { /* the lease expires */ } }
    if (signal?.aborted) throw e;
    return "fenced";
  } finally { clearInterval(beat); signal?.removeEventListener("abort", stop); }
}

export interface PassResult { queued: number; outcomes: Partial<Record<ProcessOutcome, number>> }

/**
 * One full pass, in the foreground: discover, then work until nothing is due (or `max` rows). Used by the background
 * loop and by tests. `transport` swaps the model client (tests only).
 */
export async function runInsightsPass(opts: { db?: DatabaseSync; catchUp?: boolean; max?: number; signal?: AbortSignal; transport?: OllamaTransport } = {}): Promise<PassResult> {
  const db = opts.db ?? getIdentityStore().db;
  if (opts.transport) setOllamaTransport(opts.transport);
  const { queued } = await discoverInsights(db, { catchUp: opts.catchUp, signal: opts.signal });
  const outcomes: PassResult["outcomes"] = {};
  for (let n = 0; n < (opts.max ?? Infinity); n++) {
    opts.signal?.throwIfAborted();
    const o = await workOne(db, opts.signal);
    if (!o) break;
    outcomes[o] = (outcomes[o] ?? 0) + 1;
  }
  return { queued, outcomes };
}

// ---- background singleton ----

const KEY = Symbol.for("stash.insights.worker");
type Running = { ctl: AbortController; done: Promise<void> };
const slot = globalThis as unknown as Record<symbol, Running | undefined>;

export const workerRunning = () => Boolean(slot[KEY]);

/** Starts the loop once per process when STASH_INSIGHTS=1. Never blocks startup; errors are logged, not thrown. */
export function startInsightsWorker(opts: { force?: boolean } = {}): boolean {
  if (slot[KEY] || (!opts.force && !insightsEnabled())) return false;
  const ctl = new AbortController();
  // Each sleep removes its abort listener when it ends, so an idle loop does not pile them up.
  const sleep = (ms: number) => new Promise<void>((r) => {
    const wake = () => { clearTimeout(t); ctl.signal.removeEventListener("abort", wake); r(); };
    const t = setTimeout(wake, ms); t.unref?.();
    ctl.signal.addEventListener("abort", wake, { once: true });
  });
  const done = (async () => {
    let lastDiscover = 0, lastLibrary = 0, libraryBuild: string | null = null;
    while (!ctl.signal.aborted) {
      try {
        const db = getIdentityStore().db;
        if (Date.now() - lastDiscover > DISCOVER_MS) {
          // The shared library is scanned when its build changes and otherwise every LIBRARY_DISCOVER_MS.
          let build: string | null = null;
          try { build = getLibrary().generated; } catch { build = null; }
          const library = build !== libraryBuild || Date.now() - lastLibrary > LIBRARY_DISCOVER_MS;
          lastDiscover = Date.now(); // before it runs: a pass that fails waits its turn and never holds up queued work
          try {
            await discoverInsights(db, { library, signal: ctl.signal });
            lastDiscover = Date.now();
            if (library) { lastLibrary = lastDiscover; libraryBuild = build; }
          } catch (e) {
            if (ctl.signal.aborted) throw e;
            console.warn("[insights] discovery failed:", e instanceof Error ? e.message : "error");
          }
        }
        const o = await workOne(db, ctl.signal);
        if (!o) await sleep(IDLE_MS);
      } catch (e) {
        if (ctl.signal.aborted) break;
        console.warn("[insights] worker step failed:", e instanceof Error ? e.message : "error");
        await sleep(IDLE_MS * 5);
      }
    }
  })();
  slot[KEY] = { ctl, done };
  return true;
}

/** Stops the loop: aborts the current analysis, gives its lease back, waits for the loop to end. */
export async function stopInsightsWorker(): Promise<void> {
  const r = slot[KEY];
  if (!r) return;
  r.ctl.abort(new Error("shutdown"));
  await r.done.catch(() => {});
  slot[KEY] = undefined;
}

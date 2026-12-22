import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  claimInsight, dropLeasedInsight, enqueueInsight, getIdentityStore, getLibrary, heartbeatInsight, itemInsightsAppliedAt, LIBRARY_INSIGHT_SCOPE,
  pruneInsights, publishInsight, readInsightRows, readItemJson, readItemsCreatedSince, releaseInsight, requeueInsightEmbedding, type InsightLease,
} from "@stash/data";
import { StashItemSchema, type StashItem } from "@stash/schema";
import { analyzeFile } from "./analyze";
import { INSIGHT_VERSION, insightsCatchUp, insightsEnabled } from "./env";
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
export const LEASE_MS = 120_000, HEARTBEAT_MS = 30_000, DISCOVER_MS = 60_000, IDLE_MS = 3_000;
const BACKOFF_BASE_MS = 15_000, BACKOFF_MAX_MS = 10 * 60_000, OUTPUT_RETRY_MS = 6 * 60 * 60_000;
export const backoff = (attempts: number) => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(10, attempts - 1)));
const keyOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

type Owned = { scope: string; item: StashItem };

function workspaceItem(db: DatabaseSync, scope: string, id: string): StashItem | null {
  const json = readItemJson(db, scope, id);
  if (json === null) return null;
  try { return StashItemSchema.parse(JSON.parse(json)); } catch { return null; }
}
function libraryItem(id: string): StashItem | null { try { return getLibrary().item(id); } catch { return null; } }
const itemFor = (db: DatabaseSync, scope: string, id: string) => (scope === LIBRARY_INSIGHT_SCOPE ? libraryItem(id) : workspaceItem(db, scope, id));
const embedTitle = (item: StashItem) => (isMachineTitle(item) ? null : item.title);

/**
 * Finds work: new items (or all of them with catch-up), media that changed, and documents whose title changed since
 * they were embedded. Without catch-up, items saved before insights were installed and the shared library wait.
 */
export function discoverInsights(db: DatabaseSync, opts: { catchUp?: boolean } = {}): { queued: number; pruned: number } {
  const catchUp = opts.catchUp ?? insightsCatchUp(), since = catchUp ? "" : (itemInsightsAppliedAt(db) ?? "\uffff");
  let queued = 0, pruned = 0;
  const owned: Owned[] = [];
  for (const r of readItemsCreatedSince(db, since)) {
    try { owned.push({ scope: r.scope, item: StashItemSchema.parse(JSON.parse(r.json)) }); } catch { /* unreadable row: skip */ }
  }
  if (catchUp) {
    try {
      const lib = getLibrary(), keep = new Set<string>();
      for (const s of lib.summaries()) { const item = lib.item(s.id); if (item) { owned.push({ scope: LIBRARY_INSIGHT_SCOPE, item }); keep.add(s.id); } }
      pruned += pruneInsights(db, LIBRARY_INSIGHT_SCOPE, keep);
    } catch { /* no library here */ }
  }
  const byScope = new Map<string, Map<string, ReturnType<typeof readInsightRows>[number]>>();
  const rowsOf = (scope: string) => { let m = byScope.get(scope); if (!m) byScope.set(scope, (m = new Map(readInsightRows(db, scope).map((r) => [r.itemId, r])))); return m; };
  for (const { scope, item } of owned) {
    const src = insightSource(item, scope === LIBRARY_INSIGHT_SCOPE ? null : scope);
    if (!src) continue;
    if (enqueueInsight(db, scope, item.id, src.mediaKey, INSIGHT_VERSION)) { queued++; continue; }
    const row = rowsOf(scope).get(item.id);
    if (row?.status === "ready" && row.caption && row.embedKey) {
      const want = keyOf(documentText(embedTitle(item) ?? row.caption.title, row.caption.caption, row.caption.tags));
      if (want !== row.embedKey && requeueInsightEmbedding(db, scope, item.id, row.mediaKey)) queued++;
    }
  }
  return { queued, pruned };
}

export type ProcessOutcome = "ready" | "partial" | "failed" | "unsupported" | "retry" | "gone" | "fenced";

/** Works one claimed row to a published state. Throws only when `signal` aborts (the lease is then released). */
export async function processInsight(db: DatabaseSync, lease: InsightLease, signal?: AbortSignal): Promise<ProcessOutcome> {
  const item = itemFor(db, lease.scope, lease.itemId);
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
    if (!a.modelError) return publish({ status: "ready", pixels: a.pixels, caption: a.caption, embedding: a.embedding, embedKey: a.embedText ? keyOf(a.embedText) : null, nextAt: 0, lastError: null }, "ready");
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
  const beat = setInterval(() => { if (!heartbeatInsight(db, lease, LEASE_MS)) ctl.abort(new Error("lease lost")); }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await processInsight(db, lease, ctl.signal);
  } catch (e) {
    if (!ctl.signal.aborted) throw e;
    releaseInsight(db, lease);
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
  const { queued } = discoverInsights(db, { catchUp: opts.catchUp });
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
  const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); ctl.signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
  const done = (async () => {
    let lastDiscover = 0;
    while (!ctl.signal.aborted) {
      try {
        const db = getIdentityStore().db;
        if (Date.now() - lastDiscover > DISCOVER_MS) { discoverInsights(db); lastDiscover = Date.now(); }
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

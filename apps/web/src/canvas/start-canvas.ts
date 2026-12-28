"use client";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc, hasNode, listItemNodes, LOCAL, partSize, placeItemFree, placeItemOnce, PLACEMENT_GAP, slotNodeId, topLevel, type PlaceItemInput } from "@stash/doc";
import { appPath, CARD_MAX_EDGE, type StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import { noteDraft } from "@/agent-ui/drafts";
import { fetchItem } from "./CanvasNode";
import { contentRect } from "./cull";
import { resolvePart } from "./part";
import { CANVAS_ID_RE, canvasPath, resolveRecentCanvas } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { canvasApiPath, fetchCanvasGrant } from "./sync-grant";
import { syncUrl } from "./useCanvasDoc";
import { errMsg, on, scaledSize } from "./utils";

export const START_CANVAS_PICKS_MAX = 40;
const CELL = CARD_MAX_EDGE + PLACEMENT_GAP, COLUMNS_MAX = 5, PART_RE = /^[A-Za-z][A-Za-z0-9-]*(\[\d+\])?$/, RETRY_MS = 60_000;
const unconfirmed = new Map<string, { id: string; at: number }>();

export interface CanvasPick { itemId: string; part?: string | null }
export interface StartCanvasReceiptPick { itemId: string; part: string | null; slot: number; nodeId: string; state: "placed" | "unconfirmed" | "failed"; reason?: string }
export interface StartCanvasReceipt {
  version: 2; operationId: string; workspaceId: string; mode: "open" | "google";
  canvasId: string; title: string; registered: boolean; grid: { left: number; top: number; columns: number } | null; picks: StartCanvasReceiptPick[];
}
export interface StartCanvasResult { canvasId: string; url: string; placed: string[]; failed: { itemId: string; reason: string }[]; receipt: StartCanvasReceipt }
export interface StartCanvasOptions { timeoutMs?: number; syncUrl?: string; signal?: AbortSignal }
export type PlaceOnCanvasOptions = StartCanvasOptions;
export class StartCanvasError extends Error { constructor(message: string, readonly receipt: StartCanvasReceipt) { super(message); this.name = "StartCanvasError"; } }
class CanvasRoomRefused extends Error {}
interface Guard { base: string; workspaceId: string; mode: "open" | "google"; abort: AbortController; left(): number; current(): void; dispose(): void }
interface Room { doc: Y.Doc; provider: HocuspocusProvider; close(): void }

const ReceiptSchema = z.strictObject({
  version: z.literal(2), operationId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/), workspaceId: z.string().min(1).max(200), mode: z.enum(["open", "google"]),
  canvasId: z.string().regex(CANVAS_ID_RE), title: z.string().max(200), registered: z.boolean(),
  grid: z.strictObject({ left: z.number().finite(), top: z.number().finite(), columns: z.number().int().min(1).max(COLUMNS_MAX) }).nullable(),
  picks: z.array(z.strictObject({
    itemId: z.string().min(1).max(200), part: z.string().regex(PART_RE).max(100).nullable(), slot: z.number().int().min(0).max(10_000),
    nodeId: z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/), state: z.enum(["placed", "unconfirmed", "failed"]), reason: z.string().max(300).optional(),
  })).max(10_000),
});
const PicksSchema = z.array(z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().regex(PART_RE).max(100).nullable().optional() })).min(1);

const pageWorkspace = () => { const base = appPath("/"); return base === "/" ? { base, workspaceId: "personal", mode: "open" as const } : { base, workspaceId: base.slice(3), mode: "google" as const }; };

function startCall(timeoutMs: number, signal?: AbortSignal): Guard {
  const { base, workspaceId, mode } = pageWorkspace(), deadline = Date.now() + timeoutMs, abort = new AbortController(), cancel = () => abort.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel);
  const off = typeof window === "undefined" ? () => {} : on([window, "pagehide", cancel], [window, "popstate", () => { if (appPath("/") !== base) cancel(); }]);
  return {
    base, workspaceId, mode, abort, left: () => Math.max(0, deadline - Date.now()),
    current: () => { if (abort.signal.aborted || appPath("/") !== base) throw new Error("Canvas workspace changed"); },
    dispose: () => { signal?.removeEventListener("abort", cancel); abort.abort(); off(); },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string, abort?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined, cancel = () => {};
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      cancel = () => reject(new Error("Canvas placement canceled"));
      abort?.signal.addEventListener("abort", cancel, { once: true });
      if (abort?.signal.aborted) cancel();
      timer = setTimeout(() => { reject(new Error(message)); abort?.abort(); }, ms);
    }),
  ]).finally(() => { clearTimeout(timer); abort?.signal.removeEventListener("abort", cancel); });
}

async function openRoom(url: string, canvasId: string, guard: Guard, label: string): Promise<Room> {
  const doc = createCanvasDoc();
  let provider: HocuspocusProvider | null = null;
  const close = () => { (provider as HocuspocusProvider | null)?.destroy(); doc.destroy(); };
  try {
    await withTimeout(new Promise<void>((resolve, reject) => {
      provider = new HocuspocusProvider({
        url, name: canvasDocName(guard.workspaceId, canvasId), document: doc,
        token: async () => { guard.current(); const token = await fetchCanvasGrant(canvasId, guard.workspaceId, guard.mode, guard.abort.signal); guard.current(); return token; },
        onSynced: ({ state }) => { if (state) resolve(); },
        onAuthenticationFailed: () => reject(new CanvasRoomRefused(`${label}: the sync server refused the canvas`)),
      });
    }), guard.left(), `${label}: the sync server did not answer`, guard.abort);
  } catch (e) { close(); throw e; }
  return { doc, provider: provider as unknown as HocuspocusProvider, close };
}

async function waitForAck(room: Room, guard: Guard, label: string): Promise<void> {
  const p = room.provider;
  let check = () => {}, closed = () => {};
  try {
    await withTimeout(new Promise<void>((resolve, reject) => {
      check = () => { if (!p.hasUnsyncedChanges) resolve(); };
      closed = () => reject(new Error(`${label}: canvas connection closed before acknowledgement`));
      p.on("unsyncedChanges", check); p.on("close", closed); p.on("authenticationFailed", closed); check();
    }), guard.left(), `${label}: the sync server did not confirm the write`, guard.abort);
  } finally { p.off("unsyncedChanges", check); p.off("close", closed); p.off("authenticationFailed", closed); }
}

const requireSyncUrl = (override?: string) => { const url = syncUrl(override); if (!url) throw new Error("Canvas sync is not available on this page origin"); return url; };

export async function placeOnCanvas(itemId: string, canvasId?: string, opts: PlaceOnCanvasOptions = {}): Promise<string> {
  const url = requireSyncUrl(opts.syncUrl), guard = startCall(opts.timeoutMs ?? 10_000, opts.signal), { workspaceId, mode, abort, left, current } = guard;
  try {
    const id = canvasId ?? await withTimeout(resolveRecentCanvas(workspaceId, mode, abort.signal), left(), "Could not list canvases", abort);
    current();
    if (!id) { if (typeof window !== "undefined") window.location.assign(appPath("/canvas")); throw new Error("Choose a canvas first"); }
    if (!CANVAS_ID_RE.test(id)) throw new Error("bad canvas id");
    const item = await withTimeout(fetchItem(itemId, abort.signal), left(), "placeOnCanvas: the item did not load in time", abort);
    if (!item) throw new Error(`placeOnCanvas: item ${itemId} not found`);
    noteDraft(item);
    const s = summaryFromItem(item); current();
    const room = await openRoom(url, id, guard, "placeOnCanvas");
    try {
      const { doc } = room; current();
      const key = `${workspaceId}:${id}:${s.id}`, earlier = unconfirmed.get(key);
      unconfirmed.delete(key);
      if (earlier && Date.now() - earlier.at < RETRY_MS && listItemNodes(doc).some((n) => n.id === earlier.id)) return canvasPath(id);
      const r = contentRect(listItemNodes(doc)), near = r ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 } : { x: 0, y: 0 };
      const placed = placeItemFree(doc, { itemId: s.id, itemKind: s.kind, x: near.x, y: near.y, cache: cacheFromSummary(s) }, LOCAL);
      try { await waitForAck(room, guard, "placeOnCanvas"); } catch (e) { unconfirmed.set(key, { id: placed, at: Date.now() }); throw e; }
      current(); return canvasPath(id);
    } finally { room.close(); }
  } finally { guard.dispose(); }
}

const pickKey = (itemId: string, part: string | null) => `${itemId}\u0000${part ?? ""}`;
const setFailed = (p: StartCanvasReceiptPick, reason: string) => { p.state = "failed"; p.reason = reason; };
const samePage = (guard: Guard) => { if (pageWorkspace().base !== guard.base) throw new Error("Canvas workspace changed"); };
const newReceipt = (canvasId: string, title: string, registered: boolean): StartCanvasReceipt => {
  const { workspaceId, mode } = pageWorkspace();
  return { version: 2, operationId: crypto.randomUUID(), workspaceId, mode, canvasId, title, registered, grid: null, picks: [] };
};

function checkPicks(picks: unknown) {
  if (Array.isArray(picks) && picks.length > START_CANVAS_PICKS_MAX) throw new Error(`At most ${START_CANVAS_PICKS_MAX} picks can go on a canvas at once (got ${picks.length})`);
  const parsed = PicksSchema.safeParse(picks);
  if (!parsed.success) throw new Error("Picks need an item id each, and at least one pick");
  const seen = new Set<string>(), out: { itemId: string; part: string | null }[] = [];
  for (const p of parsed.data) { const part = p.part ?? null, key = pickKey(p.itemId, part); if (!seen.has(key)) (seen.add(key), out.push({ itemId: p.itemId, part })); }
  return out;
}

function checkReceipt(receipt: unknown): StartCanvasReceipt {
  const parsed = ReceiptSchema.safeParse(receipt);
  if (!parsed.success) throw new Error("The canvas receipt is not valid");
  return structuredClone(parsed.data) as StartCanvasReceipt;
}

export async function startCanvasWithPicks(input: { title: string; picks: CanvasPick[]; receipt?: StartCanvasReceipt }, opts: StartCanvasOptions = {}): Promise<StartCanvasResult> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 200) throw new Error("A canvas title needs 1 to 200 characters");
  return run(input.receipt ? checkReceipt(input.receipt) : newReceipt(crypto.randomUUID(), title, false), checkPicks(input.picks), opts, true);
}

export async function addPicksToCanvas(canvasId: string, picks: CanvasPick[], receipt?: StartCanvasReceipt, opts: StartCanvasOptions = {}): Promise<StartCanvasResult> {
  if (!CANVAS_ID_RE.test(canvasId)) throw new Error("bad canvas id");
  const list = checkPicks(picks), r = receipt ? checkReceipt(receipt) : newReceipt(canvasId, "", true);
  if (r.canvasId !== canvasId) throw new Error("The receipt belongs to another canvas");
  if (!r.registered) throw new Error("The receipt's canvas was never registered; retry startCanvasWithPicks with it");
  return run(r, list, opts, false);
}

async function run(receipt: StartCanvasReceipt, picks: { itemId: string; part: string | null }[], opts: StartCanvasOptions, register: boolean): Promise<StartCanvasResult> {
  const url = requireSyncUrl(opts.syncUrl), page = pageWorkspace();
  if (page.workspaceId !== receipt.workspaceId || page.mode !== receipt.mode) throw new Error("The canvas receipt belongs to another workspace; start again from this one");
  const { canvasId } = receipt, byKey = new Map(receipt.picks.map((p) => [pickKey(p.itemId, p.part), p]));
  const mine = picks.map((p) => {
    const key = pickKey(p.itemId, p.part);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { itemId: p.itemId, part: p.part, slot: receipt.picks.reduce((m, x) => Math.max(m, x.slot + 1), 0), nodeId: slotNodeId(receipt.operationId, key), state: "failed", reason: "not placed yet" };
      receipt.picks.push(entry); byKey.set(key, entry);
    }
    return entry;
  });
  const guard = startCall(opts.timeoutMs ?? 20_000, opts.signal), fail = (msg: string) => new StartCanvasError(msg, receipt);
  try {
    if (guard.workspaceId !== receipt.workspaceId || guard.mode !== receipt.mode) throw new Error("Canvas workspace changed");
    if (register && !receipt.registered) {
      await withTimeout(fetch(canvasApiPath(guard.workspaceId, guard.mode), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: canvasId, title: receipt.title }), signal: guard.abort.signal,
      }).then((r) => { if (!r.ok) throw new Error("The canvas could not be registered"); }), guard.left(), "The canvas could not be registered in time", guard.abort)
        .catch((e: unknown) => { throw fail(e instanceof Error ? e.message : "The canvas could not be registered"); });
      receipt.registered = true;
    }
    guard.current();
    let room: Room;
    try { room = await openRoom(url, canvasId, guard, "startCanvas"); }
    catch (e) {
      if (e instanceof CanvasRoomRefused) throw fail(e.message);
      if (!/did not answer/.test(errMsg(e))) throw e;
      for (const p of mine) if (p.state !== "placed") setFailed(p, "the canvas sync server did not answer");
      samePage(guard); return result(receipt, mine);
    }
    try {
      guard.current();
      const missing = mine.filter((p) => (hasNode(room.doc, p.nodeId) ? ((p.state = "placed"), delete p.reason, false) : true));
      const items = await loadItems(missing, guard);
      guard.current();
      const written: StartCanvasReceiptPick[] = [];
      for (const p of missing) {
        const loaded = items.get(p);
        if (!loaded || "reason" in loaded) { setFailed(p, loaded?.reason ?? "the item did not load"); continue; }
        receipt.grid ??= newGrid(room.doc, receipt);
        const col = p.slot % receipt.grid.columns, row = Math.floor(p.slot / receipt.grid.columns);
        try {
          placeItemOnce(room.doc, p.nodeId, { ...loaded.input, x: receipt.grid.left + col * CELL + CELL / 2, y: receipt.grid.top + row * CELL + CELL / 2 }, LOCAL);
          p.state = "unconfirmed"; p.reason = "written; the server has not confirmed it yet"; written.push(p);
        } catch { setFailed(p, "the item could not be placed"); }
      }
      if (written.length) {
        try { await waitForAck(room, guard, "startCanvas"); for (const p of written) { p.state = "placed"; delete p.reason; } }
        catch (e) {
          const m = errMsg(e);
          if (/closed before acknowledgement/.test(m)) for (const p of written) p.reason = "the canvas connection closed before the server confirmed it; retry with the receipt";
          else if (/did not confirm/.test(m)) for (const p of written) p.reason = "the server did not confirm it in time; retry with the receipt";
          else throw e;
        }
      }
      samePage(guard); return result(receipt, mine);
    } finally { room.close(); }
  } catch (e) { throw e instanceof StartCanvasError ? e : fail(errMsg(e)); }
  finally { guard.dispose(); }
}

type Loaded = { input: Omit<PlaceItemInput, "x" | "y"> } | { reason: string };

async function loadItems(work: StartCanvasReceiptPick[], guard: Guard): Promise<Map<StartCanvasReceiptPick, Loaded>> {
  const out = new Map<StartCanvasReceiptPick, Loaded>(), fetched = new Map<string, StashItem | null | Error>();
  await Promise.all([...new Set(work.map((p) => p.itemId))].map(async (id) => {
    try { fetched.set(id, await withTimeout(fetchItem(id, guard.abort.signal), guard.left(), "the item did not load in time")); }
    catch (e) { fetched.set(id, e instanceof Error ? e : new Error("the item did not load")); }
  }));
  for (const p of work) {
    const item = fetched.get(p.itemId);
    if (item !== undefined) out.set(p, item instanceof Error ? { reason: /in time/.test(item.message) ? "the item did not load in time" : "the item could not be loaded" } : !item ? { reason: "the item was not found" } : inputFor(item, p.part));
  }
  return out;
}

function inputFor(item: StashItem, part: string | null): Loaded {
  const s = summaryFromItem(item);
  if (!part) return { input: { itemId: s.id, itemKind: s.kind, cache: cacheFromSummary(s) } };
  if (!resolvePart(item, part)) return { reason: `the item has no part ${part}` };
  const size = partSize(part), title = `${s.title} · ${part}`;
  return { input: { itemId: s.id, itemKind: s.kind, part, width: size.width, height: size.height, name: title, cache: { ...cacheFromSummary(s), title, cover: null, width: size.width, height: size.height } } };
}

function newGrid(doc: Y.Doc, receipt: StartCanvasReceipt): NonNullable<StartCanvasReceipt["grid"]> {
  const columns = Math.min(COLUMNS_MAX, Math.max(1, Math.ceil(Math.sqrt(receipt.picks.length)))), nodes = topLevel(doc);
  if (!nodes.length) return { left: 0, top: 0, columns };
  let left = Infinity, bottom = -Infinity;
  for (const n of nodes) {
    const { w, h } = scaledSize(n as { width: number; height: number; scaleX?: number; scaleY?: number }), a = (((n as { angle?: number }).angle ?? 0) * Math.PI) / 180;
    left = Math.min(left, n.left - (Math.abs((w / 2) * Math.cos(a)) + Math.abs((h / 2) * Math.sin(a))));
    bottom = Math.max(bottom, n.top + (Math.abs((w / 2) * Math.sin(a)) + Math.abs((h / 2) * Math.cos(a))));
  }
  return { left, top: bottom + PLACEMENT_GAP * 4, columns };
}

const result = (receipt: StartCanvasReceipt, mine: StartCanvasReceiptPick[]): StartCanvasResult => ({
  canvasId: receipt.canvasId, url: canvasPath(receipt.canvasId),
  placed: mine.filter((p) => p.state === "placed").map((p) => p.itemId),
  failed: mine.filter((p) => p.state !== "placed").map((p) => ({ itemId: p.itemId, reason: p.reason ?? "not placed" })),
  receipt,
});

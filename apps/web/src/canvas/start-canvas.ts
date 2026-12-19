"use client";
import { CARD_MAX_EDGE, type StashItem } from "@stash/schema";
import { hasNode, LOCAL, partSize, PLACEMENT_GAP, placeItemOnce, slotNodeId, topLevel, type PlaceItemInput } from "@stash/doc";
import type * as Y from "yjs";
import { z } from "zod";
import { fetchItem } from "./CanvasNode";
import { CanvasRoomRefused, openCanvasRoom, pageWorkspace, startCanvasCall, waitForAck, withTimeout, type CanvasCallGuard } from "./canvas-room";
import { resolvePart } from "./part";
import { CANVAS_ID_RE, canvasPath } from "./recent";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { canvasApiPath } from "./sync-grant";
import { syncUrl } from "./useCanvasDoc";

export const START_CANVAS_PICKS_MAX = 40;
const CELL = CARD_MAX_EDGE + PLACEMENT_GAP;
const COLUMNS_MAX = 5;
const PART_RE = /^[A-Za-z][A-Za-z0-9-]*(\[\d+\])?$/;

export interface CanvasPick { itemId: string; part?: string | null }
export interface StartCanvasReceiptPick {
  itemId: string; part: string | null; slot: number; nodeId: string;
  state: "placed" | "unconfirmed" | "failed"; reason?: string;
}
export interface StartCanvasReceipt {
  version: 2; operationId: string; workspaceId: string; mode: "open" | "google";
  canvasId: string; title: string; registered: boolean;
  grid: { left: number; top: number; columns: number } | null;
  picks: StartCanvasReceiptPick[];
}
export interface StartCanvasResult {
  canvasId: string; url: string; placed: string[];
  failed: { itemId: string; reason: string }[]; receipt: StartCanvasReceipt;
}
export interface StartCanvasOptions { timeoutMs?: number; syncUrl?: string }

export class StartCanvasError extends Error {
  constructor(message: string, readonly receipt: StartCanvasReceipt) {
    super(message);
    this.name = "StartCanvasError";
  }
}

const ReceiptSchema = z.strictObject({
  version: z.literal(2),
  operationId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  workspaceId: z.string().min(1).max(200),
  mode: z.enum(["open", "google"]),
  canvasId: z.string().regex(CANVAS_ID_RE),
  title: z.string().max(200),
  registered: z.boolean(),
  grid: z.strictObject({ left: z.number().finite(), top: z.number().finite(), columns: z.number().int().min(1).max(COLUMNS_MAX) }).nullable(),
  picks: z.array(z.strictObject({
    itemId: z.string().min(1).max(200),
    part: z.string().regex(PART_RE).max(100).nullable(),
    slot: z.number().int().min(0).max(10_000),
    nodeId: z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/),
    state: z.enum(["placed", "unconfirmed", "failed"]),
    reason: z.string().max(300).optional(),
  })).max(10_000),
});
const PicksSchema = z.array(z.strictObject({
  itemId: z.string().min(1).max(200),
  part: z.string().regex(PART_RE).max(100).nullable().optional(),
})).min(1);

export async function startCanvasWithPicks(input: { title: string; picks: CanvasPick[]; receipt?: StartCanvasReceipt }, opts: StartCanvasOptions = {}): Promise<StartCanvasResult> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 200) throw new Error("A canvas title needs 1 to 200 characters");
  const picks = checkPicks(input.picks);
  const receipt = input.receipt ? checkReceipt(input.receipt) : newReceipt(crypto.randomUUID(), title, false);
  return run(receipt, picks, opts, true);
}

export async function addPicksToCanvas(canvasId: string, picks: CanvasPick[], receipt?: StartCanvasReceipt, opts: StartCanvasOptions = {}): Promise<StartCanvasResult> {
  if (!CANVAS_ID_RE.test(canvasId)) throw new Error("bad canvas id");
  const list = checkPicks(picks);
  const r = receipt ? checkReceipt(receipt) : newReceipt(canvasId, "", true);
  if (r.canvasId !== canvasId) throw new Error("The receipt belongs to another canvas");
  if (!r.registered) throw new Error("The receipt's canvas was never registered; retry startCanvasWithPicks with it");
  return run(r, list, opts, false);
}

const pickKey = (itemId: string, part: string | null) => `${itemId}\u0000${part ?? ""}`;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const setFailed = (p: StartCanvasReceiptPick, reason: string) => { p.state = "failed"; p.reason = reason; };
const samePage = (guard: CanvasCallGuard) => { if (pageWorkspace().base !== guard.base) throw new Error("Canvas workspace changed"); };

function newReceipt(canvasId: string, title: string, registered: boolean): StartCanvasReceipt {
  const { workspaceId, mode } = pageWorkspace();
  return { version: 2, operationId: crypto.randomUUID(), workspaceId, mode, canvasId, title, registered, grid: null, picks: [] };
}

function checkPicks(picks: unknown): { itemId: string; part: string | null }[] {
  if (Array.isArray(picks) && picks.length > START_CANVAS_PICKS_MAX) {
    throw new Error(`At most ${START_CANVAS_PICKS_MAX} picks can go on a canvas at once (got ${picks.length})`);
  }
  const parsed = PicksSchema.safeParse(picks);
  if (!parsed.success) throw new Error("Picks need an item id each, and at least one pick");
  const seen = new Set<string>(), out: { itemId: string; part: string | null }[] = [];
  for (const p of parsed.data) {
    const part = p.part ?? null, key = pickKey(p.itemId, part);
    if (!seen.has(key)) (seen.add(key), out.push({ itemId: p.itemId, part }));
  }
  return out;
}

function checkReceipt(receipt: unknown): StartCanvasReceipt {
  const parsed = ReceiptSchema.safeParse(receipt);
  if (!parsed.success) throw new Error("The canvas receipt is not valid");
  return structuredClone(parsed.data) as StartCanvasReceipt;
}

async function run(receipt: StartCanvasReceipt, picks: { itemId: string; part: string | null }[], opts: StartCanvasOptions, register: boolean): Promise<StartCanvasResult> {
  const url = syncUrl(opts.syncUrl);
  if (!url) throw new Error("Canvas sync is not available on this page origin");
  const page = pageWorkspace();
  if (page.workspaceId !== receipt.workspaceId || page.mode !== receipt.mode) {
    throw new Error("The canvas receipt belongs to another workspace; start again from this one");
  }
  const canvasId = receipt.canvasId;
  const byKey = new Map(receipt.picks.map((p) => [pickKey(p.itemId, p.part), p]));
  const mine: StartCanvasReceiptPick[] = [];
  for (const p of picks) {
    const key = pickKey(p.itemId, p.part);
    let entry = byKey.get(key);
    if (!entry) {
      const slot = receipt.picks.reduce((m, x) => Math.max(m, x.slot + 1), 0);
      entry = { itemId: p.itemId, part: p.part, slot, nodeId: slotNodeId(receipt.operationId, key), state: "failed", reason: "not placed yet" };
      receipt.picks.push(entry);
      byKey.set(key, entry);
    }
    mine.push(entry);
  }
  const guard = startCanvasCall(opts.timeoutMs ?? 20_000);
  const fail = (message: string) => new StartCanvasError(message, receipt);
  try {
    if (guard.workspaceId !== receipt.workspaceId || guard.mode !== receipt.mode) throw new Error("Canvas workspace changed");
    if (register && !receipt.registered) {
      await withTimeout(registerCanvas(guard, canvasId, receipt.title), guard.left(), "The canvas could not be registered in time", guard.abort).catch((e: unknown) => {
        throw fail(e instanceof Error ? e.message : "The canvas could not be registered");
      });
      receipt.registered = true;
    }
    guard.current();
    let room: Awaited<ReturnType<typeof openCanvasRoom>>;
    try {
      room = await openCanvasRoom(url, canvasId, guard, "startCanvas");
    } catch (e) {
      if (e instanceof CanvasRoomRefused) throw fail(e.message);
      if (!/did not answer/.test(messageOf(e))) throw e;
      for (const p of mine) if (p.state !== "placed") setFailed(p, "the canvas sync server did not answer");
      samePage(guard);
      return result(receipt, mine);
    }
    try {
      guard.current();
      const missing: StartCanvasReceiptPick[] = [];
      for (const p of mine) {
        if (hasNode(room.doc, p.nodeId)) { p.state = "placed"; delete p.reason; }
        else missing.push(p);
      }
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
          p.state = "unconfirmed";
          p.reason = "written; the server has not confirmed it yet";
          written.push(p);
        } catch {
          setFailed(p, "the item could not be placed");
        }
      }
      if (written.length) {
        try {
          await waitForAck(room, guard, "startCanvas");
          for (const p of written) { p.state = "placed"; delete p.reason; }
        } catch (e) {
          const m = messageOf(e);
          if (/closed before acknowledgement/.test(m)) for (const p of written) p.reason = "the canvas connection closed before the server confirmed it; retry with the receipt";
          else if (/did not confirm/.test(m)) for (const p of written) p.reason = "the server did not confirm it in time; retry with the receipt";
          else throw e;
        }
      }
      samePage(guard);
      return result(receipt, mine);
    } finally {
      room.close();
    }
  } catch (e) {
    if (e instanceof StartCanvasError) throw e;
    throw fail(messageOf(e));
  } finally {
    guard.dispose();
  }
}

async function registerCanvas(guard: CanvasCallGuard, id: string, title: string): Promise<void> {
  const response = await fetch(canvasApiPath(guard.workspaceId, guard.mode), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, title }), signal: guard.abort.signal,
  });
  if (!response.ok) throw new Error("The canvas could not be registered");
}

type Loaded = { input: Omit<PlaceItemInput, "x" | "y"> } | { reason: string };

async function loadItems(work: StartCanvasReceiptPick[], guard: CanvasCallGuard): Promise<Map<StartCanvasReceiptPick, Loaded>> {
  const out = new Map<StartCanvasReceiptPick, Loaded>();
  const fetched = new Map<string, StashItem | null | Error>();
  await Promise.all([...new Set(work.map((p) => p.itemId))].map(async (id) => {
    try { fetched.set(id, await withTimeout(fetchItem(id, guard.abort.signal), guard.left(), "the item did not load in time")); }
    catch (e) { fetched.set(id, e instanceof Error ? e : new Error("the item did not load")); }
  }));
  for (const p of work) {
    const item = fetched.get(p.itemId);
    if (item === undefined) continue;
    if (item instanceof Error) out.set(p, { reason: /in time/.test(item.message) ? "the item did not load in time" : "the item could not be loaded" });
    else if (!item) out.set(p, { reason: "the item was not found" });
    else out.set(p, inputFor(item, p.part));
  }
  return out;
}

function inputFor(item: StashItem, part: string | null): Loaded {
  const summary = summaryFromItem(item);
  if (!part) return { input: { itemId: summary.id, itemKind: summary.kind, cache: cacheFromSummary(summary) } };
  if (!resolvePart(item, part)) return { reason: `the item has no part ${part}` };
  const size = partSize(part), title = `${summary.title} · ${part}`;
  return {
    input: {
      itemId: summary.id, itemKind: summary.kind, part, width: size.width, height: size.height, name: title,
      cache: { ...cacheFromSummary(summary), title, cover: null, width: size.width, height: size.height },
    },
  };
}

function newGrid(doc: Y.Doc, receipt: StartCanvasReceipt): NonNullable<StartCanvasReceipt["grid"]> {
  const columns = Math.min(COLUMNS_MAX, Math.max(1, Math.ceil(Math.sqrt(receipt.picks.length))));
  const nodes = topLevel(doc);
  if (!nodes.length) return { left: 0, top: 0, columns };
  let left = Infinity, bottom = -Infinity;
  for (const n of nodes) {
    const w = n.width * ((n as { scaleX?: number }).scaleX || 1), h = n.height * ((n as { scaleY?: number }).scaleY || 1);
    const a = (((n as { angle?: number }).angle ?? 0) * Math.PI) / 180;
    const hw = Math.abs((w / 2) * Math.cos(a)) + Math.abs((h / 2) * Math.sin(a));
    const hh = Math.abs((w / 2) * Math.sin(a)) + Math.abs((h / 2) * Math.cos(a));
    left = Math.min(left, n.left - hw);
    bottom = Math.max(bottom, n.top + hh);
  }
  return { left, top: bottom + PLACEMENT_GAP * 4, columns };
}

function result(receipt: StartCanvasReceipt, mine: StartCanvasReceiptPick[]): StartCanvasResult {
  return {
    canvasId: receipt.canvasId, url: canvasPath(receipt.canvasId),
    placed: mine.filter((p) => p.state === "placed").map((p) => p.itemId),
    failed: mine.filter((p) => p.state !== "placed").map((p) => ({ itemId: p.itemId, reason: p.reason ?? "not placed" })),
    receipt,
  };
}

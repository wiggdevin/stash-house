"use client";
/**
 * startCanvasWithPicks / addPicksToCanvas: put a chat's picks on a canvas from anywhere in the app, with no canvas
 * mounted. startCanvasWithPicks registers ONE new canvas (POST canvases, the same route as CanvasList); both join ONE
 * granted sync room (canvas-room.ts, shared with placeOnCanvas), place the picks row-major in a grid in the order
 * given, wait until the server has the writes, and disconnect.
 *
 * Retry: the returned receipt (plain JSON) goes back in. Each pick gets its node id and grid slot when it first enters
 * the receipt, before any write (`slotNodeId(operationId, pick)`), and is placed with placeItemOnce: any number of
 * retries, or two tabs retrying the same receipt at once, converge on one node per pick. Every pick, "placed" ones too,
 * is checked against the synced canvas and placed again when its node is absent. The receipt names its workspace and
 * mode; a receipt from another workspace is refused before any request. Picks that fail are reported in `failed`; the
 * call rejects only when the canvas could not be registered, the room refused it, or the page left the workspace.
 * Every rejection after the canvas id exists is a StartCanvasError that carries the receipt.
 */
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

/** At most this many picks per call; more are refused before any write. */
export const START_CANVAS_PICKS_MAX = 40;
/** Grid cell (world units): the largest card edge plus the placement gap, so neighbouring cards never touch. */
const CELL = CARD_MAX_EDGE + PLACEMENT_GAP;
const COLUMNS_MAX = 5;
const PART_RE = /^[A-Za-z][A-Za-z0-9-]*(\[\d+\])?$/;

export interface CanvasPick {
  itemId: string;
  /** A part of the item ("palette", "assets[2]", "typefaces[0]", "prompt"); null or absent = the whole item. */
  part?: string | null;
}

/** One pick in the receipt. Its slot and node id are fixed when it enters the receipt, before any write. */
export interface StartCanvasReceiptPick {
  itemId: string;
  part: string | null;
  /** Grid slot (row-major index), reserved in input order. */
  slot: number;
  /** The node this pick writes (stable: every retry and tab writes the same id). */
  nodeId: string;
  /** placed = the server confirmed it; unconfirmed = written, acknowledgement lost; failed = not written (see reason). */
  state: "placed" | "unconfirmed" | "failed";
  reason?: string;
}

/** JSON-serialisable state of one start or add, to pass back on a retry or a later add. */
export interface StartCanvasReceipt {
  version: 2;
  /** Random per receipt; with each pick it gives the pick's stable node id. */
  operationId: string;
  /** The workspace and mode the receipt was made in; a retry from another one is refused. */
  workspaceId: string;
  mode: "open" | "google";
  canvasId: string;
  title: string;
  /** true once the canvas is registered (startCanvasWithPicks) or for a canvas that already existed (addPicksToCanvas). */
  registered: boolean;
  /** Top-left of slot 0 and the column count; null until the first pick is written. */
  grid: { left: number; top: number; columns: number } | null;
  picks: StartCanvasReceiptPick[];
}

export interface StartCanvasResult {
  canvasId: string;
  /** "/canvas/<canvasId>" (workspace-scoped links add their own prefix). */
  url: string;
  /** Item ids of this call's picks that are on the canvas, in pick order. */
  placed: string[];
  failed: { itemId: string; reason: string }[];
  receipt: StartCanvasReceipt;
}

export interface StartCanvasOptions {
  /** One deadline for the whole call (registration, item fetches, sync, acknowledged writes). Default 20000. */
  timeoutMs?: number;
  /** Legacy/test sync URL override, as for placeOnCanvas. */
  syncUrl?: string;
}

/** A rejection after the canvas id exists. Pass `receipt` back to retry without a second canvas or copy. */
export class StartCanvasError extends Error {
  constructor(
    message: string,
    readonly receipt: StartCanvasReceipt,
  ) {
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
  picks: z
    .array(
      z.strictObject({
        itemId: z.string().min(1).max(200),
        part: z.string().regex(PART_RE).max(100).nullable(),
        slot: z.number().int().min(0).max(10_000),
        nodeId: z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/),
        state: z.enum(["placed", "unconfirmed", "failed"]),
        reason: z.string().max(300).optional(),
      }),
    )
    .max(10_000),
});
const PicksSchema = z
  .array(z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().regex(PART_RE).max(100).nullable().optional() }))
  .min(1);

/** Register one new canvas titled `title` and place `picks` on it in a grid, in order. */
export async function startCanvasWithPicks(
  input: { title: string; picks: CanvasPick[]; receipt?: StartCanvasReceipt },
  opts: StartCanvasOptions = {},
): Promise<StartCanvasResult> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 200) throw new Error("A canvas title needs 1 to 200 characters");
  const picks = checkPicks(input.picks);
  const receipt: StartCanvasReceipt = input.receipt ? checkReceipt(input.receipt) : newReceipt(crypto.randomUUID(), title, false);
  return run(receipt, picks, opts, true);
}

/** Place `picks` on an existing canvas, below what is there (or continuing the receipt's grid). Same receipt rules. */
export async function addPicksToCanvas(
  canvasId: string,
  picks: CanvasPick[],
  receipt?: StartCanvasReceipt,
  opts: StartCanvasOptions = {},
): Promise<StartCanvasResult> {
  if (!CANVAS_ID_RE.test(canvasId)) throw new Error("bad canvas id");
  const list = checkPicks(picks);
  const r: StartCanvasReceipt = receipt ? checkReceipt(receipt) : newReceipt(canvasId, "", true);
  if (r.canvasId !== canvasId) throw new Error("The receipt belongs to another canvas");
  if (!r.registered) throw new Error("The receipt's canvas was never registered; retry startCanvasWithPicks with it");
  return run(r, list, opts, false);
}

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
  const seen = new Set<string>();
  const out: { itemId: string; part: string | null }[] = [];
  for (const p of parsed.data) {
    const part = p.part ?? null;
    const key = pickKey(p.itemId, part);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ itemId: p.itemId, part });
  }
  return out;
}

function checkReceipt(receipt: unknown): StartCanvasReceipt {
  const parsed = ReceiptSchema.safeParse(receipt);
  if (!parsed.success) throw new Error("The canvas receipt is not valid");
  // A copy: the caller's object is never changed.
  return structuredClone(parsed.data) as StartCanvasReceipt;
}

const pickKey = (itemId: string, part: string | null) => `${itemId}\u0000${part ?? ""}`;

async function run(
  receipt: StartCanvasReceipt,
  picks: { itemId: string; part: string | null }[],
  opts: StartCanvasOptions,
  register: boolean,
): Promise<StartCanvasResult> {
  const url = syncUrl(opts.syncUrl);
  if (!url) throw new Error("Canvas sync is not available on this page origin");
  const page = pageWorkspace();
  if (page.workspaceId !== receipt.workspaceId || page.mode !== receipt.mode) {
    throw new Error("The canvas receipt belongs to another workspace; start again from this one");
  }
  const canvasId = receipt.canvasId;
  // Merge this call's picks into the receipt (one entry per item and part). A new entry gets its slot and node id now,
  // in input order and before any write, so a pick that fails keeps its place for the retry.
  const byKey = new Map(receipt.picks.map((p) => [pickKey(p.itemId, p.part), p]));
  const mine: StartCanvasReceiptPick[] = [];
  for (const p of picks) {
    const key = pickKey(p.itemId, p.part);
    let entry = byKey.get(key);
    if (!entry) {
      entry = { itemId: p.itemId, part: p.part, slot: nextSlot(receipt), nodeId: slotNodeId(receipt.operationId, key), state: "failed", reason: "not placed yet" };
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
      // Nothing can be checked: picks the server confirmed earlier stay placed, the rest fail.
      for (const p of mine) if (p.state !== "placed") setFailed(p, "the canvas sync server did not answer");
      samePage(guard);
      return result(receipt, mine);
    }
    try {
      guard.current();
      // Every pick is checked against the synced canvas, "placed" ones too: a node that is there is placed, a node that
      // is absent (never written, or removed since) is placed again under the same id.
      const missing: StartCanvasReceiptPick[] = [];
      for (const p of mine) {
        if (hasNode(room.doc, p.nodeId)) {
          p.state = "placed";
          delete p.reason;
        } else missing.push(p);
      }
      const items = await loadItems(missing, guard);
      guard.current();
      const written: StartCanvasReceiptPick[] = [];
      for (const p of missing) {
        const loaded = items.get(p);
        if (!loaded || "reason" in loaded) {
          setFailed(p, loaded?.reason ?? "the item did not load");
          continue;
        }
        receipt.grid ??= newGrid(room.doc, receipt);
        const centre = slotCentre(receipt.grid, p.slot);
        try {
          // Written by another tab since the check above: the same id, so still one node; wait for it like ours.
          placeItemOnce(room.doc, p.nodeId, { ...loaded.input, x: centre.x, y: centre.y }, LOCAL);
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
          for (const p of written) {
            p.state = "placed";
            delete p.reason;
          }
        } catch (e) {
          const m = messageOf(e);
          if (/closed before acknowledgement/.test(m)) for (const p of written) p.reason = "the canvas connection closed before the server confirmed it; retry with the receipt";
          else if (/did not confirm/.test(m)) for (const p of written) p.reason = "the server did not confirm it in time; retry with the receipt";
          else throw e;
        }
      }
      // The page may have left the workspace while the server confirmed: never hand out a link from the old one.
      samePage(guard);
      return result(receipt, mine);
    } finally {
      room.close();
    }
  } catch (e) {
    if (e instanceof StartCanvasError) throw e;
    // A page change (pagehide, another workspace) cancels the call: "Canvas workspace changed" or "... canceled".
    throw fail(messageOf(e));
  } finally {
    guard.dispose();
  }
}

/**
 * The page is still on the call's workspace. Used after a handled sync timeout instead of guard.current(): the timeout
 * aborts the shared guard controller (withTimeout), so guard.current() would report a workspace change that never
 * happened (audit 2026-12-15). A real page change still rejects: pagehide makes the wait reject with "canceled" first.
 */
function samePage(guard: CanvasCallGuard): void {
  if (pageWorkspace().base !== guard.base) throw new Error("Canvas workspace changed");
}

async function registerCanvas(guard: CanvasCallGuard, id: string, title: string): Promise<void> {
  const response = await fetch(canvasApiPath(guard.workspaceId, guard.mode), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, title }),
    signal: guard.abort.signal,
  });
  if (!response.ok) throw new Error("The canvas could not be registered");
}

type Loaded = { input: Omit<PlaceItemInput, "x" | "y"> } | { reason: string };

/** Fetch every pick's item in parallel under the call's deadline; a part must exist in its item. */
async function loadItems(work: StartCanvasReceiptPick[], guard: CanvasCallGuard): Promise<Map<StartCanvasReceiptPick, Loaded>> {
  const out = new Map<StartCanvasReceiptPick, Loaded>();
  const ids = [...new Set(work.map((p) => p.itemId))];
  const fetched = new Map<string, StashItem | null | Error>();
  await Promise.all(
    ids.map(async (id) => {
      try {
        fetched.set(id, await withTimeout(fetchItem(id, guard.abort.signal), guard.left(), "the item did not load in time"));
      } catch (e) {
        fetched.set(id, e instanceof Error ? e : new Error("the item did not load"));
      }
    }),
  );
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
  const size = partSize(part);
  const cache = cacheFromSummary(summary);
  return {
    input: {
      itemId: summary.id,
      itemKind: summary.kind,
      part,
      width: size.width,
      height: size.height,
      name: `${summary.title} · ${part}`,
      cache: { ...cache, title: `${summary.title} · ${part}`, cover: null, width: size.width, height: size.height },
    },
  };
}

/** The grid for the first write: slot 0 at the origin of an empty canvas, else below everything on it. */
function newGrid(doc: Y.Doc, receipt: StartCanvasReceipt): NonNullable<StartCanvasReceipt["grid"]> {
  const columns = Math.min(COLUMNS_MAX, Math.max(1, Math.ceil(Math.sqrt(receipt.picks.length))));
  const r = canvasBounds(doc);
  return r ? { left: r.left, top: r.bottom + PLACEMENT_GAP * 4, columns } : { left: 0, top: 0, columns };
}

/** World bounds of every node and section, rotation included (a rotated node reaches past its unrotated box). */
export function canvasBounds(doc: Y.Doc): { left: number; top: number; right: number; bottom: number } | null {
  const nodes = topLevel(doc);
  if (!nodes.length) return null;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const n of nodes) {
    const w = n.width * ((n as { scaleX?: number }).scaleX || 1);
    const h = n.height * ((n as { scaleY?: number }).scaleY || 1);
    const a = (((n as { angle?: number }).angle ?? 0) * Math.PI) / 180;
    const hw = Math.abs((w / 2) * Math.cos(a)) + Math.abs((h / 2) * Math.sin(a));
    const hh = Math.abs((w / 2) * Math.sin(a)) + Math.abs((h / 2) * Math.cos(a));
    left = Math.min(left, n.left - hw);
    right = Math.max(right, n.left + hw);
    top = Math.min(top, n.top - hh);
    bottom = Math.max(bottom, n.top + hh);
  }
  return { left, top, right, bottom };
}

const nextSlot = (receipt: StartCanvasReceipt) => receipt.picks.reduce((m, p) => Math.max(m, p.slot + 1), 0);

function slotCentre(grid: NonNullable<StartCanvasReceipt["grid"]>, slot: number): { x: number; y: number } {
  const col = slot % grid.columns;
  const row = Math.floor(slot / grid.columns);
  return { x: grid.left + col * CELL + CELL / 2, y: grid.top + row * CELL + CELL / 2 };
}

function setFailed(p: StartCanvasReceiptPick, reason: string) {
  // Its node id stays: a later retry still finds that node (or writes it) under the same id.
  p.state = "failed";
  p.reason = reason;
}

function result(receipt: StartCanvasReceipt, mine: StartCanvasReceiptPick[]): StartCanvasResult {
  return {
    canvasId: receipt.canvasId,
    url: canvasPath(receipt.canvasId),
    placed: mine.filter((p) => p.state === "placed").map((p) => p.itemId),
    failed: mine.filter((p) => p.state !== "placed").map((p) => ({ itemId: p.itemId, reason: p.reason ?? "not placed" })),
    receipt,
  };
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

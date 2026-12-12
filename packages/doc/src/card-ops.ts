/**
 * Canvas card ops (W3 cards slice 1): note and checklist cards. Same rules as ops.ts: one transaction per op with a
 * checked origin, every write checked with CanvasCardNodeSchema first so a write the sync gate would refuse throws
 * here instead. Agent origins stamp `createdBy`. A locked card refuses every edit.
 *
 * Checklist rows are keys `row_<rowId>`, each a shared map with its own `text`, `done` and `order` keys (see
 * packages/schema/src/canvas-card.ts): a tick and a text edit on the same row, and a new row beside them, all survive a
 * merge, and each person's undo takes back only their own key. Removing a row deletes its map, so a delete wins over a
 * concurrent edit to that row on every peer. People and agents add up to CARD_LIMITS.rows (100); a stored card may hold
 * more (two peers adding at the limit at once), and every row still edits.
 */
import * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  CANVAS_CARD_NODE_TYPE,
  CARD_LIMITS,
  CARD_ROW_ORDER_MAX,
  CanvasCardNodeSchema,
  CardRowIdSchema,
  cardRowKey,
  cardRows,
  type CanvasCardNode,
  type CardKind,
  type CardRow,
} from "@stash/schema";
import { anchor } from "./agent-ops.ts";
import { uuidv7 } from "./ids.ts";
import { cardRowMap, docInternals, findFreeCentre, nextOrderIndex, root, PLACEMENT_GAP, type OpOrigin } from "./ops.ts";

const { tx, patch, get, put, values, touch } = docInternals;

/** The browser's offline cache keeps a canvas state up to this many base64 characters (useCanvasDoc). */
export const OFFLINE_CACHE_MAX_CHARS = 2_000_000;
/**
 * Outside agents (Connect pairings and companion jobs) write cards only while the encoded canvas is at most this many
 * bytes: half of what the offline cache holds (base64 is 4 chars per 3 bytes). One card write adds at most about 200 KB,
 * so the canvas stays well inside the cache however many pairings write to it.
 */
export const OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES = Math.floor((OFFLINE_CACHE_MAX_CHARS * 3) / 4 / 2);

/** Default card sizes in world units. */
export const CARD_SIZE: Record<CardKind, { width: number; height: number }> = {
  note: { width: 280, height: 200 },
  checklist: { width: 280, height: 260 },
};

export interface AddCardInput {
  cardKind: CardKind;
  title?: string;
  /** Note only. */
  body?: string;
  /** Checklist only, in order. */
  rows?: Array<{ text: string; done?: boolean }>;
  /** Wanted centre in world units. Without both, the card goes to a free spot near the middle of the canvas. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  parentId?: string | null;
}

export type CardView = CanvasCardNode & { rows: Array<CardRow & { id: string }> };

const isCard = (n: unknown): n is CanvasCardNode => (n as { type?: unknown } | undefined)?.type === CANVAS_CARD_NODE_TYPE;

/** Every card, back to front. */
export function listCards(doc: Y.Doc): CanvasCardNode[] {
  return values<CanvasCardNode>(doc, "artboards")
    .filter(isCard)
    .sort((a, b) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : a.id < b.id ? -1 : 1));
}

export function getCard(doc: Y.Doc, id: string): CanvasCardNode | null {
  const n = get<CanvasCardNode>(doc, "artboards", id);
  return isCard(n) ? n : null;
}

/** A card with its rows as an ordered list (what the agent and the layer list read). */
export function cardView(card: CanvasCardNode): CardView {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(card)) if (!k.startsWith("row_")) rest[k] = v;
  return { ...(rest as CanvasCardNode), rows: cardRows(card) };
}

function editable(doc: Y.Doc, id: string): CanvasCardNode {
  const c = getCard(doc, id);
  if (!c) throw new Error(`card ${id} not found`);
  if (c.locked) throw new Error(`card ${id} is locked`);
  return c;
}

/** Check the card as it will be after `fields` (undefined deletes a key). */
function checked(card: CanvasCardNode, fields: Record<string, unknown>): void {
  const next: Record<string, unknown> = { ...card };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  CanvasCardNodeSchema.parse(next);
}

/** The shared map of one row, or undefined. */
function rowMap(doc: Y.Doc, id: string, rowId: string): Y.Map<unknown> | undefined {
  const v = (root(doc, "artboards").get(id) as Y.Map<unknown> | undefined)?.get(cardRowKey(rowId));
  return v instanceof Y.Map ? v : undefined;
}

/**
 * The order key for a new last row. When it would pass CARD_ROW_ORDER_MAX (or the last key is one the generator
 * cannot extend), every row's order key is rewritten short and evenly spaced first, in the caller's transaction.
 */
function appendOrder(doc: Y.Doc, card: CanvasCardNode): string {
  const rows = cardRows(card);
  try {
    const next = generateKeyBetween(rows.at(-1)?.order ?? null, null);
    if (next.length <= CARD_ROW_ORDER_MAX) return next;
  } catch {
    // Rebalanced below.
  }
  const keys = generateNKeysBetween(null, null, rows.length + 1);
  rows.forEach((r, i) => rowMap(doc, card.id, r.id)?.set("order", keys[i]!));
  return keys[rows.length]!;
}

/** Add a note or checklist card. Returns its id. */
export function addCard(doc: Y.Doc, input: AddCardInput, origin: OpOrigin): string {
  const size = CARD_SIZE[input.cardKind];
  if (!size) throw new Error(`addCard: unknown card kind ${String(input.cardKind)}`);
  const width = input.width ?? size.width,
    height = input.height ?? size.height;
  const parentId = input.parentId ?? null;
  if (parentId !== null && !root(doc, "sections").has(parentId)) throw new Error(`addCard: parent ${parentId} is not a section`);
  if (input.cardKind === "note" && input.rows?.length) throw new Error("addCard: a note has no rows");
  if (input.cardKind === "checklist" && input.body !== undefined) throw new Error("addCard: a checklist has no body");
  if ((input.rows?.length ?? 0) > CARD_LIMITS.rows) throw new Error(`addCard: a checklist holds at most ${CARD_LIMITS.rows} rows`);
  return tx(doc, origin, () => {
    const at =
      input.x !== undefined && input.y !== undefined
        ? { x: input.x, y: input.y }
        : findFreeCentre(doc, { near: { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y }, width, height, gap: PLACEMENT_GAP });
    const node: Record<string, unknown> = {
      id: uuidv7(),
      type: CANVAS_CARD_NODE_TYPE,
      name: input.cardKind === "note" ? "Note" : "Checklist",
      orderIndex: nextOrderIndex(doc),
      parentId,
      // left/top are the node centre, as for every top-level node (obstacles, the canvas host).
      left: at.x,
      top: at.y,
      width,
      height,
      scaleX: 1,
      scaleY: 1,
      angle: 0,
      visible: true,
      locked: false,
      cardKind: input.cardKind,
      title: input.title ?? "",
      ...(input.cardKind === "note" ? { body: input.body ?? "" } : {}),
      ...(origin.startsWith("agent:") ? { createdBy: origin } : {}),
    };
    let order: string | null = null;
    for (const r of input.rows ?? []) {
      order = generateKeyBetween(order, null);
      node[cardRowKey(uuidv7())] = { text: r.text, done: r.done === true, order };
    }
    const card = CanvasCardNodeSchema.parse(node);
    put(doc, "artboards", card as unknown as { id: string });
    touch(doc);
    return card.id;
  });
}

/** Change a card's title and, on a note, its body. Returns false when nothing changed. */
export function setCardFields(doc: Y.Doc, id: string, fields: { title?: string; body?: string }, origin: OpOrigin): boolean {
  return tx(doc, origin, () => {
    const c = editable(doc, id);
    const next: Record<string, unknown> = {};
    if (fields.title !== undefined && fields.title !== c.title) next.title = fields.title;
    if (fields.body !== undefined) {
      if (c.cardKind !== "note") throw new Error(`card ${id} is a ${c.cardKind}; only a note has a body`);
      if (fields.body !== c.body) next.body = fields.body;
    }
    if (!Object.keys(next).length) return false;
    checked(c, next);
    patch(doc, "artboards", id, next);
    touch(doc);
    return true;
  });
}

/** Add a row at the end of a checklist. Returns the row id. */
export function addCardRow(doc: Y.Doc, id: string, row: { text: string; done?: boolean }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    const c = editable(doc, id);
    if (c.cardKind !== "checklist") throw new Error(`card ${id} is a ${c.cardKind}; only a checklist has rows`);
    if (cardRows(c).length >= CARD_LIMITS.rows) throw new Error(`card ${id} already has ${CARD_LIMITS.rows} rows`);
    const rowId = uuidv7();
    const value: CardRow = { text: row.text, done: row.done === true, order: "a0" };
    checked(c, { [cardRowKey(rowId)]: value });
    value.order = appendOrder(doc, c);
    patch(doc, "artboards", id, { [cardRowKey(rowId)]: cardRowMap(value) });
    touch(doc);
    return rowId;
  });
}

/** Change one row's text or tick. Returns false when nothing changed. */
export function setCardRow(doc: Y.Doc, id: string, rowId: string, fields: { text?: string; done?: boolean }, origin: OpOrigin): boolean {
  CardRowIdSchema.parse(rowId);
  return tx(doc, origin, () => {
    const c = editable(doc, id);
    const key = cardRowKey(rowId);
    const was = (c as Record<string, unknown>)[key] as CardRow | undefined;
    if (!was) throw new Error(`card ${id} has no row ${rowId}`);
    const row: CardRow = { text: fields.text ?? was.text, done: fields.done ?? was.done, order: was.order };
    if (row.text === was.text && row.done === was.done) return false;
    checked(c, { [key]: row });
    const m = rowMap(doc, id, rowId);
    if (!m) throw new Error(`card ${id}: row ${rowId} is not a shared map`);
    // Only the keys that change: a peer's concurrent write to the other key survives.
    if (row.text !== was.text) m.set("text", row.text);
    if (row.done !== was.done) m.set("done", row.done);
    touch(doc);
    return true;
  });
}

/** Remove one row. Returns false when the row is already gone. */
export function removeCardRow(doc: Y.Doc, id: string, rowId: string, origin: OpOrigin): boolean {
  CardRowIdSchema.parse(rowId);
  return tx(doc, origin, () => {
    const c = editable(doc, id);
    const key = cardRowKey(rowId);
    if (!(key in c)) return false;
    patch(doc, "artboards", id, { [key]: undefined });
    touch(doc);
    return true;
  });
}

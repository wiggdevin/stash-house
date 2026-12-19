import * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import {
  CANVAS_CARD_NODE_TYPE, CARD_LIMITS, CARD_ROW_ORDER_MAX, CanvasCardNodeSchema, CardRowIdSchema,
  cardRowKey, cardRows, type CanvasCardNode, type CardKind, type CardRow,
} from "@stash/schema";
import { anchor } from "./agent-ops.ts";
import { uuidv7 } from "./ids.ts";
import { cardRowMap, docInternals, findFreeCentre, PLACEMENT_GAP, root, type OpOrigin } from "./ops.ts";

const { tx, patch, get, put, touch, listByType, basePlaced } = docInternals;
export const OFFLINE_CACHE_MAX_CHARS = 2_000_000;
export const OUTSIDE_AGENT_CARD_CANVAS_MAX_BYTES = Math.floor((OFFLINE_CACHE_MAX_CHARS * 3) / 4 / 2);
export const CARD_SIZE: Record<CardKind, { width: number; height: number }> = {
  note: { width: 280, height: 200 },
  checklist: { width: 280, height: 260 },
};
export interface AddCardInput {
  cardKind: CardKind; title?: string; body?: string; rows?: Array<{ text: string; done?: boolean }>;
  x?: number; y?: number; width?: number; height?: number; parentId?: string | null;
}
export type CardView = CanvasCardNode & { rows: Array<CardRow & { id: string }> };
const isCard = (n: unknown): n is CanvasCardNode => (n as { type?: unknown } | undefined)?.type === CANVAS_CARD_NODE_TYPE;
export const listCards = (doc: Y.Doc): CanvasCardNode[] => listByType<CanvasCardNode>(doc, CANVAS_CARD_NODE_TYPE);
export const getCard = (doc: Y.Doc, id: string): CanvasCardNode | null => {
  const n = get<CanvasCardNode>(doc, "artboards", id);
  return isCard(n) ? n : null;
};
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
function checked(card: CanvasCardNode, fields: Record<string, unknown>): void {
  const next: Record<string, unknown> = { ...card };
  for (const [k, v] of Object.entries(fields)) { if (v === undefined) delete next[k]; else next[k] = v; }
  CanvasCardNodeSchema.parse(next);
}
function rowMap(doc: Y.Doc, id: string, rowId: string): Y.Map<unknown> | undefined {
  const v = (root(doc, "artboards").get(id) as Y.Map<unknown> | undefined)?.get(cardRowKey(rowId));
  return v instanceof Y.Map ? v : undefined;
}
function appendOrder(doc: Y.Doc, card: CanvasCardNode): string {
  const rows = cardRows(card);
  try {
    const next = generateKeyBetween(rows.at(-1)?.order ?? null, null);
    if (next.length <= CARD_ROW_ORDER_MAX) return next;
  } catch { /* rebalance below */ }
  const keys = generateNKeysBetween(null, null, rows.length + 1);
  rows.forEach((r, i) => rowMap(doc, card.id, r.id)?.set("order", keys[i]!));
  return keys[rows.length]!;
}
export function addCard(doc: Y.Doc, input: AddCardInput, origin: OpOrigin): string {
  const size = CARD_SIZE[input.cardKind];
  if (!size) throw new Error(`addCard: unknown card kind ${String(input.cardKind)}`);
  const width = input.width ?? size.width, height = input.height ?? size.height, parentId = input.parentId ?? null;
  if (parentId !== null && !root(doc, "sections").has(parentId)) throw new Error(`addCard: parent ${parentId} is not a section`);
  if (input.cardKind === "note" && input.rows?.length) throw new Error("addCard: a note has no rows");
  if (input.cardKind === "checklist" && input.body !== undefined) throw new Error("addCard: a checklist has no body");
  if ((input.rows?.length ?? 0) > CARD_LIMITS.rows) throw new Error(`addCard: a checklist holds at most ${CARD_LIMITS.rows} rows`);
  return tx(doc, origin, () => {
    const at = input.x !== undefined && input.y !== undefined
      ? { x: input.x, y: input.y }
      : findFreeCentre(doc, { near: { x: input.x ?? anchor(doc).x, y: input.y ?? anchor(doc).y }, width, height, gap: PLACEMENT_GAP });
    const node: Record<string, unknown> = {
      ...basePlaced(doc, { name: input.cardKind === "note" ? "Note" : "Checklist", parentId, left: at.x, top: at.y, width, height }),
      type: CANVAS_CARD_NODE_TYPE, cardKind: input.cardKind, title: input.title ?? "",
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
export function setCardFields(doc: Y.Doc, id: string, fields: { title?: string; body?: string }, origin: OpOrigin): boolean {
  return tx(doc, origin, () => {
    const c = editable(doc, id), next: Record<string, unknown> = {};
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
export function addCardRow(doc: Y.Doc, id: string, row: { text: string; done?: boolean }, origin: OpOrigin): string {
  return tx(doc, origin, () => {
    const c = editable(doc, id);
    if (c.cardKind !== "checklist") throw new Error(`card ${id} is a ${c.cardKind}; only a checklist has rows`);
    if (cardRows(c).length >= CARD_LIMITS.rows) throw new Error(`card ${id} already has ${CARD_LIMITS.rows} rows`);
    const rowId = uuidv7(), value: CardRow = { text: row.text, done: row.done === true, order: "a0" };
    checked(c, { [cardRowKey(rowId)]: value });
    value.order = appendOrder(doc, c);
    patch(doc, "artboards", id, { [cardRowKey(rowId)]: cardRowMap(value) });
    touch(doc);
    return rowId;
  });
}
export function setCardRow(doc: Y.Doc, id: string, rowId: string, fields: { text?: string; done?: boolean }, origin: OpOrigin): boolean {
  CardRowIdSchema.parse(rowId);
  return tx(doc, origin, () => {
    const c = editable(doc, id), key = cardRowKey(rowId);
    const was = (c as Record<string, unknown>)[key] as CardRow | undefined;
    if (!was) throw new Error(`card ${id} has no row ${rowId}`);
    const row: CardRow = { text: fields.text ?? was.text, done: fields.done ?? was.done, order: was.order };
    if (row.text === was.text && row.done === was.done) return false;
    checked(c, { [key]: row });
    const m = rowMap(doc, id, rowId);
    if (!m) throw new Error(`card ${id}: row ${rowId} is not a shared map`);
    if (row.text !== was.text) m.set("text", row.text);
    if (row.done !== was.done) m.set("done", row.done);
    touch(doc);
    return true;
  });
}
export function removeCardRow(doc: Y.Doc, id: string, rowId: string, origin: OpOrigin): boolean {
  CardRowIdSchema.parse(rowId);
  return tx(doc, origin, () => {
    const c = editable(doc, id), key = cardRowKey(rowId);
    if (!(key in c)) return false;
    patch(doc, "artboards", id, { [key]: undefined });
    touch(doc);
    return true;
  });
}

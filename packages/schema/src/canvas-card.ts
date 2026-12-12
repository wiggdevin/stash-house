import { z } from "zod";
import { PLACED_FIELDS } from "./maker/nodes";

/**
 * A card on the canvas (W3 cards slice 1): a note (title and body) or a checklist (title and rows).
 *
 * Like a live panel it is a top-level node in `artboards`, not an item and not a maker node; its parent is null or a
 * section (checked in @stash/doc validate). Each checklist row is its own key `row_<rowId>` holding a shared map
 * (Y.Map) with separate `text`, `done` and `order` keys, so one peer ticking a row, another editing its text and a
 * third adding a row all survive a merge; deleting the row deletes its map (@stash/doc card-ops). This schema reads
 * the card's JSON, where a row is `{text, done, order}`. `order` is a fractional-index key; ties sort by row id.
 *
 * Strict: an undeclared key is refused, apart from the `row_<id>` keys checked below.
 */
export const CANVAS_CARD_NODE_TYPE = "canvas-card" as const;
export const CARD_KINDS = ["note", "checklist"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/** `rows` is what people, the doc ops and the agent may add up to. */
export const CARD_LIMITS = { title: 200, body: 10_000, rows: 100, rowText: 500 } as const;
/**
 * What a stored card may hold: two peers adding at the 100-row limit at once merge past it, and the sync server must
 * not refuse that merge (it would refuse the whole batch, unrelated edits included). Adding stays off above 100.
 */
export const CARD_ROWS_STORED_MAX = 200;
/** Longest row order key; Add row rewrites the card's keys short when the next one would be longer. */
export const CARD_ROW_ORDER_MAX = 200;
export const CARD_ROW_PREFIX = "row_" as const;
export const CardRowIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "row id: 1-40 of A-Z a-z 0-9 _ -");
const ROW_KEY_RE = /^row_[A-Za-z0-9_-]{1,40}$/;

export const CardRowSchema = z.strictObject({
  text: z.string().max(CARD_LIMITS.rowText),
  done: z.boolean(),
  order: z.string().min(1).max(CARD_ROW_ORDER_MAX),
});
export type CardRow = z.infer<typeof CardRowSchema>;

const CARD_NODE_SHAPE_KEYS: Record<string, true> = Object.fromEntries(
  [...Object.keys(PLACED_FIELDS), "type", "parentId", "cardKind", "title", "body"].map((k) => [k, true]),
);

const CardFieldsSchema = z.object({
  ...PLACED_FIELDS,
  type: z.literal(CANVAS_CARD_NODE_TYPE),
  parentId: z.string().min(1).max(100).nullable(),
  cardKind: z.enum(CARD_KINDS),
  title: z.string().max(CARD_LIMITS.title),
  body: z.string().max(CARD_LIMITS.body).optional(),
});

const CardWithRowsSchema = CardFieldsSchema.catchall(CardRowSchema)
  .superRefine((v, ctx) => {
    let rows = 0;
    for (const k of Object.keys(v)) {
      // Own keys only: `in` would also pass names inherited from Object.prototype ("constructor").
      if (Object.hasOwn(CARD_NODE_SHAPE_KEYS, k)) continue;
      if (!ROW_KEY_RE.test(k)) {
        ctx.addIssue({ code: "custom", path: [k], message: "unknown key" });
        continue;
      }
      rows++;
    }
    if (rows > 0 && v.cardKind !== "checklist") ctx.addIssue({ code: "custom", path: ["cardKind"], message: "only a checklist has rows" });
    if (rows > CARD_ROWS_STORED_MAX) ctx.addIssue({ code: "custom", path: ["(root)"], message: `more than ${CARD_ROWS_STORED_MAX} rows` });
    if (v.body !== undefined && v.cardKind !== "note") ctx.addIssue({ code: "custom", path: ["body"], message: "only a note has a body" });
  });

// Zod omits __proto__ when parsing object keys, before the row check can see it.
export const CanvasCardNodeSchema = z.preprocess((value, ctx) => {
  if (value !== null && typeof value === "object" && Object.hasOwn(value, "__proto__")) {
    ctx.addIssue({ code: "custom", path: ["__proto__"], message: "unknown key" });
    return z.NEVER;
  }
  return value;
}, CardWithRowsSchema);

/** A card's named fields. Its rows are the `row_<id>` keys beside them: read them with cardRows(). */
export type CanvasCardNode = z.infer<typeof CardFieldsSchema>;

/** A card's rows, in order (order key, then row id). */
export function cardRows(card: object): Array<CardRow & { id: string }> {
  const out: Array<CardRow & { id: string }> = [];
  for (const [k, v] of Object.entries(card)) {
    if (!ROW_KEY_RE.test(k) || v === null || typeof v !== "object") continue;
    const r = v as CardRow;
    out.push({ id: k.slice(CARD_ROW_PREFIX.length), text: String(r.text ?? ""), done: r.done === true, order: String(r.order ?? "") });
  }
  return out.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const cardRowKey = (rowId: string) => `${CARD_ROW_PREFIX}${rowId}`;
/** True for a `row_<id>` key. */
export const isCardRowKey = (k: string) => ROW_KEY_RE.test(k);

/** What a layer row or a chip calls the card: "Note · Groceries". */
export function cardLabel(card: { cardKind?: unknown; title?: unknown }): string {
  const kind = card.cardKind === "note" ? "Note" : card.cardKind === "checklist" ? "Checklist" : "Card";
  const title = typeof card.title === "string" ? card.title.trim() : "";
  return title ? `${kind} · ${title}` : kind;
}

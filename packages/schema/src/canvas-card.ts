import { z } from "zod";
import { PLACED_FIELDS } from "./maker/nodes";
import { nodeId, str } from "./maker/shared";

export const CANVAS_CARD_NODE_TYPE = "canvas-card" as const;
export const CARD_KINDS = ["note", "checklist"] as const;
export type CardKind = (typeof CARD_KINDS)[number];
export const CARD_LIMITS = { title: 200, body: 10_000, rows: 100, rowText: 500 } as const;
export const CARD_ROWS_STORED_MAX = 200;
export const CARD_ROW_ORDER_MAX = 200;
const CARD_ROW_PREFIX = "row_" as const;
export const CardRowIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "row id: 1-40 of A-Z a-z 0-9 _ -");
const ROW_KEY_RE = /^row_[A-Za-z0-9_-]{1,40}$/;

const CardRowSchema = z.strictObject({ text: str(CARD_LIMITS.rowText), done: z.boolean(), order: z.string().min(1).max(CARD_ROW_ORDER_MAX) });
export type CardRow = z.infer<typeof CardRowSchema>;

const CARD_NODE_SHAPE_KEYS: Record<string, true> = Object.fromEntries(
  [...Object.keys(PLACED_FIELDS), "type", "parentId", "cardKind", "title", "body"].map((k) => [k, true]),
);
const CardFieldsSchema = z.object({
  ...PLACED_FIELDS, type: z.literal(CANVAS_CARD_NODE_TYPE), parentId: nodeId.nullable(),
  cardKind: z.enum(CARD_KINDS), title: str(CARD_LIMITS.title), body: str(CARD_LIMITS.body).optional(),
});
const CardWithRowsSchema = CardFieldsSchema.catchall(CardRowSchema).superRefine((v, ctx) => {
  let rows = 0;
  for (const k of Object.keys(v)) {
    if (Object.hasOwn(CARD_NODE_SHAPE_KEYS, k)) continue;
    if (!ROW_KEY_RE.test(k)) { ctx.addIssue({ code: "custom", path: [k], message: "unknown key" }); continue; }
    rows++;
  }
  if (rows > 0 && v.cardKind !== "checklist") ctx.addIssue({ code: "custom", path: ["cardKind"], message: "only a checklist has rows" });
  if (rows > CARD_ROWS_STORED_MAX) ctx.addIssue({ code: "custom", path: ["(root)"], message: `more than ${CARD_ROWS_STORED_MAX} rows` });
  if (v.body !== undefined && v.cardKind !== "note") ctx.addIssue({ code: "custom", path: ["body"], message: "only a note has a body" });
});

// Reject own __proto__ before Zod omits it during object key parsing.
export const CanvasCardNodeSchema = z.preprocess((value, ctx) => {
  if (value !== null && typeof value === "object" && Object.hasOwn(value, "__proto__")) {
    ctx.addIssue({ code: "custom", path: ["__proto__"], message: "unknown key" });
    return z.NEVER;
  }
  return value;
}, CardWithRowsSchema);
export type CanvasCardNode = z.infer<typeof CardFieldsSchema>;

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
export const isCardRowKey = (k: string) => ROW_KEY_RE.test(k);
export function cardLabel(card: { cardKind?: unknown; title?: unknown }): string {
  const kind = card.cardKind === "note" ? "Note" : card.cardKind === "checklist" ? "Checklist" : "Card";
  const title = typeof card.title === "string" ? card.title.trim() : "";
  return title ? `${kind} · ${title}` : kind;
}

import { describe, expect, it } from "vitest";
import { CARD_LIMITS, CARD_ROWS_STORED_MAX, CanvasCardNodeSchema, cardLabel, cardRows } from "../src";

const base = {
  id: "c1",
  type: "canvas-card",
  name: "Note",
  orderIndex: "a0",
  parentId: null,
  left: 0,
  top: 0,
  width: 280,
  height: 200,
  scaleX: 1,
  scaleY: 1,
  angle: 0,
  visible: true,
  locked: false,
  createdBy: null,
};

describe("canvas card schema", () => {
  it("accepts a note with a body and a checklist with rows", () => {
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "Idea", body: "text" }).success).toBe(true);
    const list = { ...base, cardKind: "checklist", title: "To do", row_a: { text: "one", done: false, order: "a0" }, row_b: { text: "two", done: true, order: "a1" } };
    expect(CanvasCardNodeSchema.safeParse(list).success).toBe(true);
  });

  it("refuses an unknown key, a bad row key, a malformed row and a wrong kind", () => {
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "", extra: 1 }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "", extra: { text: "", done: false, order: "a0" } }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "checklist", title: "", "row_bad id": { text: "", done: false, order: "a0" } }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "checklist", title: "", row_a: { text: "", done: "yes", order: "a0" } }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "checklist", title: "", row_a: { text: "", done: false, order: "a0", x: 1 } }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "table", title: "" }).success).toBe(false);
  });

  it("keeps rows on checklists and bodies on notes", () => {
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "", row_a: { text: "", done: false, order: "a0" } }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "checklist", title: "", body: "x" }).success).toBe(false);
  });

  it("bounds title, body, row text and row count", () => {
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "x".repeat(CARD_LIMITS.title + 1) }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "note", title: "", body: "x".repeat(CARD_LIMITS.body + 1) }).success).toBe(false);
    expect(CanvasCardNodeSchema.safeParse({ ...base, cardKind: "checklist", title: "", row_a: { text: "x".repeat(CARD_LIMITS.rowText + 1), done: false, order: "a0" } }).success).toBe(false);
    // A stored card may hold up to 200 rows (two peers adding at the 100-row limit merge past it); 201 is refused.
    const many: Record<string, unknown> = { ...base, cardKind: "checklist", title: "" };
    for (let i = 0; i <= CARD_LIMITS.rows; i++) many[`row_r${i}`] = { text: "", done: false, order: `a${i}` };
    expect(CanvasCardNodeSchema.safeParse(many).success).toBe(true);
    for (let i = CARD_LIMITS.rows + 1; i < CARD_ROWS_STORED_MAX; i++) many[`row_r${i}`] = { text: "", done: false, order: `a${i}` };
    expect(CanvasCardNodeSchema.safeParse(many).success).toBe(true);
    many.row_last = { text: "", done: false, order: "b0" };
    expect(CanvasCardNodeSchema.safeParse(many).success).toBe(false);
  });

  it("refuses a key named after an Object.prototype member, such as constructor", () => {
    const row = { text: "x", done: false, order: "a0" };
    for (const k of ["constructor", "toString", "hasOwnProperty"]) {
      const card = JSON.parse(JSON.stringify({ ...base, cardKind: "checklist", title: "" }));
      Object.defineProperty(card, k, { value: row, enumerable: true, configurable: true, writable: true });
      expect(CanvasCardNodeSchema.safeParse(card).success, k).toBe(false);
    }
  });

  it("rejects an own __proto__ key parsed from JSON", () => {
    const raw = JSON.parse(
      JSON.stringify({
        ...base,
        cardKind: "note",
        title: "T",
        body: "B",
      }).replace(/\}$/, ',"__proto__":{"text":"x","done":false,"order":"a0"}}'),
    );
    const parsed = CanvasCardNodeSchema.safeParse(raw);
    expect(parsed.success).toBe(false);
  });

  it("sorts rows by order then id, and names the card", () => {
    const card = { row_b: { text: "b", done: false, order: "a1" }, row_a: { text: "a", done: true, order: "a1" }, row_c: { text: "c", done: false, order: "a0" } };
    expect(cardRows(card).map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(cardLabel({ cardKind: "note", title: " Groceries " })).toBe("Note · Groceries");
    expect(cardLabel({ cardKind: "checklist", title: "" })).toBe("Checklist");
    expect(cardLabel({ cardKind: "future" })).toBe("Card");
  });
});

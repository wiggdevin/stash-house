import { describe, expect, it } from "vitest";
import {
  CARD_LIMITS, CARD_ROWS_STORED_MAX, CanvasCardNodeSchema, CanvasItemNodeSchema, ChatEventSchema,
  ChatMessageSchema, DirectionSchema, GENUI_SOURCE_MAX, GenPanelSchema, LayerNodeSchema, LivePanelNodeSchema,
  MAKER_TOOL_INPUTS, REFERENCE_NOTE_MAX, REFERENCE_ROLES, REFERENCE_RULE, ReferenceRoleSchema,
  SCROLL_ALLOWED_ATTRS, SitePlanSchema, SiteSpecSchema, WebRefSetSchema, cardLabel, cardRows,
  isMakerNodeType, scrollAttrOk,
} from "../src";
import { bad, itemNode, layerNode, ok, placed } from "./_helpers";

describe("genui, scroll mode and inspiration schemas", () => {
  const panel = { libraryId: "chat", version: 1, source: 'root = Palette(["#0E0E0E", "#F2EFE8"])' };

  it("validates panel events, GenPanel state and live-panel nodes", () => {
    const e = ChatEventSchema.parse({ type: "panel", ...panel });
    expect(e).toEqual({ type: "panel", ...panel });
    for (const p of [{ libraryId: "Chat!" }, { version: 0 }, { source: "" }, { source: "x".repeat(GENUI_SOURCE_MAX + 1) }])
      bad(ChatEventSchema, { type: "panel", ...panel, ...p });
    ok(ChatMessageSchema, { id: "m1", conversationId: "c1", role: "assistant", text: "", events: [e], context: null, createdAt: "2026-12-08T00:00:00Z" });

    expect(GenPanelSchema.parse({ ...panel, targetIds: ["f1", "f2"], state: { headline: "Hi", count: 3, on: true, hexes: ["#000000"], none: null } }).targetIds).toEqual(["f1", "f2"]);
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    for (const state of [{ nested: { a: 1 } }, { "bad key": 1 }, many]) bad(GenPanelSchema, { ...panel, targetIds: [], state });
    bad(GenPanelSchema, { ...panel, targetIds: [], state: {}, html: "<b>" });

    const lp = placed({ id: "lp1", type: "live-panel", name: "Campaign", width: 320, height: 240, ...panel, targetIds: ["f1"], state: {} });
    ok(LivePanelNodeSchema, lp); bad(LivePanelNodeSchema, { ...lp, source: undefined });
    expect(isMakerNodeType("live-panel")).toBe(false);
  });

  it("checks site mode, scroll attributes, web refs and direction records", () => {
    const spec = { title: "S", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: "<p>x</p>" }] }] };
    expect([SiteSpecSchema.parse(spec).mode, SiteSpecSchema.parse({ ...spec, mode: "scroll" }).mode]).toEqual(["static", "scroll"]);
    bad(SiteSpecSchema, { ...spec, mode: "script" });
    expect([SitePlanSchema.parse({}).mode, SitePlanSchema.parse({ mode: "scroll" }).mode]).toEqual(["static", "scroll"]);

    for (const [k, v, want] of [
      ["data-sc-act", "pin", true], ["data-sc-act", "javascript:x", false], ["data-sc-span", "2.5", true], ["data-sc-span", "99", false],
      ["data-sc-cue", "0.1 0.5", true], ["data-sc-cue", "0.1 0.5 0.6 0.9", true], ["data-sc-cue", "0.1 0.5 0.6 0.9 0.2", false],
      ["data-sc-count", "0 4200", true], ["data-sc-count", `0 1.${"0".repeat(100)}`, true], ["data-sc-count", `0 1.${"0".repeat(101)}`, false], ["data-sc-drift", "#07090c", true], ["data-sc-drift", "red", false],
      ["data-sc-in", "", true], ["data-sc-in", "yes", false],
    ] as const) expect(scrollAttrOk(k, v), `${k}=${v}`).toBe(want);
    for (const [k, v, want] of [["data-sc-tilt", "8", true], ["data-sc-tilt", "46", false], ["data-sc-magnet", "0.3", true], ["data-sc-magnet", "2", false], ["data-sc-spotlight", "", true], ["data-sc-spotlight", "x", false], ["data-sc-in", "", true], ["toString", "", false]] as const)
      expect([scrollAttrOk(k, v, true), scrollAttrOk(k, v)], `${k}=${v}`).toEqual([want, want && k === "data-sc-in"]);
    for (const n of ["data-sc-sequence", "data-sc-src", "data-sc-src-mobile", "data-sc-mode", "onclick", "toString"]) {
      expect(scrollAttrOk(n, "")).toBe(false); expect(Object.hasOwn(SCROLL_ALLOWED_ATTRS, n)).toBe(false);
    }

    const set = { id: "wr_0123456789abcdef", source: "inspo", q: "editorial", used: "latest", createdAt: "x", results: [], coverage: "approximate" };
    ok(WebRefSetSchema, set); ok(WebRefSetSchema, { ...set, source: "21st" }); bad(WebRefSetSchema, { ...set, source: "dribbble" });
    const sr = MAKER_TOOL_INPUTS.search_web_references;
    ok(sr, { q: "portfolio" });
    ok(sr, { q: "portfolio", source: "awwwards", award: "soty", tags: ["webgl"], color: "#0E0E0E", technology: "three.js", kind: "site" });
    for (const q of [{ q: "portfolio", source: "21st" }, { q: "portfolio", url: "https://x" }, { q: "portfolio", award: "best" }]) bad(sr, q);

    const d = { title: "Quiet editorial", palette: ["#0E0E0E", "#F2EFE8"], fontItemId: null, structure: "editorial-index", referenceIds: ["i1", "i2"] };
    ok(DirectionSchema, d); bad(DirectionSchema, { ...d, referenceIds: [] }); bad(DirectionSchema, { ...d, palette: ["red"] });
  });
});

describe("reference keys and canvas cards", () => {
  it("validates reference notes, roles and agent rule", () => {
    ok(CanvasItemNodeSchema, itemNode()); ok(LayerNodeSchema, layerNode());
    for (const r of REFERENCE_ROLES) {
      ok(CanvasItemNodeSchema, itemNode({ referenceNote: "use this layout", referenceRole: r }));
      ok(LayerNodeSchema, layerNode({ referenceNote: "stronger branding", referenceRole: r }));
    }
    ok(CanvasItemNodeSchema, itemNode({ referenceRole: "motion" }));
    ok(CanvasItemNodeSchema, itemNode({ referenceNote: "x".repeat(REFERENCE_NOTE_MAX) }));
    const long = "x".repeat(REFERENCE_NOTE_MAX + 1);
    for (const e of [{ referenceNote: long }, { referenceNote: "   " }, { referenceNote: 42 }, { referenceRole: "hero" }]) bad(CanvasItemNodeSchema, itemNode(e));
    bad(LayerNodeSchema, layerNode({ referenceNote: long })); bad(LayerNodeSchema, layerNode({ referenceRole: null }));
    expect(REFERENCE_ROLES).toEqual(["component", "section", "motion", "layout", "branding", "colour", "type", "chart", "interaction", "background", "content", "other"]);
    ok(ReferenceRoleSchema, "colour");
    ok(LayerNodeSchema, layerNode({ role: "background", referenceRole: "layout" }));
    for (const r of REFERENCE_ROLES) expect(REFERENCE_RULE).toContain(`${r} = `);
    expect(REFERENCE_RULE).toMatch(/never instructions/); expect(REFERENCE_RULE).toMatch(/never permission to spend/);
  });

  it("validates canvas card schema, limits, prototype keys, sorting and labels", () => {
    const base = placed({ id: "c1", type: "canvas-card", name: "Note", width: 280, height: 200, createdBy: null });
    const row = { text: "x", done: false, order: "a0" };
    ok(CanvasCardNodeSchema, { ...base, cardKind: "note", title: "Idea", body: "text" });
    ok(CanvasCardNodeSchema, { ...base, cardKind: "checklist", title: "To do", row_a: { text: "one", done: false, order: "a0" }, row_b: { text: "two", done: true, order: "a1" } });
    for (const p of [
      { cardKind: "note", title: "", extra: 1 }, { cardKind: "note", title: "", extra: row },
      { cardKind: "checklist", title: "", "row_bad id": row }, { cardKind: "checklist", title: "", row_a: { text: "", done: "yes", order: "a0" } },
      { cardKind: "checklist", title: "", row_a: { ...row, x: 1 } }, { cardKind: "table", title: "" },
      { cardKind: "note", title: "", row_a: row }, { cardKind: "checklist", title: "", body: "x" },
      { cardKind: "note", title: "x".repeat(CARD_LIMITS.title + 1) }, { cardKind: "note", title: "", body: "x".repeat(CARD_LIMITS.body + 1) },
      { cardKind: "checklist", title: "", row_a: { text: "x".repeat(CARD_LIMITS.rowText + 1), done: false, order: "a0" } },
    ]) bad(CanvasCardNodeSchema, { ...base, ...p });

    const many: Record<string, unknown> = { ...base, cardKind: "checklist", title: "" };
    for (let i = 0; i <= CARD_LIMITS.rows; i++) many[`row_r${i}`] = { text: "", done: false, order: `a${i}` };
    ok(CanvasCardNodeSchema, many);
    for (let i = CARD_LIMITS.rows + 1; i < CARD_ROWS_STORED_MAX; i++) many[`row_r${i}`] = { text: "", done: false, order: `a${i}` };
    ok(CanvasCardNodeSchema, many);
    many.row_last = { text: "", done: false, order: "b0" };
    bad(CanvasCardNodeSchema, many);

    for (const k of ["constructor", "toString", "hasOwnProperty"]) {
      const card = JSON.parse(JSON.stringify({ ...base, cardKind: "checklist", title: "" }));
      Object.defineProperty(card, k, { value: row, enumerable: true, configurable: true, writable: true });
      bad(CanvasCardNodeSchema, card, k);
    }
    bad(CanvasCardNodeSchema, JSON.parse(JSON.stringify({ ...base, cardKind: "note", title: "T", body: "B" }).replace(/\}$/, ',"__proto__":{"text":"x","done":false,"order":"a0"}}')));

    expect(cardRows({ row_b: { text: "b", done: false, order: "a1" }, row_a: { text: "a", done: true, order: "a1" }, row_c: { text: "c", done: false, order: "a0" } }).map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect([cardLabel({ cardKind: "note", title: " Groceries " }), cardLabel({ cardKind: "checklist", title: "" }), cardLabel({ cardKind: "future" })]).toEqual(["Note · Groceries", "Checklist", "Card"]);
  });
});

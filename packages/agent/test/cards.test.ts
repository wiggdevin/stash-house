import { addCard, createCanvasDoc, createSection, getCard, LOCAL, setLocked } from "@stash/doc";
import { cardRows } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { makeTestCtx, parseUntrusted as parse, UNDO_RECORD_ROUTES } from "./helpers";

const ctxOf = (selected: string[] = [], canvas = createCanvasDoc()) => makeTestCtx({ canvas, selected, routes: UNDO_RECORD_ROUTES }).ctx;
const rows = (ctx: ToolContext, id: string) => cardRows(getCard(ctx.canvas!, id)!).map((r) => [r.text, r.done]);

describe("agent card tools", () => {
  it("creates, updates, ticks, adds/removes checklist rows and enforces permissions, sections and byte caps", async () => {
    let flushes = 0;
    const { ctx } = makeTestCtx({ flush: async () => void flushes++ });
    const note = (await H.add_card(ctx, { cardKind: "note", title: "Brief", body: "Warm light", x: 0, y: 0 })) as { nodeId: string };
    const list = (await H.add_card(ctx, { cardKind: "checklist", title: "Shoot", rows: [{ text: "lens" }, { text: "tripod", done: true }] })) as { nodeId: string; card: { rows: Array<{ rowId: string; text: string; done: boolean }> } };
    expect(flushes).toBe(2);
    expect(getCard(ctx.canvas!, note.nodeId)).toMatchObject({ createdBy: "agent:chat", title: "Brief", body: "Warm light" });
    expect(list.card.rows.map((r) => [r.text, r.done])).toEqual([["lens", false], ["tripod", true]]);
    const canvas = parse(await H.get_canvas(ctx, {}));
    expect(canvas.cards).toHaveLength(2);
    expect(canvas.cards[0]).toMatchObject({ id: note.nodeId, type: "card", cardKind: "note", body: "Warm light", mine: true });
    expect(canvas.cards[1].rows[1]).toMatchObject({ rowId: list.card.rows[1]!.rowId, text: "tripod", done: true });

    expect(await H.update_card(ctx, { nodeId: note.nodeId, title: "New", body: "Text" })).toMatchObject({ changed: true });
    expect(getCard(ctx.canvas!, note.nodeId)).toMatchObject({ title: "New", body: "Text" });
    await expect(H.update_card(ctx, { nodeId: list.nodeId, body: "x" })).rejects.toThrow(/only a note/);

    const r0 = list.card.rows[0]!.rowId;
    await H.set_card_row(ctx, { nodeId: list.nodeId, rowId: r0, done: true });
    expect(rows(ctx, list.nodeId)[0]).toEqual(["lens", true]);
    await H.set_card_row(ctx, { nodeId: list.nodeId, rowId: r0, done: false, text: "Lens" });
    expect(rows(ctx, list.nodeId)[0]).toEqual(["Lens", false]);
    await expect(H.set_card_row(ctx, { nodeId: list.nodeId, rowId: r0 })).rejects.toThrow(/done, text/);
    await expect(H.set_card_row(ctx, { nodeId: list.nodeId, rowId: "missing", done: true })).rejects.toThrow(/no row/);

    const { rowId: added } = (await H.add_card_row(ctx, { nodeId: list.nodeId, text: "extra", done: true })) as { rowId: string };
    expect(await H.remove_card_row(ctx, { nodeId: list.nodeId, rowId: added })).toMatchObject({ removed: true });
    expect(rows(ctx, list.nodeId)).toEqual([["Lens", false], ["tripod", true]]);

    await expect(H.update_card(ctx, { nodeId: "nope", title: "x" })).rejects.toThrow(/card nope not found/);
    await expect(H.add_card({ ...ctx, canvas: null }, { cardKind: "note" })).rejects.toThrow(/canvas/);

    const doc = createCanvasDoc(), theirs = addCard(doc, { cardKind: "checklist", title: "Theirs", x: 0, y: 0 }, LOCAL);
    await expect(H.add_card_row(ctxOf([], doc), { nodeId: theirs, text: "x" })).rejects.toThrow(/not made by this agent and is not selected/);
    await expect(H.update_card(ctxOf([], doc), { nodeId: theirs, title: "x" })).rejects.toThrow(/not selected/);
    const selCtx = ctxOf([theirs], doc);
    await H.add_card_row(selCtx, { nodeId: theirs, text: "from agent" });
    expect(rows(selCtx, theirs)).toEqual([["from agent", false]]);
    const sel = parse(await H.get_selection(selCtx, {}));
    expect(sel.selectedCards[0]).toMatchObject({ id: theirs, cardKind: "checklist", mine: false });
    expect(sel.selectedLayers).toEqual([]);
    setLocked(doc, [theirs], true, LOCAL);
    await expect(H.update_card(selCtx, { nodeId: theirs, title: "x" })).rejects.toThrow(/locked/);
    expect(((await H.remove_nodes(selCtx, { nodeIds: [theirs] })) as { refused: string[] }).refused).toContain(theirs);
    const own = (await H.add_card(selCtx, { cardKind: "note", x: 900, y: 0 })) as { nodeId: string };
    expect(await H.remove_nodes(selCtx, { nodeIds: [own.nodeId] })).toMatchObject({ removed: [own.nodeId] });

    const sec = createSection(doc, { left: 0, top: 0, name: "Theirs" }, LOCAL);
    await expect(H.add_card(ctxOf([], doc), { cardKind: "note", parentId: sec })).rejects.toThrow(/not made by this agent and is not selected/);
    const inSec = (await H.add_card(ctxOf([sec], doc), { cardKind: "note", parentId: sec })) as { nodeId: string };
    expect(getCard(doc, inSec.nodeId)!.parentId).toBe(sec);
    setLocked(doc, [sec], true, LOCAL);
    await expect(H.add_card(ctxOf([sec], doc), { cardKind: "note", parentId: sec })).rejects.toThrow(/locked/);

    const dCap = createCanvasDoc(), free = ctxOf([], dCap);
    const { nodeId: cId } = (await H.add_card(free, { cardKind: "checklist", rows: [{ text: "x".repeat(400) }] })) as { nodeId: string };
    const cr = cardRows(getCard(dCap, cId)!)[0]!.id;
    const capped: ToolContext = { ...free, config: { ...free.config, maxCardCanvasBytes: 100 } };
    for (const run of [() => H.add_card(capped, { cardKind: "note" }), () => H.update_card(capped, { nodeId: cId, title: "x" }), () => H.add_card_row(capped, { nodeId: cId, text: "y" }), () => H.set_card_row(capped, { nodeId: cId, rowId: cr, text: "x".repeat(450) })])
      await expect(run()).rejects.toThrow(/canvas is too large for more cards from an outside agent/);
    await H.set_card_row(capped, { nodeId: cId, rowId: cr, done: true });
    expect(rows(free, cId)).toEqual([["x".repeat(400), true]]);
    await H.add_card_row(free, { nodeId: cId, text: "y" });
    expect(rows(free, cId)).toHaveLength(2);
  });

  it("caps card reads inside line limit and pages checklist rows / full note body via get_card", async () => {
    const doc = createCanvasDoc();
    const ids = Array.from({ length: 6 }, (_, k) =>
      addCard(doc, { cardKind: "checklist", title: "T".repeat(200), rows: Array.from({ length: 100 }, (_, i) => ({ text: `${k}-${i}-`.padEnd(500, "x") })), x: k * 400, y: 0 }, LOCAL),
    );
    const ctx = ctxOf(ids, doc);
    const canvasOut = await H.get_canvas(ctx, {}), selOut = await H.get_selection(ctx, {});
    expect(Buffer.byteLength(canvasOut as string)).toBeLessThan(200_000);
    expect(Buffer.byteLength(selOut as string)).toBeLessThan(200_000);
    const cards = parse(canvasOut).cards;
    expect(cards).toHaveLength(6);
    for (const c of cards) expect(c).toMatchObject({ cardKind: "checklist", rowCount: 100, truncated: true });
    expect(cards[0].rows[0]).toMatchObject({ rowId: expect.any(String), done: false });
    expect(parse(selOut).selectedCards.map((c: { id: string }) => c.id)).toEqual(ids);

    const body = "b".repeat(10_000), note = addCard(doc, { cardKind: "note", title: "Long", body, x: 0, y: 900 }, LOCAL);
    expect(parse(await H.get_canvas(ctxOf([], doc), {})).cards.find((c: { id: string }) => c.id === note)).toMatchObject({ truncated: true });
    expect(parse(await H.get_card(ctxOf([], doc), { nodeId: note }))).toMatchObject({ id: note, cardKind: "note", title: "Long", body });
    const p1 = parse(await H.get_card(ctxOf([], doc), { nodeId: ids[0]!, offset: 40, limit: 30 }));
    expect(p1).toMatchObject({ id: ids[0], cardKind: "checklist", rowCount: 100, offset: 40, nextOffset: 70 });
    expect([p1.rows.length, p1.rows[0].text]).toEqual([30, "0-40-".padEnd(500, "x")]);
    const p2 = parse(await H.get_card(ctxOf([], doc), { nodeId: ids[0]!, offset: 90, limit: 50 }));
    expect([p2.rows.length, p2.nextOffset]).toEqual([10, null]);
    await expect(H.get_card(ctxOf([], doc), { nodeId: "nope" })).rejects.toThrow(/card nope not found/);
    await expect(H.get_card({ ...ctx, canvas: null }, { nodeId: note })).rejects.toThrow(/canvas/);
  });
});

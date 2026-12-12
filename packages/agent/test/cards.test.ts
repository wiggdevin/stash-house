/** W3 cards slice 1: the agent's card tools against a real Y doc (no API calls, nothing spent). */
import { addCard, createCanvasDoc, createSection, getCard, LOCAL, setLocked } from "@stash/doc";
import { cardRows } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const settings = (selected: string[] = []) => ({
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
});

function makeCtx(selected: string[] = [], canvas = createCanvasDoc()): ToolContext {
  return {
    config: readConfig(settings(selected)),
    canvas,
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
    async api() {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
}
const parse = (s: unknown) => JSON.parse((s as string).slice(UNTRUSTED_PREFIX.length + 1));
const rows = (ctx: ToolContext, id: string) => cardRows(getCard(ctx.canvas!, id)!).map((r) => [r.text, r.done]);

describe("agent card tools", () => {
  it("add_card makes a note and a checklist as agent:<name>, and get_canvas lists them with row ids", async () => {
    const ctx = makeCtx();
    let flushes = 0;
    ctx.flush = async () => void flushes++;
    const note = (await H.add_card(ctx, { cardKind: "note", title: "Brief", body: "Warm light", x: 0, y: 0 })) as { nodeId: string };
    const list = (await H.add_card(ctx, { cardKind: "checklist", title: "Shoot", rows: [{ text: "lens" }, { text: "tripod", done: true }] })) as {
      nodeId: string;
      card: { rows: Array<{ rowId: string; text: string; done: boolean }> };
    };
    expect(flushes).toBe(2);
    expect(getCard(ctx.canvas!, note.nodeId)).toMatchObject({ createdBy: "agent:chat", title: "Brief", body: "Warm light" });
    expect(list.card.rows.map((r) => [r.text, r.done])).toEqual([["lens", false], ["tripod", true]]);
    const canvas = parse(await H.get_canvas(ctx, {}));
    expect(canvas.cards).toHaveLength(2);
    expect(canvas.cards[0]).toMatchObject({ id: note.nodeId, type: "card", cardKind: "note", body: "Warm light", mine: true });
    expect(canvas.cards[1].rows[1]).toMatchObject({ rowId: list.card.rows[1]!.rowId, text: "tripod", done: true });
  });

  it("update_card changes the title and a note's body; refuses a body on a checklist", async () => {
    const ctx = makeCtx();
    const { nodeId } = (await H.add_card(ctx, { cardKind: "note", x: 0, y: 0 })) as { nodeId: string };
    expect(await H.update_card(ctx, { nodeId, title: "New", body: "Text" })).toMatchObject({ changed: true });
    expect(getCard(ctx.canvas!, nodeId)).toMatchObject({ title: "New", body: "Text" });
    const c = (await H.add_card(ctx, { cardKind: "checklist", x: 500, y: 0 })) as { nodeId: string };
    await expect(H.update_card(ctx, { nodeId: c.nodeId, body: "x" })).rejects.toThrow(/only a note/);
  });

  it("set_card_row ticks, unticks and edits a row", async () => {
    const ctx = makeCtx();
    const { nodeId, card } = (await H.add_card(ctx, { cardKind: "checklist", rows: [{ text: "a" }], x: 0, y: 0 })) as {
      nodeId: string;
      card: { rows: Array<{ rowId: string }> };
    };
    const rowId = card.rows[0]!.rowId;
    await H.set_card_row(ctx, { nodeId, rowId, done: true });
    expect(rows(ctx, nodeId)).toEqual([["a", true]]);
    await H.set_card_row(ctx, { nodeId, rowId, done: false, text: "A" });
    expect(rows(ctx, nodeId)).toEqual([["A", false]]);
    await expect(H.set_card_row(ctx, { nodeId, rowId })).rejects.toThrow(/done, text/);
    await expect(H.set_card_row(ctx, { nodeId, rowId: "missing", done: true })).rejects.toThrow(/no row/);
  });

  it("add_card_row and remove_card_row", async () => {
    const ctx = makeCtx();
    const { nodeId } = (await H.add_card(ctx, { cardKind: "checklist", x: 0, y: 0 })) as { nodeId: string };
    const { rowId } = (await H.add_card_row(ctx, { nodeId, text: "one" })) as { rowId: string };
    await H.add_card_row(ctx, { nodeId, text: "two", done: true });
    expect(rows(ctx, nodeId)).toEqual([["one", false], ["two", true]]);
    expect(await H.remove_card_row(ctx, { nodeId, rowId })).toMatchObject({ removed: true });
    expect(rows(ctx, nodeId)).toEqual([["two", true]]);
  });

  it("edits a person's card only when selected, never when locked; remove_nodes removes only its own card", async () => {
    const doc = createCanvasDoc();
    const theirs = addCard(doc, { cardKind: "checklist", title: "Theirs", x: 0, y: 0 }, LOCAL);
    const outside = makeCtx([], doc);
    await expect(H.add_card_row(outside, { nodeId: theirs, text: "x" })).rejects.toThrow(/not made by this agent and is not selected/);
    await expect(H.update_card(outside, { nodeId: theirs, title: "x" })).rejects.toThrow(/not selected/);
    const selected = makeCtx([theirs], doc);
    await H.add_card_row(selected, { nodeId: theirs, text: "from agent" });
    expect(rows(selected, theirs)).toEqual([["from agent", false]]);
    const sel = parse(await H.get_selection(selected, {}));
    expect(sel.selectedCards[0]).toMatchObject({ id: theirs, cardKind: "checklist", mine: false });
    expect(sel.selectedLayers).toEqual([]);
    setLocked(doc, [theirs], true, LOCAL);
    await expect(H.update_card(selected, { nodeId: theirs, title: "x" })).rejects.toThrow(/locked/);
    const out = (await H.remove_nodes(selected, { nodeIds: [theirs] })) as { refused: string[] };
    expect(out.refused).toContain(theirs);
    const own = (await H.add_card(selected, { cardKind: "note", x: 900, y: 0 })) as { nodeId: string };
    expect(await H.remove_nodes(selected, { nodeIds: [own.nodeId] })).toMatchObject({ removed: [own.nodeId] });
  });

  it("add_card joins a section only when the agent may edit it: own or selected, never locked", async () => {
    const doc = createCanvasDoc();
    const theirs = createSection(doc, { left: 0, top: 0, name: "Theirs" }, LOCAL);
    await expect(H.add_card(makeCtx([], doc), { cardKind: "note", parentId: theirs })).rejects.toThrow(/not made by this agent and is not selected/);
    // The in-app chat keeps placing into the section the person selected.
    const selected = makeCtx([theirs], doc);
    const placed = (await H.add_card(selected, { cardKind: "note", parentId: theirs })) as { nodeId: string };
    expect(getCard(doc, placed.nodeId)!.parentId).toBe(theirs);
    setLocked(doc, [theirs], true, LOCAL);
    await expect(H.add_card(selected, { cardKind: "note", parentId: theirs })).rejects.toThrow(/locked/);
  });

  it("refuses growing card writes over maxCardCanvasBytes, allows non-growing row ticks, and has no cap without it", async () => {
    const doc = createCanvasDoc();
    const free = makeCtx([], doc);
    const { nodeId } = (await H.add_card(free, { cardKind: "checklist", rows: [{ text: "x".repeat(400) }] })) as { nodeId: string };
    const rowId = cardRows(getCard(doc, nodeId)!)[0]!.id;
    const capped: ToolContext = { ...free, config: { ...free.config, maxCardCanvasBytes: 100 } };
    for (const run of [
      () => H.add_card(capped, { cardKind: "note" }),
      () => H.update_card(capped, { nodeId, title: "x" }),
      () => H.add_card_row(capped, { nodeId, text: "y" }),
      () => H.set_card_row(capped, { nodeId, rowId, text: "x".repeat(450) }),
    ])
      await expect(run()).rejects.toThrow(/canvas is too large for more cards from an outside agent/);
    // Ticking an existing row does not grow the canvas and stays allowed over the cap.
    await H.set_card_row(capped, { nodeId, rowId, done: true });
    expect(rows(free, nodeId)).toEqual([["x".repeat(400), true]]);
    await H.add_card_row(free, { nodeId, text: "y" });
    expect(rows(free, nodeId)).toHaveLength(2);
  });

  it("refuses card tools outside a canvas and an unknown card", async () => {
    const ctx = makeCtx();
    await expect(H.update_card(ctx, { nodeId: "nope", title: "x" })).rejects.toThrow(/card nope not found/);
    const lib = { ...makeCtx(), canvas: null };
    await expect(H.add_card(lib, { cardKind: "note" })).rejects.toThrow(/canvas/);
  });
});

describe("card reads stay inside the line limit (review WARN 5)", () => {
  const big = (doc: ReturnType<typeof createCanvasDoc>) =>
    Array.from({ length: 6 }, (_, k) =>
      addCard(doc, { cardKind: "checklist", title: "T".repeat(200), rows: Array.from({ length: 100 }, (_, i) => ({ text: `${k}-${i}-`.padEnd(500, "x") })), x: k * 400, y: 0 }, LOCAL),
    );
  const bytes = (s: unknown) => Buffer.byteLength(s as string);

  it("six checklists of 100 rows at 500 chars: get_canvas and get_selection stay under 200,000 bytes and mark cards truncated", async () => {
    const doc = createCanvasDoc();
    const ids = big(doc);
    const ctx = makeCtx(ids, doc);
    const canvasOut = await H.get_canvas(ctx, {});
    const selOut = await H.get_selection(ctx, {});
    expect(bytes(canvasOut)).toBeLessThan(200_000);
    expect(bytes(selOut)).toBeLessThan(200_000);
    const cards = parse(canvasOut).cards;
    expect(cards).toHaveLength(6);
    for (const c of cards) expect(c).toMatchObject({ cardKind: "checklist", rowCount: 100, truncated: true });
    expect(cards[0].rows[0]).toMatchObject({ rowId: expect.any(String), done: false });
    expect(parse(selOut).selectedCards.map((c: { id: string }) => c.id)).toEqual(ids);
  });

  it("get_card returns a full 10,000-char note body and pages checklist rows", async () => {
    const doc = createCanvasDoc();
    const body = "b".repeat(10_000);
    const note = addCard(doc, { cardKind: "note", title: "Long", body, x: 0, y: 0 }, LOCAL);
    const [list] = big(doc);
    const ctx = makeCtx([], doc);
    expect(parse(await H.get_canvas(ctx, {})).cards[0]).toMatchObject({ id: note, truncated: true });
    const full = parse(await H.get_card(ctx, { nodeId: note }));
    expect(full).toMatchObject({ id: note, cardKind: "note", title: "Long" });
    expect(full.body).toBe(body);
    const page = parse(await H.get_card(ctx, { nodeId: list!, offset: 40, limit: 30 }));
    expect(page).toMatchObject({ id: list, cardKind: "checklist", rowCount: 100, offset: 40, nextOffset: 70 });
    expect(page.rows).toHaveLength(30);
    expect(page.rows[0].text).toBe("0-40-".padEnd(500, "x"));
    const last = parse(await H.get_card(ctx, { nodeId: list!, offset: 90, limit: 50 }));
    expect(last.rows).toHaveLength(10);
    expect(last.nextOffset).toBeNull();
    await expect(H.get_card(ctx, { nodeId: "nope" })).rejects.toThrow(/card nope not found/);
    await expect(H.get_card({ ...ctx, canvas: null }, { nodeId: note })).rejects.toThrow(/canvas/);
  });
});

/**
 * Reference notes and groups (2026-12-12): get_reference, set_reference, update_section, create_section around
 * frames and cards, and the reference fields in get_canvas and get_selection (clipped, within one budget). A real
 * Y doc; no API calls, nothing spent. Fixture ids and titles are synthetic.
 */
import * as Y from "yjs";
import { addCard, addLayer, createCanvasDoc, createFrame, groupNodes, LOCAL, ops, setGroup, setLocked, setReference } from "@stash/doc";
import { AGENT_TOOL_INPUTS, CANVAS_READ_TOOLS, CANVAS_WRITE_TOOLS, REFERENCE_NOTE_MAX, REFERENCE_RULE } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const settings = (selected: string[]) => ({
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "d".repeat(32),
});
function makeCtx(canvas: Y.Doc, selected: string[] = []): ToolContext {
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
const node = (d: Y.Doc, id: string) => ((d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, any>;
type Json = Record<string, any>;
const card = (d: Y.Doc, x = 0) =>
  ops.placeItem(d, { itemId: "syn-img", itemKind: "image", x, y: 0, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, LOCAL);

describe("reference and group tools", () => {
  it("tool inputs: lists, limits and strict keys", () => {
    expect(CANVAS_WRITE_TOOLS).toEqual(expect.arrayContaining(["set_reference", "update_section"]));
    expect(CANVAS_READ_TOOLS).toContain("get_reference");
    const set = AGENT_TOOL_INPUTS.set_reference;
    expect(set.safeParse({ nodeId: "n", note: "x".repeat(REFERENCE_NOTE_MAX + 1) }).success).toBe(false);
    expect(set.safeParse({ nodeId: "n", note: "   " }).success).toBe(false);
    expect(set.safeParse({ nodeId: "n", role: "hero" }).success).toBe(false);
    expect(set.safeParse({ nodeId: "n", role: null, note: null }).success).toBe(true);
    expect(set.safeParse({ nodeId: "n", extra: 1 }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.update_section.safeParse({ sectionId: "s", name: "x".repeat(201) }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.create_section.safeParse({ name: "x".repeat(201) }).success).toBe(false);
    for (const n of ["get_reference", "set_reference", "update_section"] as const) expect(TOOL_DESCRIPTIONS[n].length).toBeGreaterThan(20);
    // The rules for notes travel with the tool that reads them (the system rules grow only by replacement).
    expect(TOOL_DESCRIPTIONS.get_reference).toContain(REFERENCE_RULE);
    expect(TOOL_DESCRIPTIONS.get_reference.length).toBeLessThanOrEqual(4000);
  });

  it("set_reference pins a note and a role on a selected node; omitted keys stay, null clears", async () => {
    const d = createCanvasDoc();
    const id = card(d);
    const ctx = makeCtx(d, [id]);
    let flushes = 0;
    ctx.flush = async () => void flushes++;
    expect(await H.set_reference(ctx, { nodeId: id, note: "use this layout", role: "layout" })).toEqual({ nodeId: id, referenceRole: "layout", hasNote: true });
    await H.set_reference(ctx, { nodeId: id, role: "branding" });
    expect(node(d, id)).toMatchObject({ referenceNote: "use this layout", referenceRole: "branding" });
    await H.set_reference(ctx, { nodeId: id, note: null });
    expect(node(d, id).referenceNote).toBeUndefined();
    expect(node(d, id).referenceRole).toBe("branding");
    expect(flushes).toBe(3);
    await expect(H.set_reference(ctx, { nodeId: id })).rejects.toThrow(/pass note, role/);
  });

  it("set_reference refuses a node not selected and not made by the agent, a locked node, a group and a missing node", async () => {
    const d = createCanvasDoc();
    const mine = card(d);
    const other = card(d, 500);
    const g = groupNodes(d, [mine], "Syn group", LOCAL);
    const ctx = makeCtx(d, [mine, g]);
    await expect(H.set_reference(ctx, { nodeId: other, note: "x" })).rejects.toThrow(/not selected/);
    await expect(H.set_reference(ctx, { nodeId: g, note: "x" })).rejects.toThrow(/group/);
    await expect(H.set_reference(ctx, { nodeId: "nope", note: "x" })).rejects.toThrow(/not found/);
    setLocked(d, [mine], true, LOCAL);
    await expect(H.set_reference(ctx, { nodeId: mine, note: "x" })).rejects.toThrow(/locked/);
    expect(node(d, other).referenceNote).toBeUndefined();
  });

  it("get_reference returns the whole note as untrusted data, with the group", async () => {
    const d = createCanvasDoc();
    const id = card(d);
    const g = groupNodes(d, [id], "Hero refs", LOCAL);
    const long = "Make the branding stronger. ".repeat(60).trim();
    setReference(d, id, { referenceNote: long, referenceRole: "branding" }, LOCAL);
    const raw = (await H.get_reference(makeCtx(d), { nodeId: id })) as string;
    expect(raw.startsWith(UNTRUSTED_PREFIX)).toBe(true);
    expect(parse(raw)).toMatchObject({ nodeId: id, referenceRole: "branding", referenceNote: long, group: { id: g, name: "Hero refs" } });
    await expect(H.get_reference(makeCtx(d), { nodeId: "nope" })).rejects.toThrow(/not found/);
  });

  it("get_canvas shows role, a clipped note and the group; sections list members; notes stay within the budget", async () => {
    const d = createCanvasDoc();
    const ids = Array.from({ length: 160 }, (_, i) => card(d, i * 300));
    for (const id of ids) setReference(d, id, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    const g = groupNodes(d, ids.slice(0, 60), "Syn motion", LOCAL);
    const raw = (await H.get_canvas(makeCtx(d), { limit: 200 })) as string;
    const out = parse(raw);
    const first = out.nodes.find((n: any) => n.id === ids[0]);
    expect(first).toMatchObject({ referenceRole: "motion", noteTruncated: true, group: { id: g, name: "Syn motion" } });
    expect(first.referenceNote.length).toBeLessThanOrEqual(301);
    const refBytes = out.nodes.reduce((k: number, n: any) => k + (n.referenceNote ? Buffer.byteLength(n.referenceNote) : 0), 0);
    expect(refBytes).toBeLessThanOrEqual(10_000);
    // Past the budget a node shows no reference fields; the result counts it and get_reference has them.
    expect(out.referencesOmitted).toBeGreaterThan(0);
    expect(out.nodes.at(-1).referenceNote ?? out.nodes.at(-1).referenceRole ?? out.nodes.at(-1).group).toBeUndefined();
    const sec = out.sections.find((s: any) => s.id === g);
    expect(sec).toMatchObject({ name: "Syn motion", memberCount: 60, autoFit: true, locked: false });
    expect(sec.memberIds).toHaveLength(50);
    expect(Buffer.byteLength(raw)).toBeLessThan(262_144);
  });

  it("worst case: 500 nodes with long names, full notes and long group names stay under the MCP line limit", async () => {
    const d = createCanvasDoc();
    const ids = Array.from({ length: 500 }, (_, i) =>
      ops.placeItem(d, { itemId: `syn-img-${i}`, itemKind: "image", x: i * 300, y: 0, width: 200, height: 100, name: "N".repeat(200), cache: { title: "T".repeat(200), width: 200, height: 100 } } as never, LOCAL),
    );
    for (const id of ids) setReference(d, id, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    for (let g = 0; g < 10; g++) groupNodes(d, ids.slice(g * 50, g * 50 + 50), "G".repeat(200), LOCAL);
    const raw = (await H.get_canvas(makeCtx(d), { limit: 500 })) as string;
    expect(Buffer.byteLength(raw)).toBeLessThan(262_144);
    const out = parse(raw);
    expect(out.sections.reduce((k: number, s: any) => k + s.memberIds.length, 0)).toBeLessThanOrEqual(200);
    expect(out.sections.every((s: any) => s.memberCount === 50)).toBe(true);
  });

  it("BLOCK 6: the whole get_canvas and get_selection text, JSON-quoted, stays under the line limit with frames and cards", async () => {
    const d = createCanvasDoc();
    const ids = Array.from({ length: 500 }, (_, i) =>
      ops.placeItem(d, { itemId: `syn-img-${i}`, itemKind: "image", x: i * 300, y: 0, width: 200, height: 100, name: 'N"\\'.repeat(66), cache: { title: "T".repeat(200), width: 200, height: 100 } } as never, LOCAL),
    );
    for (const id of ids) setReference(d, id, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    for (let g = 0; g < 10; g++) groupNodes(d, ids.slice(g * 50, g * 50 + 50), "G".repeat(200), LOCAL);
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 5000 }, LOCAL);
    const layers = Array.from({ length: 35 }, (_, i) =>
      addLayer(d, { frameId: f, itemId: "syn-img", itemKind: "image", media: { root: "store", path: "syn/a.jpg" }, mediaKind: "image", x: i, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: 'L"'.repeat(100) }, LOCAL),
    );
    for (const l of layers) setReference(d, l, { referenceNote: "m".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    const c = addCard(d, { cardKind: "note", x: 0, y: 9000, body: "b".repeat(4000) } as never, LOCAL);
    const line = (raw: unknown) => Buffer.byteLength(JSON.stringify(raw));
    const raw = await H.get_canvas(makeCtx(d), { limit: 500 });
    expect(line(raw)).toBeLessThan(262_144);
    expect(parse(raw).omitted.nodes).toBeGreaterThan(0);
    const sel = await H.get_selection(makeCtx(d, [...ids.slice(0, 160), f, c, ...layers]), {});
    expect(line(sel)).toBeLessThan(262_144);
  });

  it("get_selection: a selected group lists its members; a layer shows its note", async () => {
    const d = createCanvasDoc();
    const a = card(d);
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 2000, y: 0 }, LOCAL);
    const l = addLayer(
      d,
      { frameId: f, itemId: "syn-img", itemKind: "image", media: { root: "store", path: "syn/a.jpg" }, mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" },
      LOCAL,
    );
    setReference(d, l, { referenceRole: "background", referenceNote: "this texture" }, LOCAL);
    const g = groupNodes(d, [a, f], "Syn set", LOCAL);
    const out = parse(await H.get_selection(makeCtx(d, [g, l]), {}));
    expect(out.selectedGroups).toEqual([expect.objectContaining({ id: g, name: "Syn set", memberIds: expect.arrayContaining([a, f]) })]);
    expect(out.selectedLayers[0]).toMatchObject({ id: l, referenceRole: "background", referenceNote: "this texture" });
  });

  it("get_selection counts reference fields its frame layers could not show", async () => {
    const d = createCanvasDoc();
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    for (let i = 0; i < 40; i++) {
      const l = addLayer(
        d,
        { frameId: f, itemId: `syn-img-${i}`, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i, y: 0, width: 30, height: 20, fit: "contain", role: "background", name: `Syn ${i}` },
        LOCAL,
      );
      setReference(d, l, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "layout" }, LOCAL);
    }
    const out = parse(await H.get_selection(makeCtx(d, [f]), {}));
    expect(out.referencesOmitted).toBeGreaterThan(0);
  });

  it("update_section renames, adds and removes members in one step; refuses strangers, strays and locked groups", async () => {
    const d = createCanvasDoc();
    const [a, b, c] = [card(d), card(d, 400), card(d, 800)];
    const other = card(d, 1200);
    const ctx = makeCtx(d, [a, b, c]);
    const { sectionId } = (await H.create_section(ctx, { name: "Syn", nodeIds: [a, b] })) as { sectionId: string };
    expect(node(d, sectionId)).toMatchObject({ autoFitEnabled: true, createdBy: "agent:chat" });
    const out = (await H.update_section(ctx, { sectionId, name: "Syn 2", addNodeIds: [c], removeNodeIds: [a] })) as { memberIds: string[] };
    expect(out.memberIds.sort()).toEqual([b, c].sort());
    expect(node(d, sectionId).name).toBe("Syn 2");
    expect(node(d, a).parentId ?? null).toBeNull();
    await expect(H.update_section(ctx, { sectionId, addNodeIds: [other] })).rejects.toThrow(/not selected/);
    await expect(H.update_section(ctx, { sectionId, removeNodeIds: [a] })).rejects.toThrow(/not in section/);
    await expect(H.update_section(ctx, { sectionId })).rejects.toThrow(/pass name/);
    await expect(H.update_section(ctx, { sectionId: "nope", name: "x" })).rejects.toThrow(/not found/);
    setLocked(d, [sectionId], true, LOCAL);
    await expect(H.update_section(ctx, { sectionId, name: "x" })).rejects.toThrow(/locked/);
    expect(node(d, sectionId).name).toBe("Syn 2");
  });

  it("update_section refuses a group the agent neither made nor was given", async () => {
    const d = createCanvasDoc();
    const a = card(d);
    const g = groupNodes(d, [a], "People's group", LOCAL);
    await expect(H.update_section(makeCtx(d, [a]), { sectionId: g, name: "x" })).rejects.toThrow(/not selected/);
  });

  it("create_section wraps a frame and a note card the user selected", async () => {
    const d = createCanvasDoc();
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const n = addCard(d, { cardKind: "note", title: "Syn", x: 3000, y: 0 }, LOCAL);
    const ctx = makeCtx(d, [f, n]);
    const { sectionId } = (await H.create_section(ctx, { name: "Syn board", nodeIds: [f, n] })) as { sectionId: string };
    expect(node(d, f).parentId).toBe(sectionId);
    expect(node(d, n).parentId).toBe(sectionId);
  });

  it("an outside agent moving a group checks every member, detached copies included", async () => {
    const d = createCanvasDoc();
    const k = ops.placeItem(d, { itemId: "syn-kit", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt"] }, LOCAL);
    const [part] = ops.explode(d, k, LOCAL);
    const copy = ops.detach(d, part!, LOCAL);
    const g = groupNodes(d, [card(d, 2000)], "Syn", LOCAL);
    setGroup(d, [copy], g, LOCAL);
    setLocked(d, [copy], true, LOCAL);
    const ctx = makeCtx(d, [g]);
    ctx.config = { ...ctx.config, outsideAgent: true };
    const before = node(d, copy).left;
    await expect(H.move_nodes(ctx, { nodeIds: [g], dx: 10, dy: 0 })).rejects.toThrow(new RegExp(`${copy} is locked`));
    expect(node(d, copy).left).toBe(before);
  });

  it("outside agent: set_reference on a frame layer needs the frame; update_section needs the group a node leaves", async () => {
    const d = createCanvasDoc();
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const l = addLayer(
      d,
      { frameId: f, itemId: "syn-img", itemKind: "image", media: { root: "store", path: "syn/a.jpg" }, mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" },
      LOCAL,
    );
    const a = card(d, 3000);
    const b = card(d, 4000);
    const people = groupNodes(d, [a], "People's", LOCAL);
    const ctx = makeCtx(d, [l, a, b]);
    ctx.config = { ...ctx.config, outsideAgent: true };
    await expect(H.set_reference(ctx, { nodeId: l, note: "x" })).rejects.toThrow(new RegExp(`${f} was not made by this agent`));
    const { sectionId } = (await H.create_section(ctx, { name: "Mine", nodeIds: [b] })) as { sectionId: string };
    await expect(H.update_section(ctx, { sectionId, addNodeIds: [a] })).rejects.toThrow(new RegExp(`${people} was not made by this agent`));
    expect(node(d, a).parentId).toBe(people);
    // The in-app agent may not take a selected node out of a group nobody gave it (BLOCK 7); with the group selected it may.
    const inApp = makeCtx(d, [a, sectionId]);
    await expect(H.update_section(inApp, { sectionId, addNodeIds: [a] })).rejects.toThrow(new RegExp(`${people} was not made by this agent`));
    expect(node(d, a).parentId).toBe(people);
    await H.update_section(makeCtx(d, [a, sectionId, people]), { sectionId, addNodeIds: [a] });
    expect(node(d, a).parentId).toBe(sectionId);
  });

  it("outside agent: a note that grows the canvas past its byte cap is refused; clearing a long one is not", async () => {
    const d = createCanvasDoc();
    const id = card(d);
    setReference(d, id, { referenceNote: "short ".repeat(100).trim() }, LOCAL);
    const ctx = makeCtx(d, [id]);
    ctx.config = { ...ctx.config, outsideAgent: true, maxCardCanvasBytes: Y.encodeStateAsUpdate(d).byteLength + 100 };
    await expect(H.set_reference(ctx, { nodeId: id, note: "n".repeat(1500) })).rejects.toThrow(/too large/);
    expect(node(d, id).referenceNote).toBe("short ".repeat(100).trim());
    ctx.config = { ...ctx.config, maxCardCanvasBytes: 1 };
    await H.set_reference(ctx, { nodeId: id, note: null });
    expect(node(d, id).referenceNote).toBeUndefined();
  });

  it("BLOCK 5: clearing an absent note or role writes nothing, however often", async () => {
    const d = createCanvasDoc();
    const id = card(d);
    const ctx = makeCtx(d, [id]);
    const outside = makeCtx(d, [id]);
    outside.config = { ...outside.config, outsideAgent: true, maxCardCanvasBytes: 1 };
    const bytes = Y.encodeStateAsUpdate(d).byteLength;
    for (let i = 0; i < 50; i++) {
      await H.set_reference(ctx, { nodeId: id, note: null, role: null });
      await H.set_reference(outside, { nodeId: id, note: null });
    }
    expect(Y.encodeStateAsUpdate(d).byteLength).toBe(bytes);
  });

  it("BLOCK 7: the in-app agent's own group never carries a person's card", async () => {
    const d = createCanvasDoc();
    const ctx = makeCtx(d, []);
    const mine = (await H.create_section(ctx, { name: "Agent's", x: 0, y: 0, width: 400, height: 400 } as never)) as { sectionId: string };
    const theirs = card(d, 0);
    setGroup(d, [theirs], mine.sectionId, LOCAL);
    const before = node(d, theirs).left;
    await expect(H.move_nodes(ctx, { nodeIds: [mine.sectionId], dx: 50, dy: 0 })).rejects.toThrow(new RegExp(`${theirs} was not made by this agent`));
    expect(node(d, theirs).left).toBe(before);
    // Selected by the person, the group carries its members.
    await H.move_nodes(makeCtx(d, [mine.sectionId]), { nodeIds: [mine.sectionId], dx: 50, dy: 0 });
    expect(node(d, theirs).left).toBe(before + 50);
  });
});

describe("review warnings W7-W9", () => {
  it("W7: a selected group comes first with its members; layers past the frame limit count as omitted; update_section and get_reference give true counts", async () => {
    const d = createCanvasDoc();
    const ids = Array.from({ length: 260 }, (_, i) => card(d, i * 300));
    for (let g = 0; g < 5; g++) groupNodes(d, ids.slice(g * 50, g * 50 + 50), `Syn ${g}`, LOCAL);
    const last = groupNodes(d, ids.slice(250), "Syn last", LOCAL);
    const sel = parse(await H.get_selection(makeCtx(d, [last]), {}));
    expect(sel.selectedGroups[0]).toMatchObject({ id: last, memberCount: 10 });
    expect(sel.selectedGroups[0].memberIds).toHaveLength(10);
    const d2 = createCanvasDoc();
    const f = createFrame(d2, { makeType: "board" as never, presetId: "board-free", x: 0, y: 5000 }, LOCAL);
    const layers = Array.from({ length: 42 }, (_, i) =>
      addLayer(d2, { frameId: f, itemId: "syn-img", itemKind: "image", media: { root: "store", path: "syn/a.jpg" }, mediaKind: "image", x: i, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn" }, LOCAL),
    );
    setReference(d2, layers[41]!, { referenceNote: "layer 42" }, LOCAL);
    expect(parse(await H.get_canvas(makeCtx(d2), {})).referencesOmitted).toBe(1);
    const big = groupNodes(d, [...ids.slice(0, 50), ...Array.from({ length: 2 }, (_, i) => card(d, 50_000 + i * 300))], "Syn big", LOCAL);
    const up = (await H.update_section(makeCtx(d, [big]), { sectionId: big, name: "Syn bigger" })) as Json;
    expect(up).toMatchObject({ memberCount: 52 });
    expect(up.memberIds).toHaveLength(50);
    const ref = parse(await H.get_reference(makeCtx(d), { nodeId: big }));
    expect(ref).toMatchObject({ type: "section", memberCount: 52 });
    expect(ref.memberIds).toHaveLength(52);
  });

  it("W8 and W9: a layer in a grouped frame gives the frame's group; frames are refused; legacy values are clipped or dropped", async () => {
    const d = createCanvasDoc();
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const l = addLayer(d, { frameId: f, itemId: "syn-img", itemKind: "image", media: { root: "store", path: "syn/a.jpg" }, mediaKind: "image", x: 1, y: 2, width: 300, height: 200, fit: "contain", role: "background", name: "Syn" }, LOCAL);
    const g = groupNodes(d, [f], "Syn board", LOCAL);
    expect(parse(await H.get_reference(makeCtx(d), { nodeId: l })).group).toEqual({ id: g, name: "Syn board" });
    (d.getMap("artboards").get(f) as Y.Map<unknown>).set("referenceNote", "x".repeat(2001));
    await expect(H.get_reference(makeCtx(d), { nodeId: f })).rejects.toThrow(/only cards and frame layers/);
    const c = card(d, 3000);
    (d.getMap("artboards").get(c) as Y.Map<unknown>).set("referenceNote", "y".repeat(2500));
    (d.getMap("artboards").get(c) as Y.Map<unknown>).set("referenceRole", "hero");
    const out = parse(await H.get_reference(makeCtx(d), { nodeId: c }));
    expect(out.referenceNote).toHaveLength(REFERENCE_NOTE_MAX);
    expect(out.referenceRole).toBeNull();
  });
});

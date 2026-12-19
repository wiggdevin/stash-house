import * as Y from "yjs";
import { addCard, addLayer, createCanvasDoc, createFrame, groupNodes, LOCAL, ops, setGroup, setLocked, setReference } from "@stash/doc";
import { AGENT_TOOL_INPUTS, CANVAS_READ_TOOLS, CANVAS_WRITE_TOOLS, REFERENCE_NOTE_MAX, REFERENCE_RULE } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H, UNTRUSTED_PREFIX } from "../src/tools";
import { makeTestCtx, parseUntrusted as parse } from "./helpers";

type Json = Record<string, any>;
const ctxOf = (canvas: Y.Doc, selected: string[] = [], extra: Parameters<typeof makeTestCtx>[0] = {}) => makeTestCtx({ canvas, selected, ...extra }).ctx;
const node = (d: Y.Doc, id: string) => ((d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown> | undefined)?.toJSON() as Json;
const card = (d: Y.Doc, x = 0) => ops.placeItem(d, { itemId: "syn-img", itemKind: "image", x, y: 0, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, LOCAL);
const imgLayer = (d: Y.Doc, frameId: string, i = 0, name = "Syn layer") =>
  addLayer(d, { frameId, itemId: `syn-img-${i}`, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i, y: 20, width: 300, height: 200, fit: "contain", role: "background", name }, LOCAL);

describe("reference and group tools", () => {
  it("validates tool schemas/descriptions, set_reference, get_reference, and permissions", async () => {
    expect(CANVAS_WRITE_TOOLS).toEqual(expect.arrayContaining(["set_reference", "update_section"]));
    expect(CANVAS_READ_TOOLS).toContain("get_reference");
    const set = AGENT_TOOL_INPUTS.set_reference;
    for (const bad of [{ nodeId: "n", note: "x".repeat(REFERENCE_NOTE_MAX + 1) }, { nodeId: "n", note: "   " }, { nodeId: "n", role: "hero" }, { nodeId: "n", extra: 1 }]) expect(set.safeParse(bad).success).toBe(false);
    expect(set.safeParse({ nodeId: "n", role: null, note: null }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.update_section.safeParse({ sectionId: "s", name: "x".repeat(201) }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.create_section.safeParse({ name: "x".repeat(201) }).success).toBe(false);
    for (const n of ["get_reference", "set_reference", "update_section"] as const) expect(TOOL_DESCRIPTIONS[n].length).toBeGreaterThan(20);
    expect(TOOL_DESCRIPTIONS.get_reference).toContain(REFERENCE_RULE);
    expect(TOOL_DESCRIPTIONS.get_reference.length).toBeLessThanOrEqual(4000);

    const d = createCanvasDoc(), id = card(d), other = card(d, 500), g = groupNodes(d, [id], "Hero refs", LOCAL);
    let flushes = 0;
    const ctx = ctxOf(d, [id, g], { flush: async () => void flushes++ });
    expect(await H.set_reference(ctx, { nodeId: id, note: "use this layout", role: "layout" })).toEqual({ nodeId: id, referenceRole: "layout", hasNote: true });
    await H.set_reference(ctx, { nodeId: id, role: "branding" });
    expect(node(d, id)).toMatchObject({ referenceNote: "use this layout", referenceRole: "branding" });
    await H.set_reference(ctx, { nodeId: id, note: null });
    expect([node(d, id).referenceNote, node(d, id).referenceRole, flushes]).toEqual([undefined, "branding", 3]);
    await expect(H.set_reference(ctx, { nodeId: id })).rejects.toThrow(/pass note, role/);
    await expect(H.set_reference(ctx, { nodeId: other, note: "x" })).rejects.toThrow(/not selected/);
    await expect(H.set_reference(ctx, { nodeId: g, note: "x" })).rejects.toThrow(/group/);
    await expect(H.set_reference(ctx, { nodeId: "nope", note: "x" })).rejects.toThrow(/not found/);
    setLocked(d, [id], true, LOCAL);
    await expect(H.set_reference(ctx, { nodeId: id, note: "x" })).rejects.toThrow(/locked/);
    expect(node(d, other).referenceNote).toBeUndefined();

    setLocked(d, [id], false, LOCAL);
    const long = "Make the branding stronger. ".repeat(60).trim();
    setReference(d, id, { referenceNote: long, referenceRole: "branding" }, LOCAL);
    const raw = (await H.get_reference(ctxOf(d), { nodeId: id })) as string;
    expect(raw.startsWith(UNTRUSTED_PREFIX)).toBe(true);
    expect(parse(raw)).toMatchObject({ nodeId: id, referenceRole: "branding", referenceNote: long, group: { id: g, name: "Hero refs" } });
    await expect(H.get_reference(ctxOf(d), { nodeId: "nope" })).rejects.toThrow(/not found/);
  });

  it("clips notes/sections within byte budgets in get_canvas and get_selection, including worst-case 500 nodes", async () => {
    const d1 = createCanvasDoc(), ids1 = Array.from({ length: 160 }, (_, i) => card(d1, i * 300));
    for (const id of ids1) setReference(d1, id, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    const g1 = groupNodes(d1, ids1.slice(0, 60), "Syn motion", LOCAL);
    const raw1 = (await H.get_canvas(ctxOf(d1), { limit: 200 })) as string;
    const out1 = parse(raw1);
    expect(out1.nodes.find((n: any) => n.id === ids1[0])).toMatchObject({ referenceRole: "motion", noteTruncated: true, group: { id: g1, name: "Syn motion" } });
    expect(out1.nodes.find((n: any) => n.id === ids1[0]).referenceNote.length).toBeLessThanOrEqual(301);
    expect(out1.nodes.reduce((k: number, n: any) => k + (n.referenceNote ? Buffer.byteLength(n.referenceNote) : 0), 0)).toBeLessThanOrEqual(10_000);
    expect(out1.referencesOmitted).toBeGreaterThan(0);
    expect(out1.nodes.at(-1).referenceNote ?? out1.nodes.at(-1).referenceRole ?? out1.nodes.at(-1).group).toBeUndefined();
    expect(out1.sections.find((s: any) => s.id === g1)).toMatchObject({ name: "Syn motion", memberCount: 60, autoFit: true, locked: false });
    expect(out1.sections.find((s: any) => s.id === g1).memberIds).toHaveLength(50);
    expect(Buffer.byteLength(raw1)).toBeLessThan(262_144);

    const d2 = createCanvasDoc();
    const ids2 = Array.from({ length: 500 }, (_, i) => ops.placeItem(d2, { itemId: `syn-img-${i}`, itemKind: "image", x: i * 300, y: 0, width: 200, height: 100, name: 'N"\\'.repeat(66), cache: { title: "T".repeat(200), width: 200, height: 100 } } as never, LOCAL));
    for (const id of ids2) setReference(d2, id, { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    for (let g = 0; g < 10; g++) groupNodes(d2, ids2.slice(g * 50, g * 50 + 50), "G".repeat(200), LOCAL);
    const f2 = createFrame(d2, { makeType: "board" as never, presetId: "board-free", x: 0, y: 5000 }, LOCAL);
    const layers2 = Array.from({ length: 35 }, (_, i) => imgLayer(d2, f2, i, 'L"'.repeat(100)));
    for (const l of layers2) setReference(d2, l, { referenceNote: "m".repeat(REFERENCE_NOTE_MAX), referenceRole: "motion" }, LOCAL);
    const c2 = addCard(d2, { cardKind: "note", x: 0, y: 9000, body: "b".repeat(4000) } as never, LOCAL);
    const line = (raw: unknown) => Buffer.byteLength(JSON.stringify(raw));
    const raw2 = await H.get_canvas(ctxOf(d2), { limit: 500 });
    expect(line(raw2)).toBeLessThan(262_144);
    const out2 = parse(raw2);
    expect(out2.omitted.nodes).toBeGreaterThan(0);
    expect(out2.sections.reduce((k: number, s: any) => k + s.memberIds.length, 0)).toBeLessThanOrEqual(200);
    expect(out2.sections.every((s: any) => s.memberCount === 50)).toBe(true);
    expect(line(await H.get_selection(ctxOf(d2, [...ids2.slice(0, 160), f2, c2, ...layers2]), {}))).toBeLessThan(262_144);

    const d3 = createCanvasDoc(), f3 = createFrame(d3, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const a3 = card(d3), l3 = imgLayer(d3, f3, 0);
    setReference(d3, l3, { referenceRole: "background", referenceNote: "this texture" }, LOCAL);
    const g3 = groupNodes(d3, [a3, f3], "Syn set", LOCAL);
    const sel3 = parse(await H.get_selection(ctxOf(d3, [g3, l3]), {}));
    expect(sel3.selectedGroups).toEqual([expect.objectContaining({ id: g3, name: "Syn set", memberIds: expect.arrayContaining([a3, f3]) })]);
    expect(sel3.selectedLayers[0]).toMatchObject({ id: l3, referenceRole: "background", referenceNote: "this texture" });

    for (let i = 1; i < 42; i++) setReference(d3, imgLayer(d3, f3, i), { referenceNote: "n".repeat(REFERENCE_NOTE_MAX), referenceRole: "layout" }, LOCAL);
    expect(parse(await H.get_selection(ctxOf(d3, [f3]), {})).referencesOmitted).toBeGreaterThan(0);
  }, 20_000);

  it("handles create_section, update_section, outside-agent caps/ownership, no-op clears and W7-W9 edge cases", async () => {
    const d = createCanvasDoc(), [a, b, c, other] = [0, 400, 800, 1200].map((x) => card(d, x));
    const ctx = ctxOf(d, [a!, b!, c!]);
    const { sectionId } = (await H.create_section(ctx, { name: "Syn", nodeIds: [a!, b!] })) as { sectionId: string };
    expect(node(d, sectionId)).toMatchObject({ autoFitEnabled: true, createdBy: "agent:chat" });
    const up = (await H.update_section(ctx, { sectionId, name: "Syn 2", addNodeIds: [c!], removeNodeIds: [a!] })) as { memberIds: string[] };
    expect(up.memberIds.sort()).toEqual([b!, c!].sort());
    expect([node(d, sectionId).name, node(d, a!).parentId ?? null]).toEqual(["Syn 2", null]);
    await expect(H.update_section(ctx, { sectionId, addNodeIds: [other!] })).rejects.toThrow(/not selected/);
    await expect(H.update_section(ctx, { sectionId, removeNodeIds: [a!] })).rejects.toThrow(/not in section/);
    await expect(H.update_section(ctx, { sectionId })).rejects.toThrow(/pass name/);
    await expect(H.update_section(ctx, { sectionId: "nope", name: "x" })).rejects.toThrow(/not found/);
    setLocked(d, [sectionId], true, LOCAL);
    await expect(H.update_section(ctx, { sectionId, name: "x" })).rejects.toThrow(/locked/);

    const ppl = groupNodes(d, [other!], "People's group", LOCAL);
    await expect(H.update_section(ctxOf(d, [other!]), { sectionId: ppl, name: "x" })).rejects.toThrow(/not selected/);

    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 0, y: 2000 }, LOCAL);
    const nCard = addCard(d, { cardKind: "note", title: "Syn", x: 3000, y: 0 }, LOCAL);
    const { sectionId: wrapped } = (await H.create_section(ctxOf(d, [f, nCard]), { name: "Syn board", nodeIds: [f, nCard] })) as { sectionId: string };
    expect([node(d, f).parentId, node(d, nCard).parentId]).toEqual([wrapped, wrapped]);

    const dOut = createCanvasDoc(), kit = ops.placeItem(dOut, { itemId: "syn-kit", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt"] }, LOCAL);
    const copy = ops.detach(dOut, ops.explode(dOut, kit, LOCAL)[0]!, LOCAL), gOut = groupNodes(dOut, [card(dOut, 2000)], "Syn", LOCAL);
    setGroup(dOut, [copy], gOut, LOCAL); setLocked(dOut, [copy], true, LOCAL);
    const leftBefore = node(dOut, copy).left;
    await expect(H.move_nodes(ctxOf(dOut, [gOut], { outsideAgent: true }), { nodeIds: [gOut], dx: 10, dy: 0 })).rejects.toThrow(new RegExp(`${copy} is locked`));
    expect(node(dOut, copy).left).toBe(leftBefore);

    const dOwn = createCanvasDoc(), fOwn = createFrame(dOwn, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL), lOwn = imgLayer(dOwn, fOwn, 0);
    const aOwn = card(dOwn, 3000), bOwn = card(dOwn, 4000), pplOwn = groupNodes(dOwn, [aOwn], "People's", LOCAL);
    const outCtx = ctxOf(dOwn, [lOwn, aOwn, bOwn], { outsideAgent: true });
    await expect(H.set_reference(outCtx, { nodeId: lOwn, note: "x" })).rejects.toThrow(new RegExp(`${fOwn} was not made by this agent`));
    const { sectionId: mineSec } = (await H.create_section(outCtx, { name: "Mine", nodeIds: [bOwn] })) as { sectionId: string };
    await expect(H.update_section(outCtx, { sectionId: mineSec, addNodeIds: [aOwn] })).rejects.toThrow(new RegExp(`${pplOwn} was not made by this agent`));
    await expect(H.update_section(ctxOf(dOwn, [aOwn, mineSec]), { sectionId: mineSec, addNodeIds: [aOwn] })).rejects.toThrow(new RegExp(`${pplOwn} was not made by this agent`));
    await H.update_section(ctxOf(dOwn, [aOwn, mineSec, pplOwn]), { sectionId: mineSec, addNodeIds: [aOwn] });
    expect(node(dOwn, aOwn).parentId).toBe(mineSec);

    const dCap = createCanvasDoc(), cCap = card(dCap);
    setReference(dCap, cCap, { referenceNote: "short ".repeat(100).trim() }, LOCAL);
    const capCtx = ctxOf(dCap, [cCap], { outsideAgent: true, maxCardCanvasBytes: Y.encodeStateAsUpdate(dCap).byteLength + 100 });
    await expect(H.set_reference(capCtx, { nodeId: cCap, note: "n".repeat(1500) })).rejects.toThrow(/too large/);
    capCtx.config = { ...capCtx.config, maxCardCanvasBytes: 1 };
    await H.set_reference(capCtx, { nodeId: cCap, note: null });
    expect(node(dCap, cCap).referenceNote).toBeUndefined();
    const bytes0 = Y.encodeStateAsUpdate(dCap).byteLength;
    for (let i = 0; i < 50; i++) { await H.set_reference(ctxOf(dCap, [cCap]), { nodeId: cCap, note: null, role: null }); await H.set_reference(capCtx, { nodeId: cCap, note: null }); }
    expect(Y.encodeStateAsUpdate(dCap).byteLength).toBe(bytes0);

    const dCar = createCanvasDoc(), mineG = (await H.create_section(ctxOf(dCar), { name: "Agent's", x: 0, y: 0, width: 400, height: 400 } as never)) as { sectionId: string };
    const theirsCar = card(dCar, 0); setGroup(dCar, [theirsCar], mineG.sectionId, LOCAL);
    await expect(H.move_nodes(ctxOf(dCar), { nodeIds: [mineG.sectionId], dx: 50, dy: 0 })).rejects.toThrow(new RegExp(`${theirsCar} was not made by this agent`));
    await H.move_nodes(ctxOf(dCar, [mineG.sectionId]), { nodeIds: [mineG.sectionId], dx: 50, dy: 0 });
    expect(node(dCar, theirsCar).left).toBe(50);

    const dW = createCanvasDoc(), idsW = Array.from({ length: 260 }, (_, i) => card(dW, i * 300));
    for (let g = 0; g < 5; g++) groupNodes(dW, idsW.slice(g * 50, g * 50 + 50), `Syn ${g}`, LOCAL);
    const lastG = groupNodes(dW, idsW.slice(250), "Syn last", LOCAL);
    expect(parse(await H.get_selection(ctxOf(dW, [lastG]), {})).selectedGroups[0]).toMatchObject({ id: lastG, memberCount: 10 });
    const bigG = groupNodes(dW, [...idsW.slice(0, 50), card(dW, 50_000), card(dW, 50_300)], "Syn big", LOCAL);
    const upBig = (await H.update_section(ctxOf(dW, [bigG]), { sectionId: bigG, name: "Syn bigger" })) as Json;
    expect([upBig.memberCount, upBig.memberIds.length]).toEqual([52, 50]);
    const refBig = parse(await H.get_reference(ctxOf(dW), { nodeId: bigG }));
    expect([refBig.type, refBig.memberCount, refBig.memberIds.length]).toEqual(["section", 52, 52]);

    const dW2 = createCanvasDoc(), fW = createFrame(dW2, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const lW = Array.from({ length: 42 }, (_, i) => imgLayer(dW2, fW, i));
    setReference(dW2, lW[41]!, { referenceNote: "layer 42" }, LOCAL);
    expect(parse(await H.get_canvas(ctxOf(dW2), {})).referencesOmitted).toBe(1);
    const gW = groupNodes(dW2, [fW], "Syn board", LOCAL);
    expect(parse(await H.get_reference(ctxOf(dW2), { nodeId: lW[0]! })).group).toEqual({ id: gW, name: "Syn board" });
    (dW2.getMap("artboards").get(fW) as Y.Map<unknown>).set("referenceNote", "x".repeat(2001));
    await expect(H.get_reference(ctxOf(dW2), { nodeId: fW })).rejects.toThrow(/only cards and frame layers/);
    const cLeg = card(dW2, 3000);
    (dW2.getMap("artboards").get(cLeg) as Y.Map<unknown>).set("referenceNote", "y".repeat(2500));
    (dW2.getMap("artboards").get(cLeg) as Y.Map<unknown>).set("referenceRole", "hero");
    const legOut = parse(await H.get_reference(ctxOf(dW2), { nodeId: cLeg }));
    expect([legOut.referenceNote.length, legOut.referenceRole]).toEqual([REFERENCE_NOTE_MAX, null]);
  });
});

// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { REFERENCE_DIGEST_LINE, REFERENCE_RULE, type ChatRequest } from "@stash/schema";
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
import { tempStore } from "./helpers";

const dir = tempStore("reference-digest");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { buildInspiration, canvasEntries, canvasFocus, digestCutNote, digestReferences, digestRows, DIGEST_MAX_CHARS, DIGEST_NOTE_MAX } = await import("@/agent-server/inspiration");
const { addLayer, createCanvasDoc, createFrame, groupNodes, ops, setReference } = await import("@stash/doc");
const { TOOL_HANDLERS, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { allBoards, listItems } = await import("@/library/server/catalog");
const { systemRules } = await import("@/agent-server/runner");

const req = (selectedNodeIds: string[]): ChatRequest => ({ scope: { type: "canvas", canvasId: "syn" }, message: "use these", context: { surface: "canvas", selectedNodeIds, itemIds: [] } }) as ChatRequest;
const ids = (n: number) => listItems({ limit: n }, sharedFixtureStore()).items.map((s) => s.id);
const parseTool = (raw: unknown) => JSON.parse(String(raw).slice(UNTRUSTED_PREFIX.length + 1));
const cutSentence = (note: string) => { const m = /The digest shows [\s\S]*$/.exec(note); expect(m).not.toBeNull(); return m![0]; };
const toolCtx = (doc: ReturnType<typeof createCanvasDoc>, selectedNodeIds: string[]) => ({
  config: { api: "http://127.0.0.1:1/api", sync: "ws://127.0.0.1:1", agentName: "chat.c_test", scope: { type: "canvas" as const, canvasId: "syn" }, context: { surface: "canvas" as const, selectedNodeIds, itemIds: [] }, runId: "r_0123456789abcdef0123456789abcdef", allowGeneration: false, maxGenerations: 0, maxRemovals: 10, mode: "open" as const },
  api: async (path: string) => path.startsWith("/items/") ? Response.json({ item: { id: decodeURIComponent(path.slice(7)), kind: "image", title: path.slice(7), tags: [], colors: [] } }) : Response.json({ error: "unexpected" }, { status: 404 }),
  canvas: doc, budget: { generations: 0, removals: 0 },
});
async function readWithNamedTool(cut: string, doc: ReturnType<typeof createCanvasDoc>, selectedNodeIds: string[]): Promise<string[] | null> {
  const ctx = toolCtx(doc, selectedNodeIds);
  if (/get_selection\s+with\s+offset/i.test(cut)) return (parseTool(await TOOL_HANDLERS.get_selection(ctx, { offset: 20 } as never)).items ?? []).map((i: { id: string }) => i.id);
  if (/get_selection/i.test(cut)) {
    const r = parseTool(await TOOL_HANDLERS.get_selection(ctx, {} as never));
    return [...new Set([...(r.items ?? []).map((i: { id: string }) => i.id), ...(r.selectedFrames ?? []).flatMap((f: { children?: { itemId?: string }[] }) => (f.children ?? []).flatMap((c) => (typeof c.itemId === "string" ? [c.itemId] : [])))])];
  }
  if (/get_canvas/i.test(cut)) {
    const lim = /limit\s+(\d+)/i.exec(cut);
    return (parseTool(await TOOL_HANDLERS.get_canvas(ctx, (lim ? { limit: Number(lim[1]) } : {}) as never)).nodes ?? []).map((n: { itemId: string }) => n.itemId);
  }
  return null;
}

describe("reference fields & digest cut notes", () => {
  it("names every canvas reference the detailed rows leave out, so none is hidden", async () => {
    const all = ids(60), entries = all.map((itemId, i) => ({ nodeId: `syn-${i}`, itemId, createdBy: "local-user", groupId: "g", groupName: i < 30 ? "Phones" : "Cards" }));
    const { digest, chip } = await buildInspiration(fixtureScope(), req([]), { agentOrigin: "agent:chat", readCanvas: async () => entries });
    expect(digest!.items.length).toBeLessThan(all.length);
    expect([...digest!.items, ...digest!.more!].map((x) => x.id).sort()).toEqual([...all].sort());
    expect([chip.count, chip.total, digest!.more!.at(-1)!.group]).toEqual([all.length, all.length, "Cards"]);
    expect(digest!.note).toContain("`more` names"); expect(digest!.note).not.toContain("The digest shows");
  });
  it("carries role/note/group, focuses selected groups, drops notes before rows under escaped DIGEST_MAX_CHARS, and reads real doc refs", async () => {
    const [a, b, c] = ids(3);
    const entries = [
      { nodeId: "syn-n1", itemId: a!, createdBy: "local-user", role: "branding", note: "x".repeat(500), groupId: "syn-g", groupName: "Syn hero" },
      { nodeId: "syn-n2", itemId: b!, createdBy: "local-user", groupId: "syn-g", groupName: "Syn hero" },
      { nodeId: "syn-n3", itemId: c!, createdBy: "local-user" },
    ];
    const opts = { agentOrigin: "agent:chat", readCanvas: async () => entries };
    const r = await buildInspiration(fixtureScope(), req([]), opts);
    expect(r.digest!.items.find((x) => x.id === a)).toMatchObject({ role: "branding", group: "Syn hero" });
    expect(r.digest!.items.find((x) => x.id === a)!.note).toHaveLength(DIGEST_NOTE_MAX + 1);
    expect(r.digest!.items.find((x) => x.id === c)!.role).toBeUndefined();
    const rg = await buildInspiration(fixtureScope(), req(["syn-g"]), opts);
    expect([rg.digest!.source, rg.digest!.items.map((x) => x.id).sort()]).toEqual(["selection", [a, b].sort()]);
    expect((await buildInspiration(fixtureScope(), req(["syn-n1"]), opts)).digest!.note).toContain(REFERENCE_DIGEST_LINE);
    expect((await buildInspiration(fixtureScope(), req(["syn-n3"]), opts)).digest!.note).not.toContain(REFERENCE_DIGEST_LINE);
    expect(systemRules(req([]), false)).not.toContain(REFERENCE_RULE);

    const all = ids(40);
    const refs = digestReferences(all.map((itemId, i) => ({ nodeId: `syn-${i}`, itemId, createdBy: null, role: "layout", note: "n".repeat(DIGEST_NOTE_MAX) })));
    const rows = digestRows(fixtureScope(), all, refs);
    const q = (o: object) => JSON.stringify(JSON.stringify(o)).length - 2;
    expect(rows.reduce((k, x) => k + q(x), 0)).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(rows.some((x) => x.note)).toBe(true);
    let used = 0;
    for (const x of rows) { if (!x.note) expect(used + q({ ...x, note: "n".repeat(DIGEST_NOTE_MAX) })).toBeGreaterThan(DIGEST_MAX_CHARS); used += q(x); }
    const escRefs = digestReferences(all.map((itemId, i) => ({ nodeId: `syn-${i}`, itemId, createdBy: null, note: '"\\'.repeat(DIGEST_NOTE_MAX / 2) })));
    expect(digestRows(fixtureScope(), all, escRefs).reduce((k, x) => k + q(x), 0)).toBeLessThanOrEqual(DIGEST_MAX_CHARS);

    let hit = false;
    for (let k = 1; k < all.length && !hit; k++) for (let len = 1; len <= DIGEST_NOTE_MAX && !hit; len += 3) {
      const rr = digestRows(fixtureScope(), all.slice(0, k + 1), digestReferences(all.slice(0, k + 1).map((itemId, i) => ({ nodeId: `s-${i}`, itemId, createdBy: null, role: "layout", note: "n".repeat(i === k - 1 ? len : DIGEST_NOTE_MAX) }))));
      if (rr[k] && !rr[k]!.note) { expect([rr[k]!.role, rr.slice(0, k).every((x) => x.note)]).toEqual(["layout", true]); hit = true; }
    }
    expect(hit).toBe(true);

    expect(digestReferences([{ nodeId: "a", itemId: "syn-i", createdBy: null }, { nodeId: "b", itemId: "syn-i", createdBy: null, role: "motion" }, { nodeId: "c", itemId: "syn-i", createdBy: null, role: "type", note: "later" }]).get("syn-i")).toEqual({ role: "motion" });

    const d = createCanvasDoc();
    const n = ops.placeItem(d, { itemId: "syn-a", itemKind: "image", x: 0, y: 0, width: 200, height: 100, cache: { title: "Syn", width: 200, height: 100 } }, "local-user");
    const plain = ops.placeItem(d, { itemId: "syn-b", itemKind: "image", x: 600, y: 0, width: 200, height: 100, cache: { title: "Syn", width: 200, height: 100 } }, "local-user");
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 3000, y: 0 }, "local-user");
    const l = addLayer(d, { frameId: f, itemId: "syn-c", itemKind: "image", media: { root: "store", path: "syn/c.jpg" }, mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" }, "local-user");
    setReference(d, n, { referenceRole: "layout", referenceNote: "this grid" }, "local-user");
    setReference(d, l, { referenceRole: "background" }, "local-user");
    const g = groupNodes(d, [n, f], "Syn set", "local-user");
    const byNode = new Map(canvasEntries(d).map((e) => [e.nodeId, e]));
    expect(byNode.get(n)).toEqual({ nodeId: n, itemId: "syn-a", createdBy: null, role: "layout", note: "this grid", groupId: g, groupName: "Syn set" });
    expect(byNode.get(plain)).toEqual({ nodeId: plain, itemId: "syn-b", createdBy: null });
    expect(byNode.get(l)).toMatchObject({ itemId: "syn-c", role: "background", groupId: g, groupName: "Syn set" });
  });

  it("M15 cut notes state true totals and promise only what the named tool returns (selection, board, group, frame, 400-node canvas)", async () => {
    const selEntries = ids(38).map((itemId, i) => ({ nodeId: `syn-sel-${i}`, itemId, createdBy: "local-user", role: "layout", note: "n".repeat(DIGEST_NOTE_MAX) }));
    const sel = await buildInspiration(fixtureScope(), req(selEntries.map((e) => e.nodeId)), { agentOrigin: "agent:chat", readCanvas: async () => selEntries });
    expect(sel.digest!.total).toBe(38); expect(sel.digest!.shown).toBeLessThan(38);
    expect(sel.digest!.note).toMatch(/get_selection with offset/);

    const cv = await buildInspiration(fixtureScope(), req([]), { agentOrigin: "agent:chat", readCanvas: async () => ids(45).map((itemId, i) => ({ nodeId: `syn-c-${i}`, itemId, createdBy: "local-user" })) });
    expect(cv.digest!.total).toBe(45); expect(cv.digest!.note).toMatch(/get_canvas/);

    expect(digestCutNote("board", 36, 50)).toMatch(/shows 36 of 50.*14 more.*board does not end at 36.*get_board with cursor/);
    const bigBoard = allBoards(sharedFixtureStore()).find((b) => listItems({ board: b.id, limit: 1 }, sharedFixtureStore()).total > 40);
    if (bigBoard) {
      const br = await buildInspiration(fixtureScope(), { scope: { type: "library" }, message: "use", context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: bigBoard.id } } as ChatRequest, { agentOrigin: "agent:chat", readCanvas: async () => [] });
      expect(br.digest!.note).toContain("get_board with cursor");
    }

    const gDoc = createCanvasDoc(), gNodes = ids(45).map((itemId, i) => {
      const nid = ops.placeItem(gDoc, { itemId, itemKind: "image", x: i * 100, y: 0, width: 80, height: 80, cache: { title: `G ${i}`, width: 80, height: 80 } }, "local-user");
      setReference(gDoc, nid, { referenceRole: "layout", referenceNote: "n".repeat(DIGEST_NOTE_MAX) }, "local-user");
      return nid;
    });
    const gid = groupNodes(gDoc, gNodes, "Syn group", "local-user");
    const gInsp = await buildInspiration(fixtureScope(), req([gid]), { agentOrigin: "agent:chat", readCanvas: async (_id, s = []) => ({ entries: canvasEntries(gDoc), focus: canvasFocus(gDoc, s) }) });
    const gCut = cutSentence(gInsp.digest!.note);
    expect(gCut).not.toContain("get_selection");
    const gRead = await readWithNamedTool(gCut, gDoc, [gid]);
    if (gRead !== null) expect(gRead.filter((id) => !new Set(gInsp.digest!.items.map((x) => x.id)).has(id)).length).toBeGreaterThan(0);

    const fDoc = createCanvasDoc(), fid = createFrame(fDoc, { makeType: "board" as never, presetId: "board-free", name: "Syn frame", x: 0, y: 0 }, "local-user");
    ids(45).forEach((itemId, i) => setReference(fDoc, addLayer(fDoc, { frameId: fid, itemId, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i * 10, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` }, "local-user"), { referenceRole: "layout", referenceNote: "n".repeat(DIGEST_NOTE_MAX) }, "local-user"));
    const fInsp = await buildInspiration(fixtureScope(), req([fid]), { agentOrigin: "agent:chat", readCanvas: async (_id, s = []) => ({ entries: canvasEntries(fDoc), focus: canvasFocus(fDoc, s) }) });
    const fCut = cutSentence(fInsp.digest!.note);
    expect(fCut).not.toMatch(/get_selection\s+with\s+offset/i); expect(fCut).toContain("remaining 5 cannot be listed");
    expect(digestCutNote("selection", 40, 45, { origin: "frame", frameReadableOmitted: 0 })).not.toMatch(/get_selection|get_canvas|get_board/);

    const uDoc = createCanvasDoc(), uFid = createFrame(uDoc, { makeType: "board" as never, presetId: "board-free", name: "U frame", x: 0, y: 0 }, "local-user");
    ids(45).forEach((itemId, i) => addLayer(uDoc, { frameId: uFid, itemId, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i * 10, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` }, "local-user"));
    const uInsp = await buildInspiration(fixtureScope(), req([]), { agentOrigin: "agent:chat", readCanvas: async (_id, s = []) => ({ entries: canvasEntries(uDoc), focus: canvasFocus(uDoc, s) }) });
    expect(cutSentence(uInsp.digest!.note)).not.toMatch(/call get_canvas/);
    expect(cutSentence(uInsp.digest!.note)).toContain("the remaining 5 are frame layers past what get_canvas lists");

    const cDoc = createCanvasDoc(), cIds = ids(400);
    cIds.forEach((itemId, i) => ops.placeItem(cDoc, { itemId, itemKind: "image", x: (i % 20) * 100, y: Math.floor(i / 20) * 100, width: 80, height: 80, cache: { title: `C ${i}`, width: 80, height: 80 } }, "local-user"));
    const cInsp = await buildInspiration(fixtureScope(), req([]), { agentOrigin: "agent:chat", readCanvas: async (_id, s = []) => ({ entries: canvasEntries(cDoc), focus: canvasFocus(cDoc, s) }) });
    const cCut = cutSentence(cInsp.digest!.note);
    expect(cCut).toContain("limit 500");
    const cRead = await readWithNamedTool(cCut, cDoc, []);
    expect(cRead!.filter((id) => !new Set(cInsp.digest!.items.map((x) => x.id)).has(id)).length).toBeGreaterThan(200);
    expect(digestCutNote("canvas", 40, 600, { canvasTotal: 600 })).toMatch(/limit 500.*no pagination past 500.*100 older nodes cannot be listed/);
  });
});

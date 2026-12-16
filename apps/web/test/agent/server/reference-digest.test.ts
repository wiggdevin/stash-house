// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
/**
 * Reference notes and groups in the inspiration digest (2026-12-12): rows carry role, a clipped note and the group
 * name; a selected group puts its members in focus; when the size cap bites, the note goes before the row. The canvas
 * read is a stub; item ids come from the fixture store, node ids and notes are synthetic. The system
 * rules stay without REFERENCE_RULE (the get_reference description carries it).
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { REFERENCE_DIGEST_LINE, REFERENCE_RULE, type ChatRequest } from "@stash/schema";
import { tempStore } from "./helpers";

const dir = tempStore("reference-digest");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { buildInspiration, canvasEntries, canvasFocus, digestCutNote, digestRows, digestReferences, DIGEST_MAX_CHARS, DIGEST_NOTE_MAX } = await import("@/agent-server/inspiration");
const { addLayer, createCanvasDoc, createFrame, groupNodes, ops, setReference } = await import("@stash/doc");
const { TOOL_HANDLERS, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { allBoards, listItems } = await import("@/library/server/catalog");
const { systemRules } = await import("@/agent-server/runner");

const req = (selectedNodeIds: string[]): ChatRequest =>
  ({ scope: { type: "canvas", canvasId: "syn" }, message: "use these", context: { surface: "canvas", selectedNodeIds, itemIds: [] } }) as ChatRequest;
const ids = (n: number) => listItems({ limit: n }, sharedFixtureStore()).items.map((s) => s.id);

describe("reference fields in the digest", () => {
  it("rows carry role, a note clipped to DIGEST_NOTE_MAX and the group name", async () => {
    const [a, b] = ids(2);
    const entries = [
      { nodeId: "syn-n1", itemId: a!, createdBy: "local-user", role: "branding", note: "x".repeat(500), groupId: "syn-g", groupName: "Syn hero" },
      { nodeId: "syn-n2", itemId: b!, createdBy: "local-user" },
    ];
    const r = await buildInspiration(fixtureScope(), req([]), { agentOrigin: "agent:chat", readCanvas: async () => entries });
    const rowA = r.digest!.items.find((x) => x.id === a)!;
    expect(rowA).toMatchObject({ role: "branding", group: "Syn hero" });
    expect(rowA.note).toHaveLength(DIGEST_NOTE_MAX + 1);
    const rowB = r.digest!.items.find((x) => x.id === b)!;
    expect(rowB.role ?? rowB.note ?? rowB.group).toBeUndefined();
  });

  it("a selected group puts its members in focus", async () => {
    const [a, b, c] = ids(3);
    const entries = [
      { nodeId: "syn-n1", itemId: a!, createdBy: "local-user", groupId: "syn-g", groupName: "Syn set" },
      { nodeId: "syn-n2", itemId: b!, createdBy: "local-user", groupId: "syn-g", groupName: "Syn set" },
      { nodeId: "syn-n3", itemId: c!, createdBy: "local-user" },
    ];
    const r = await buildInspiration(fixtureScope(), req(["syn-g"]), { agentOrigin: "agent:chat", readCanvas: async () => entries });
    expect(r.digest!.source).toBe("selection");
    expect(r.digest!.items.map((x) => x.id).sort()).toEqual([a, b].sort());
  });

  it("the size cap drops notes before rows and never passes DIGEST_MAX_CHARS", () => {
    const all = ids(40);
    const plain = digestRows(fixtureScope(), all);
    const refs = digestReferences(all.map((itemId, i) => ({ nodeId: `syn-${i}`, itemId, createdBy: null, role: "layout", note: "n".repeat(DIGEST_NOTE_MAX) })));
    const rows = digestRows(fixtureScope(), all, refs);
    expect(rows.reduce((k, r) => k + JSON.stringify(r).length, 0)).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    // Fewer rows fit than without notes, but some keep theirs.
    expect(rows.some((r) => r.note)).toBe(true);
    expect(rows.length).toBeLessThanOrEqual(plain.length);
    // A row lost its note only because the note did not fit at that point; the row itself stayed.
    const q = (r: object) => JSON.stringify(JSON.stringify(r)).length - 2;
    let used = 0;
    for (const r of rows) {
      if (!r.note) expect(used + q({ ...r, note: "n".repeat(DIGEST_NOTE_MAX) })).toBeGreaterThan(DIGEST_MAX_CHARS);
      used += q(r);
    }
  });

  it("a row whose note does not fit still comes, without the note", () => {
    const all = ids(40);
    const entry = (itemId: string, i: number, note: number) => ({ nodeId: `syn-${i}`, itemId, createdBy: null, role: "layout", note: "n".repeat(note) });
    // Fill the cap with notes, varying the row before the last until only the last row's full note no longer fits.
    let hit = false;
    for (let k = 1; k < all.length && !hit; k++) {
      for (let len = 1; len <= DIGEST_NOTE_MAX && !hit; len += 3) {
        const refs = digestReferences(all.slice(0, k + 1).map((id, i) => entry(id, i, i === k - 1 ? len : DIGEST_NOTE_MAX)));
        const rows = digestRows(fixtureScope(), all.slice(0, k + 1), refs);
        const last = rows[k];
        if (last && !last.note) {
          expect(last.role).toBe("layout");
          expect(rows.slice(0, k).every((r) => r.note)).toBe(true);
          hit = true;
        }
      }
    }
    expect(hit).toBe(true);
  });

  it("canvasEntries reads role, note and group from a real doc; a frame layer takes its frame's group", () => {
    const d = createCanvasDoc();
    const n = ops.placeItem(d, { itemId: "syn-a", itemKind: "image", x: 0, y: 0, width: 200, height: 100, cache: { title: "Syn", width: 200, height: 100 } }, "local-user");
    const plain = ops.placeItem(d, { itemId: "syn-b", itemKind: "image", x: 600, y: 0, width: 200, height: 100, cache: { title: "Syn", width: 200, height: 100 } }, "local-user");
    const f = createFrame(d, { makeType: "board" as never, presetId: "board-free", x: 3000, y: 0 }, "local-user");
    const l = addLayer(
      d,
      { frameId: f, itemId: "syn-c", itemKind: "image", media: { root: "store", path: "syn/c.jpg" }, mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" },
      "local-user",
    );
    setReference(d, n, { referenceRole: "layout", referenceNote: "this grid" }, "local-user");
    setReference(d, l, { referenceRole: "background" }, "local-user");
    const g = groupNodes(d, [n, f], "Syn set", "local-user");
    const byNode = new Map(canvasEntries(d).map((e) => [e.nodeId, e]));
    expect(byNode.get(n)).toEqual({ nodeId: n, itemId: "syn-a", createdBy: null, role: "layout", note: "this grid", groupId: g, groupName: "Syn set" });
    expect(byNode.get(plain)).toEqual({ nodeId: plain, itemId: "syn-b", createdBy: null });
    expect(byNode.get(l)).toMatchObject({ itemId: "syn-c", role: "background", groupId: g, groupName: "Syn set" });
  });

  it("digestReferences keeps the first entry with any reference field per item", () => {
    const m = digestReferences([
      { nodeId: "a", itemId: "syn-i", createdBy: null },
      { nodeId: "b", itemId: "syn-i", createdBy: null, role: "motion" },
      { nodeId: "c", itemId: "syn-i", createdBy: null, role: "type", note: "later" },
    ]);
    expect(m.get("syn-i")).toEqual({ role: "motion" });
  });

  it("a turn whose selection has a note or role carries the reference line in the digest note; others do not", async () => {
    const [a, b] = ids(2);
    const entries = [
      { nodeId: "syn-n1", itemId: a!, createdBy: "local-user", role: "layout" },
      { nodeId: "syn-n2", itemId: b!, createdBy: "local-user" },
    ];
    const opts = { agentOrigin: "agent:chat", readCanvas: async () => entries };
    expect((await buildInspiration(fixtureScope(), req(["syn-n1"]), opts)).digest!.note).toContain(REFERENCE_DIGEST_LINE);
    expect((await buildInspiration(fixtureScope(), req(["syn-n2"]), opts)).digest!.note).not.toContain(REFERENCE_DIGEST_LINE);
  });

  it("W9: the digest cap counts characters after JSON escaping", () => {
    const all = ids(40);
    const refs = digestReferences(all.map((itemId, i) => ({ nodeId: `syn-${i}`, itemId, createdBy: null, note: '"\\'.repeat(DIGEST_NOTE_MAX / 2) })));
    const rows = digestRows(fixtureScope(), all, refs);
    expect(rows.reduce((k, r) => k + JSON.stringify(JSON.stringify(r)).length - 2, 0)).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
  });

  it("the system rules do not carry the reference rule (it is in the get_reference description)", () => {
    expect(systemRules(req([]), false)).not.toContain(REFERENCE_RULE);
  });

  it("M15: a cut digest states the true total, says the list does not end at the cut, and tells the agent how to read the rest", async () => {
    // 38 selected items whose rows exceed DIGEST_MAX_CHARS: digest reports total=38 and points to get_selection with offset.
    const all38 = ids(38);
    const entries = all38.map((itemId, i) => ({
      nodeId: `syn-sel-${i}`,
      itemId,
      createdBy: "local-user",
      role: "layout",
      note: "n".repeat(DIGEST_NOTE_MAX),
    }));
    const sel = await buildInspiration(fixtureScope(), req(entries.map((e) => e.nodeId)), {
      agentOrigin: "agent:chat",
      readCanvas: async () => entries,
    });
    expect(sel.digest!.total).toBe(38);
    expect(sel.digest!.shown).toBeLessThan(38);
    expect(sel.digest!.note).toContain(`shows ${sel.digest!.shown} of 38`);
    expect(sel.digest!.note).toContain(`does not end at ${sel.digest!.shown}`);
    expect(sel.digest!.note).toMatch(/get_selection with offset/);

    // Unselected canvas exceeding DIGEST_MAX_ROWS (45 > 40): points to get_canvas.
    const all45 = ids(45);
    const canvas45 = all45.map((itemId, i) => ({ nodeId: `syn-c-${i}`, itemId, createdBy: "local-user" }));
    const cv = await buildInspiration(fixtureScope(), req([]), {
      agentOrigin: "agent:chat",
      readCanvas: async () => canvas45,
    });
    expect(cv.digest!.total).toBe(45);
    expect(cv.digest!.shown).toBeLessThan(45);
    expect(cv.digest!.note).toContain(`shows ${cv.digest!.shown} of 45`);
    expect(cv.digest!.note).toContain(`does not end at ${cv.digest!.shown}`);
    expect(cv.digest!.note).toMatch(/get_canvas/);

    // Board cut note (and real board with >40 items when available): never implies the board ends at the cut.
    expect(digestCutNote("board", 36, 50)).toContain("shows 36 of 50");
    expect(digestCutNote("board", 36, 50)).toContain("14 more");
    expect(digestCutNote("board", 36, 50)).toContain("board does not end at 36");
    expect(digestCutNote("board", 36, 50)).toContain("get_board with cursor");
    const bigBoard = allBoards(sharedFixtureStore()).find((b) => listItems({ board: b.id, limit: 1 }, sharedFixtureStore()).total > 40);
    if (bigBoard) {
      const boardTotal = listItems({ board: bigBoard.id, limit: 1 }, sharedFixtureStore()).total;
      const br = await buildInspiration(
        fixtureScope(),
        { scope: { type: "library" }, message: "use this board", context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: bigBoard.id } } as ChatRequest,
        { agentOrigin: "agent:chat", readCanvas: async () => [] },
      );
      expect(br.digest!.total).toBe(boardTotal);
      expect(br.digest!.shown).toBeLessThan(boardTotal);
      expect(br.digest!.note).toContain(`shows ${br.digest!.shown} of ${boardTotal}`);
      expect(br.digest!.note).toContain(`board does not end at ${br.digest!.shown}`);
      expect(br.digest!.note).toContain("get_board with cursor");
    }
  });

  describe("M15 review item 4: cut notes only promise what the named tool returns", () => {
    const toolCtx = (doc: ReturnType<typeof createCanvasDoc>, selectedNodeIds: string[]) => ({
      config: {
        api: "http://127.0.0.1:1/api",
        sync: "ws://127.0.0.1:1",
        agentName: "chat.c_test",
        scope: { type: "canvas" as const, canvasId: "syn" },
        context: { surface: "canvas" as const, selectedNodeIds, itemIds: [] },
        runId: "r_0123456789abcdef0123456789abcdef",
        allowGeneration: false,
        maxGenerations: 0,
        maxRemovals: 10,
        mode: "open" as const,
      },
      api: async (path: string) => {
        if (path.startsWith("/items/")) {
          const id = decodeURIComponent(path.slice(7));
          return Response.json({ item: { id, kind: "image", title: id, tags: [], colors: [] } });
        }
        return Response.json({ error: "unexpected" }, { status: 404 });
      },
      canvas: doc,
      budget: { generations: 0, removals: 0 },
    });
    const parseTool = (raw: unknown) => JSON.parse(String(raw).slice(UNTRUSTED_PREFIX.length + 1));
    const cutSentence = (note: string) => {
      const m = /The digest shows [\s\S]*$/.exec(note);
      expect(m).not.toBeNull();
      return m![0];
    };
    const readWithNamedTool = async (cut: string, doc: ReturnType<typeof createCanvasDoc>, selectedNodeIds: string[]): Promise<string[] | null> => {
      const ctx = toolCtx(doc, selectedNodeIds);
      if (/get_selection\s+with\s+offset/i.test(cut)) {
        const res = parseTool(await TOOL_HANDLERS.get_selection(ctx, { offset: 20 } as never));
        return (res.items ?? []).map((i: { id: string }) => i.id);
      }
      if (/get_selection/i.test(cut)) {
        const res = parseTool(await TOOL_HANDLERS.get_selection(ctx, {} as never));
        const fromItems = (res.items ?? []).map((i: { id: string }) => i.id as string);
        const fromFrames = (res.selectedFrames ?? []).flatMap((f: { children?: { itemId?: string }[] }) =>
          (f.children ?? []).flatMap((c) => (typeof c.itemId === "string" ? [c.itemId] : [])),
        );
        return [...new Set([...fromItems, ...fromFrames])];
      }
      if (/get_canvas/i.test(cut)) {
        const lim = /limit\s+(\d+)/i.exec(cut);
        const res = parseTool(await TOOL_HANDLERS.get_canvas(ctx, (lim ? { limit: Number(lim[1]) } : {}) as never));
        return (res.nodes ?? []).map((n: { itemId: string }) => n.itemId as string);
      }
      return null;
    };

    it("selected group of 45 images: named tool returns omitted items (or no tool is named)", async () => {
      const gDoc = createCanvasDoc();
      const gIds = ids(45);
      const gNodes = gIds.map((itemId, i) => {
        const nid = ops.placeItem(gDoc, { itemId, itemKind: "image", x: i * 100, y: 0, width: 80, height: 80, cache: { title: `G ${i}`, width: 80, height: 80 } }, "local-user");
        setReference(gDoc, nid, { referenceRole: "layout", referenceNote: "n".repeat(DIGEST_NOTE_MAX) }, "local-user");
        return nid;
      });
      const gid = groupNodes(gDoc, gNodes, "Syn group", "local-user");
      const gInsp = await buildInspiration(fixtureScope(), req([gid]), {
        agentOrigin: "agent:chat",
        readCanvas: async (_id, sel = []) => ({ entries: canvasEntries(gDoc), focus: canvasFocus(gDoc, sel) }),
      });
      expect(gInsp.digest!.total).toBe(45);
      expect(gInsp.digest!.shown).toBeLessThan(45);
      const gCut = cutSentence(gInsp.digest!.note);
      expect(gCut).not.toContain("get_selection");
      const gShown = new Set(gInsp.digest!.items.map((x) => x.id));
      const gRead = await readWithNamedTool(gCut, gDoc, [gid]);
      if (gRead !== null) {
        expect(gRead.filter((id) => !gShown.has(id)).length).toBeGreaterThan(0);
      }
    });

    it("selected frame with 45 image layers: named tool returns omitted items (or no tool is named)", async () => {
      const fDoc = createCanvasDoc();
      const fIds = ids(45);
      const fid = createFrame(fDoc, { makeType: "board" as never, presetId: "board-free", name: "Syn frame", x: 0, y: 0 }, "local-user");
      for (const [i, itemId] of fIds.entries()) {
        const lid = addLayer(
          fDoc,
          { frameId: fid, itemId, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i * 10, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` },
          "local-user",
        );
        setReference(fDoc, lid, { referenceRole: "layout", referenceNote: "n".repeat(DIGEST_NOTE_MAX) }, "local-user");
      }
      const fInsp = await buildInspiration(fixtureScope(), req([fid]), {
        agentOrigin: "agent:chat",
        readCanvas: async (_id, sel = []) => ({ entries: canvasEntries(fDoc), focus: canvasFocus(fDoc, sel) }),
      });
      expect(fInsp.digest!.total).toBe(45);
      expect(fInsp.digest!.shown).toBeLessThan(40);
      const fCut = cutSentence(fInsp.digest!.note);
      expect(fCut).not.toMatch(/get_selection\s+with\s+offset/i);
      expect(fCut).toContain("remaining 5 cannot be listed");
      const fShown = new Set(fInsp.digest!.items.map((x) => x.id));
      const fRead = await readWithNamedTool(fCut, fDoc, [fid]);
      if (fRead !== null) {
        expect(fRead.filter((id) => !fShown.has(id)).length).toBeGreaterThan(0);
      }
      // When the digest already showed all 40 layers readable in selectedFrames, the cut note names no tool at all.
      const atCap = digestCutNote("selection", 40, 45, { origin: "frame", frameReadableOmitted: 0 });
      expect(atCap).not.toMatch(/get_selection|get_canvas|get_board/);
      expect(atCap).toContain("remaining 5 cannot be listed");
    });

    it("unselected canvas whose only references are 45 layers of one frame: no tool is promised for the 5 get_canvas cannot list (audit 2026-12-15, wave 3)", async () => {
      const uDoc = createCanvasDoc();
      const uIds = ids(45);
      const fid = createFrame(uDoc, { makeType: "board" as never, presetId: "board-free", name: "Syn frame", x: 0, y: 0 }, "local-user");
      for (const [i, itemId] of uIds.entries()) {
        addLayer(uDoc, { frameId: fid, itemId, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i * 10, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` }, "local-user");
      }
      const uInsp = await buildInspiration(fixtureScope(), req([]), {
        agentOrigin: "agent:chat",
        readCanvas: async (_id, sel = []) => ({ entries: canvasEntries(uDoc), focus: canvasFocus(uDoc, sel) }),
      });
      expect(uInsp.digest!.source).toBe("canvas");
      expect(uInsp.digest!.total).toBe(45);
      expect(uInsp.digest!.shown).toBe(40);
      const uCut = cutSentence(uInsp.digest!.note);
      // get_canvas lists the same first 40 layers of the frame: the last 5 are in neither.
      const listed = parseTool(await TOOL_HANDLERS.get_canvas(toolCtx(uDoc, []), {} as never)).frames[0].children.map((c: { itemId?: string }) => c.itemId);
      expect(listed).toEqual(uIds.slice(0, 40));
      expect(uCut).not.toMatch(/call get_canvas/);
      expect(uCut).toContain("the remaining 5 are frame layers past what get_canvas lists");
    });

    it("unselected canvas of 400 items: note gives arguments past the default 200 and returns omitted items past 200", async () => {
      const cDoc = createCanvasDoc();
      const cIds = ids(400);
      expect(cIds).toHaveLength(400);
      for (const [i, itemId] of cIds.entries()) {
        ops.placeItem(cDoc, { itemId, itemKind: "image", x: (i % 20) * 100, y: Math.floor(i / 20) * 100, width: 80, height: 80, cache: { title: `C ${i}`, width: 80, height: 80 } }, "local-user");
      }
      const cInsp = await buildInspiration(fixtureScope(), req([]), {
        agentOrigin: "agent:chat",
        readCanvas: async (_id, sel = []) => ({ entries: canvasEntries(cDoc), focus: canvasFocus(cDoc, sel) }),
      });
      expect(cInsp.digest!.total).toBe(400);
      expect(cInsp.digest!.shown).toBeLessThan(400);
      const cCut = cutSentence(cInsp.digest!.note);
      expect(cCut).toContain("limit 500");
      const cShown = new Set(cInsp.digest!.items.map((x) => x.id));
      const cRead = await readWithNamedTool(cCut, cDoc, []);
      expect(cRead).not.toBeNull();
      expect(cRead!.length).toBeGreaterThan(200);
      expect(cRead!.filter((id) => !cShown.has(id)).length).toBeGreaterThan(200);
      // Past the 500-node cap, the note states the true limit and count of older nodes that cannot be listed.
      const overCap = digestCutNote("canvas", 40, 600, { canvasTotal: 600 });
      expect(overCap).toContain("limit 500");
      expect(overCap).toContain("no pagination past 500");
      expect(overCap).toContain("100 older nodes cannot be listed");
    });
  });
});

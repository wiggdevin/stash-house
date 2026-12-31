import { addCard, addText, createCanvasDoc, createFrame, createSection, ops, remove } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { jsonRes, MAKE_D, makeTestCtx, siteMake, siteState, siteVersion } from "./helpers";

// An agent's canvas edit goes on its run's receipt, which the person can undo once the run ends.

function make(record: () => Response = () => jsonRes(200, { ok: true, recorded: true, changeId: 1 })) {
  const doc = createCanvasDoc(), sent: { path: string; body: any }[] = [];
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "local-user");
  const id = addText(doc, { frameId: frame, text: "Person wrote this", x: 10, y: 10, width: 400, height: 80 }, "local-user");
  const { ctx } = makeTestCtx({
    canvas: doc, selected: [id],
    api: async (path, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ path, body });
      return path.split("?")[0] === "/agent/undo" ? (body?.record ? record() : jsonRes(200, { ok: true, receipts: [] })) : jsonRes(404, {});
    },
  });
  const text = () => (doc.getMap("artboards").get(id) as { get(k: string): unknown }).get("text");
  return { ctx: ctx as ToolContext, doc, id, frame, sent, text };
}

describe("recording agent canvas edits for undo", () => {
  it("set_text records the value before and after, with the write's clock", async () => {
    const { ctx, doc, id, sent } = make();
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    const [post] = sent;
    expect(post?.body.record).toMatchObject({ action: "edit_nodes", canvasId: ctx.config.scope.type === "canvas" ? ctx.config.scope.canvasId : "" });
    expect(post!.body.record.inverse.edited).toEqual([expect.objectContaining({ id, fields: expect.arrayContaining([{ key: "text", before: "Person wrote this", after: "Agent words" }]) })]);
    expect(Object.keys(post!.body.record.clocks)).toEqual([String(doc.clientID)]);
  });

  it("move_nodes and resize_node record too", async () => {
    const { ctx, id, sent } = make();
    await H.move_nodes(ctx, { nodeIds: [id], dx: 5, dy: 0 });
    await H.resize_node(ctx, { nodeId: id, width: 300, height: 90 });
    expect(sent.map((s) => s.body.record.action)).toEqual(["edit_nodes", "edit_nodes"]);
  });

  it("resize_node answers with the size its own edit gave, also when someone changes or removes the node meanwhile", async () => {
    for (const meanwhile of ["resize", "remove"] as const) {
      const made = make(() => {
        if (meanwhile === "resize") ops.resizeNode(made.doc, made.id, 700, 700, "local-user"); else remove(made.doc, [made.id], "local-user");
        return jsonRes(200, { ok: true, recorded: true, changeId: 1 });
      });
      expect(await H.resize_node(made.ctx, { nodeId: made.id, width: 300, height: 0.5 }), meanwhile).toMatchObject({ resized: made.id, width: 300, height: 1 });
    }
  });

  it("resize_node answers with the stored size of a card, a frame, a scaled layer and a group", async () => {
    const { ctx, doc, id, frame } = make();
    ops.setNodeTransform(doc, id, { scaleX: 2, scaleY: 2 }, "local-user");
    const card = addCard(doc, { cardKind: "note", x: 2000, y: 0, title: "Note" }, "local-user"), group = createSection(doc, { left: 5000, top: 5000 }, "local-user");
    ctx.config.context.selectedNodeIds.push(frame, card, group);
    for (const nodeId of [id, frame, card, group]) {
      const out = await H.resize_node(ctx, { nodeId, width: 640, height: 480 });
      const held = (doc.getMap(nodeId === group ? "sections" : "artboards").get(nodeId) as { toJSON(): Record<string, unknown> }).toJSON();
      expect(out).toMatchObject({ resized: nodeId, width: 640, height: 480 });
      expect(held).toMatchObject({ width: 640, height: 480 });
    }
  });

  it("says when an edit could not be recorded", async () => {
    const { ctx, id, text } = make(() => jsonRes(409, { ok: false, recorded: false }));
    expect(String(await H.set_text(ctx, { nodeId: id, text: "Agent words" }))).toContain('"undoRecorded":false');
    expect(text()).toBe("Agent words");
  });

  it("undo_run leaves this reply's own edits to the person's undo, and says how to change them", async () => {
    const { ctx, id, text, sent } = make();
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    const asked = sent.length;
    await expect(H.undo_run(ctx, { runId: ctx.config.runId })).rejects.toThrow(/while it is still running/);
    await expect(H.undo_run(ctx, {})).rejects.toThrow(/edit them back instead/);
    expect(text()).toBe("Agent words");
    expect(sent.slice(asked).every((c) => !c.body?.cancel)).toBe(true);
  });

  it("a created frame goes on the receipt", async () => {
    const { ctx, sent } = make();
    await H.create_frame(ctx, { makeType: "ad" });
    expect(sent.find((c) => c.path === "/agent/undo")!.body.record.inverse.added).toHaveLength(1);
  });

  it("a frame the run made goes off its receipt once a site is built in it", async () => {
    const doc = createCanvasDoc(), sent: any[] = [];
    let changes = 0, refuse = 2;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: {
        "POST /agent/undo": (c) => { sent.push(c.body); return c.body.record ? [200, { ok: true, recorded: true, changeId: ++changes }] : [refuse-- > 0 ? 503 : 200, {}]; },
        "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }],
        [`POST /makes/${MAKE_D}/site/build`]: () => [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }],
      },
    });
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }];
    const other = (await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" } as never) as { frameId: string }).frameId;
    const { frameId } = await H.create_frame(ctx, { makeType: "site", presetId: "site-desktop" } as never) as { frameId: string };
    expect(sent.map((b) => b.record.inverse.added.map((n: { id: string }) => n.id))).toEqual([[other], [frameId]]);
    await H.build_site(ctx, { frameId, title: "Drop", pages } as never);
    // asked again while the server cannot clear it; the other frame's record stays
    expect(sent.slice(2)).toEqual(Array(3).fill({ cancel: { canvasId: expect.any(String), changeId: 2 } }));
  });
});

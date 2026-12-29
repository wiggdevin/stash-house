import { addText, createCanvasDoc, createFrame, setText } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { jsonRes, makeTestCtx } from "./helpers";

// An agent's canvas edit goes on its run's receipt, and the run can take it back before that receipt exists.

function make(record: () => Response = () => jsonRes(200, { ok: true, recorded: true, changeId: 1 })) {
  const doc = createCanvasDoc(), sent: { path: string; body: any }[] = [];
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "local-user");
  const id = addText(doc, { frameId: frame, text: "Person wrote this", x: 10, y: 10, width: 400, height: 80 }, "local-user");
  const { ctx } = makeTestCtx({
    canvas: doc, selected: [id],
    api: async (path, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ path, body });
      return path === "/agent/undo" ? (body?.record ? record() : jsonRes(200, { ok: true })) : jsonRes(404, {});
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

  it("says when an edit could not be recorded", async () => {
    const { ctx, id, text } = make(() => jsonRes(409, { ok: false, recorded: false }));
    expect(String(await H.set_text(ctx, { nodeId: id, text: "Agent words" }))).toContain('"undoRecorded":false');
    expect(text()).toBe("Agent words");
  });

  it("undo_run with no arguments takes back this reply's edits and retires their records", async () => {
    const { ctx, id, text, sent } = make();
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    const out = String(await H.undo_run(ctx, {}));
    expect(out).toContain('"undone":true');
    expect(text()).toBe("Person wrote this");
    expect(sent.at(-1)!.body.cancel).toMatchObject({ changeId: 1 });
  });

  it("undo_run leaves alone what the canvas never received, though someone else holds the same value", async () => {
    const { ctx, doc, id } = make();
    const before = Y.encodeStateAsUpdate(doc);
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    // the sync server refused the write: the reloaded canvas is without it, and a teammate typed the same words
    const reloaded = createCanvasDoc();
    Y.applyUpdate(reloaded, before);
    setText(reloaded, id, "Agent words", "local-user");
    (ctx as { canvas: Y.Doc }).canvas = reloaded;
    const out = String(await H.undo_run(ctx, {}));
    expect(out).toContain('"undone":false');
    expect((reloaded.getMap("artboards").get(id) as Y.Map<unknown>).get("text")).toBe("Agent words");
  });

  it("a created frame goes on the receipt", async () => {
    const { ctx, sent } = make();
    await H.create_frame(ctx, { makeType: "ad" });
    expect(sent.find((c) => c.path === "/agent/undo")!.body.record.inverse.added).toHaveLength(1);
  });

  it("an edit made while the take-back is being confirmed stays on record", async () => {
    let n = 0, during: (() => Promise<unknown>) | null = null;
    const { ctx, id, sent } = make(() => jsonRes(200, { ok: true, recorded: true, changeId: ++n }));
    await H.set_text(ctx, { nodeId: id, text: "One" });
    (ctx as { flush?: () => Promise<void> }).flush = async () => { const run = during; during = null; await run?.(); };
    during = () => Promise.resolve(H.set_text(ctx, { nodeId: id, text: "Two" }));
    await H.undo_run(ctx, {});
    expect(sent.filter((c) => c.body?.cancel).map((c) => c.body.cancel.changeId)).toEqual([1]);
  });
});

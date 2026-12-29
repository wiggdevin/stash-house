import { addText, createCanvasDoc, createFrame, setText } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { jsonRes, MAKE_D, makeTestCtx, parseUntrusted, siteMake, siteState, siteVersion } from "./helpers";

// An agent's canvas edit goes on its run's receipt, and the run can take it back before that receipt exists.

const retired = () => jsonRes(200, { ok: true, cancelled: true, durable: true });
const kept = () => jsonRes(503, { ok: false, cancelled: false, kept: true, durable: true, retryable: true, error: "the change could not be taken back" });
function make(record: () => Response = () => jsonRes(200, { ok: true, recorded: true, changeId: 1 }), cancel: () => Response = retired) {
  const doc = createCanvasDoc(), sent: { path: string; body: any }[] = [];
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "local-user");
  const id = addText(doc, { frameId: frame, text: "Person wrote this", x: 10, y: 10, width: 400, height: 80 }, "local-user");
  const { ctx } = makeTestCtx({
    canvas: doc, selected: [id],
    api: async (path, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sent.push({ path, body });
      return path === "/agent/undo" ? (body?.record ? record() : body?.cancel ? cancel() : jsonRes(200, { ok: true, receipts: [] })) : jsonRes(404, {});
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

  it("undo_run asks again when a record could not be retired at first", async () => {
    let asked = 0;
    const { ctx, id, sent } = make(undefined, () => (asked++ ? retired() : kept()));
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    expect(String(await H.undo_run(ctx, {}))).toContain('"partial":false');
    expect(sent.filter((c) => c.body?.cancel)).toHaveLength(2);
  });

  it("undo_run says so while a record it took back is still on the receipt, and only retires it when asked again", async () => {
    let down = true;
    const { ctx, doc, id, text, sent } = make(undefined, () => (down ? kept() : retired()));
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    const first = String(await H.undo_run(ctx, {}));
    expect(first).toContain('"undone":true');
    expect(first).toContain('"partial":true');
    expect(first).toMatch(/could not be cleared/);
    // the same words, now a person's: asking again retires the record and touches neither them nor an earlier reply
    setText(doc, id, "Agent words", "local-user");
    const still = String(await H.undo_run(ctx, {}));
    expect(still).toContain('"partial":true');
    down = false;
    const asked = sent.length, last = String(await H.undo_run(ctx, {}));
    expect(last).toContain('"partial":false');
    expect(text()).toBe("Agent words");
    expect(sent.slice(asked).map((c) => c.body)).toEqual([{ cancel: { canvasId: expect.any(String), changeId: 1 } }]);
  });

  it("undo_run counts a record the run no longer holds as retired", async () => {
    const { ctx, id } = make(undefined, () => jsonRes(404, { ok: false, cancelled: false, error: "the run holds no such prepared change" }));
    await H.set_text(ctx, { nodeId: id, text: "Agent words" });
    expect(String(await H.undo_run(ctx, {}))).toContain('"partial":false');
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

  it("a frame the run made goes off its receipt once a site is built in it", async () => {
    const doc = createCanvasDoc(), sent: any[] = [];
    let changes = 0, settle = retired;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: {
        "POST /agent/undo": (c) => { sent.push(c.body); return c.body.record ? [200, { ok: true, recorded: true, changeId: ++changes }] : [settle().status, {}]; },
        "POST /makes": (c) => [201, { make: siteMake(c.body.frameId) }],
        [`POST /makes/${MAKE_D}/site/build`]: () => [200, { state: siteState({ rev: 1 }), version: siteVersion(1) }],
      },
    });
    const pages = [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }];
    const other = (await H.create_frame(ctx, { makeType: "ad", presetId: "ad-square" } as never) as { frameId: string }).frameId;
    const { frameId } = await H.create_frame(ctx, { makeType: "site", presetId: "site-desktop" } as never) as { frameId: string };
    expect(sent.map((b) => b.record.inverse.added.map((n: { id: string }) => n.id))).toEqual([[other], [frameId]]);
    await H.build_site(ctx, { frameId, title: "Drop", pages } as never);
    expect(sent.slice(2)).toEqual([{ cancel: { canvasId: expect.any(String), changeId: 2 } }]);
    // this reply can still take back its other frame, and says it kept the site
    const out = parseUntrusted(await H.undo_run(ctx, {}));
    expect(out).toMatchObject({ undone: true, partial: true, removed: [other], skipped: [expect.objectContaining({ id: frameId, why: "changed" })] });
    expect(sent.slice(3)).toEqual([{ cancel: { canvasId: expect.any(String), changeId: 1 } }]);
  });
});
